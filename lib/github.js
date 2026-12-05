'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');
const { run, runStreaming } = require('./commands');

const GITHUB_API_ORIGIN = 'https://api.github.com';
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TREE_ITEMS = 4000;
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.avif',
  '.pdf', '.zip', '.gz', '.tar', '.7z', '.rar', '.exe', '.dll', '.so', '.dylib',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.mp3', '.mp4', '.wav', '.ogg', '.webm',
  '.wasm', '.bin', '.dat', '.sqlite', '.db', '.asar'
]);
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml'
};

function validFolder(folder) {
  if (typeof folder !== 'string' || !folder.trim()) throw new Error('Укажите папку проекта.');
  const resolved = path.resolve(folder.trim());
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) throw new Error('Папка проекта не существует.');
  return resolved;
}

function repoName(value) {
  if (typeof value !== 'string') throw new Error('Некорректный репозиторий GitHub.');
  const trimmed = value.trim();
  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(trimmed)) {
    throw new Error('Некорректный репозиторий GitHub (ожидается владелец/название).');
  }
  const parts = trimmed.split('/');
  if (parts.some(p => p === '.' || p === '..')) throw new Error('Некорректный репозиторий GitHub.');
  return trimmed;
}

function validateBranchName(branch) {
  if (typeof branch !== 'string') throw new Error('Укажите имя ветки.');
  const trimmed = branch.trim();
  if (
    !trimmed ||
    trimmed.length > 120 ||
    !/^[a-zA-Z0-9._/-]+$/.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.lock') ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('@{') ||
    trimmed.startsWith('-')
  ) {
    throw new Error('Некорректное имя ветки Git.');
  }
  return trimmed;
}

function validateRelPath(filePath) {
  if (typeof filePath !== 'string') throw new Error('Укажите путь к файлу.');
  const normalized = filePath.replace(/\\/g, '/').trim().replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0') || normalized.length > 1024) {
    throw new Error('Некорректный путь к файлу.');
  }
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part === '.git')) {
    throw new Error('Недопустимый путь внутри репозитория.');
  }
  return parts.join('/');
}

function resolveLocalRepoPath(folder, relPath) {
  const root = validFolder(folder);
  const cleanRel = validateRelPath(relPath);
  const resolved = path.resolve(root, cleanRel);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error('Путь выходит за пределы папки репозитория.');
  }
  return { root, cleanRel, resolved };
}

function encodeRepoPath(relPath) {
  return relPath.split('/').map(encodeURIComponent).join('/');
}

function encodeBranchRef(branch) {
  return branch.split('/').map(encodeURIComponent).join('/');
}

function parseRepoSlugFromRemote(remoteUrl) {
  if (!remoteUrl || typeof remoteUrl !== 'string') return '';
  const match = remoteUrl.trim().match(/github\.com[:/]([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?\/?$/i);
  return match ? match[1] : '';
}

function isBinaryBuffer(buf, filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  const sample = buf.subarray(0, 8192);
  return sample.includes(0);
}

function mimeForFile(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  return IMAGE_MIME[ext] || 'application/octet-stream';
}

function sanitizeSecret(text, token) {
  let out = String(text || '');
  if (token) {
    out = out.split(token).join('***');
    const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
    out = out.split(basic).join('***');
  }
  return out.replace(/AUTHORIZATION:\s*basic\s+\S+/gi, 'AUTHORIZATION: ***');
}

function progressParser(onProgress = () => {}) {
  return text => {
    const match = text.match(/(Receiving objects|Resolving deltas|Compressing objects|Writing objects):\s+(\d+)%/);
    if (match) onProgress({ stage: match[1], percent: Number(match[2]) });
  };
}

function ghApiRequest(endpoint, { method = 'GET', token = '', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint.startsWith('/') ? endpoint : `/${endpoint}`, GITHUB_API_ORIGIN);
    if (url.origin !== GITHUB_API_ORIGIN) {
      return reject(new Error('Недопустимый адрес GitHub API.'));
    }

    const payload = body !== null && body !== undefined ? JSON.stringify(body) : null;
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Hermes-Launcher'
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }

    const req = https.request(url, { method, headers, timeout: 30000 }, res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > 15 * 1024 * 1024) {
          req.destroy(new Error('Ответ GitHub API превышает допустимый размер.'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        if (raw) {
          try { parsed = JSON.parse(raw); } catch { parsed = { message: raw }; }
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return resolve({ status: res.statusCode, data: parsed });
        }
        const apiMessage = parsed && typeof parsed.message === 'string' ? parsed.message : `HTTP ${res.statusCode}`;
        let human = apiMessage;
        if (res.statusCode === 401) human = 'Неверный или истёкший токен GitHub (PAT).';
        else if (res.statusCode === 403) human = `Доступ к GitHub запрещён или превышен лимит API: ${apiMessage}`;
        else if (res.statusCode === 404) human = `Ресурс GitHub не найден: ${apiMessage}`;
        else if (res.statusCode === 409) human = `Конфликт состояния репозитория: ${apiMessage}`;
        else if (res.statusCode === 422) human = `Ошибка данных GitHub: ${apiMessage}`;
        const err = new Error(human);
        err.statusCode = res.statusCode;
        err.apiMessage = apiMessage;
        reject(err);
      });
    });

    req.on('timeout', () => req.destroy(new Error('Превышено время ожидания ответа от GitHub API.')));
    req.on('error', err => reject(new Error(sanitizeSecret(err.message, token))));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function createGitHubService({ apiKeys = null } = {}) {
  function getPat() {
    if (!apiKeys || typeof apiKeys.get !== 'function') return '';
    try { return apiKeys.get('github') || ''; } catch { return ''; }
  }

  async function resolveToken() {
    const pat = getPat();
    if (pat) return { token: pat, method: 'pat' };
    const ghToken = await run('gh', ['auth', 'token'], 8000);
    if (ghToken.ok && ghToken.output.trim()) {
      return { token: ghToken.output.trim(), method: 'gh' };
    }
    return { token: '', method: 'none' };
  }

  async function requireToken() {
    const { token } = await resolveToken();
    if (!token) {
      throw new Error('Требуется подключить GitHub: сохраните персональный токен доступа (PAT) или выполните вход через gh CLI.');
    }
    return token;
  }

  async function runGit(args, cwd, timeout = 60000, onProgress = null) {
    const { token } = await resolveToken();
    const gitArgs = [];
    if (token) {
      const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
      gitArgs.push('-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`);
    }
    gitArgs.push(...args);

    const prevPrompt = process.env.GIT_TERMINAL_PROMPT;
    process.env.GIT_TERMINAL_PROMPT = '0';
    try {
      const result = onProgress
        ? await runStreaming('git', gitArgs, timeout, cwd, progressParser(onProgress))
        : await run('git', gitArgs, timeout, cwd);
      if (!result.ok) {
        result.error = sanitizeSecret(result.error, token);
        result.diagnostic = sanitizeSecret(result.diagnostic, token);
      }
      return result;
    } finally {
      if (prevPrompt === undefined) delete process.env.GIT_TERMINAL_PROMPT;
      else process.env.GIT_TERMINAL_PROMPT = prevPrompt;
    }
  }

  async function githubCli(args, cwd, timeout = 60000, onProgress) {
    const result = onProgress ? await runStreaming('gh', args, timeout, cwd, progressParser(onProgress)) : await run('gh', args, timeout, cwd);
    if (!result.ok) throw new Error(result.error || 'Ошибка GitHub CLI.');
    return result.output;
  }

  async function saveToken(rawToken) {
    if (!apiKeys || typeof apiKeys.set !== 'function') throw new Error('Хранилище ключей недоступно.');
    if (typeof rawToken !== 'string' || !rawToken.trim() || rawToken.trim().length > 4096) {
      throw new Error('Введите корректный токен GitHub (PAT).');
    }
    const token = rawToken.trim();
    const { data: user } = await ghApiRequest('/user', { token });
    apiKeys.set('github', token);
    return {
      authenticated: true,
      method: 'pat',
      hasPat: true,
      username: user.login || '',
      message: user.login ? `Подключён по токену @${user.login}` : 'Токен GitHub сохранён.'
    };
  }

  async function clearToken() {
    if (apiKeys && typeof apiKeys.clear === 'function') {
      apiKeys.clear('github');
    }
    return authStatus();
  }

  async function authStatus() {
    const pat = getPat();
    if (pat) {
      try {
        const { data: user } = await ghApiRequest('/user', { token: pat });
        return {
          installed: true,
          authenticated: true,
          method: 'pat',
          hasPat: true,
          username: user.login || '',
          message: user.login ? `Подключён аккаунт @${user.login} (PAT)` : 'GitHub подключён по токену (PAT).'
        };
      } catch (err) {
        return {
          installed: true,
          authenticated: false,
          method: 'pat',
          hasPat: true,
          username: '',
          message: err.message
        };
      }
    }

    const version = await run('gh', ['--version'], 15000);
    if (!version.ok) {
      return {
        installed: false,
        authenticated: false,
        method: 'none',
        hasPat: false,
        username: '',
        message: 'Сохраните GitHub PAT для работы через API или установите GitHub CLI (gh).'
      };
    }

    const ghStatus = await run('gh', ['auth', 'status', '--hostname', 'github.com'], 20000);
    if (!ghStatus.ok) {
      return {
        installed: true,
        authenticated: false,
        method: 'none',
        hasPat: false,
        username: '',
        message: 'Сохраните токен GitHub (PAT) или выполните вход через gh CLI.'
      };
    }

    const user = await run('gh', ['api', 'user', '--jq', '.login'], 20000);
    const username = user.ok ? user.output.trim() : '';
    return {
      installed: true,
      authenticated: true,
      method: 'gh',
      hasPat: false,
      username,
      message: username ? `Подключён аккаунт @${username} (gh CLI)` : 'GitHub подключён (gh CLI).'
    };
  }

  async function login() {
    if (process.platform !== 'win32') {
      throw new Error('Интерактивный вход через gh CLI доступен в Windows; используйте вход по токену доступа (PAT).');
    }
    const version = await run('gh', ['--version'], 15000);
    if (!version.ok) throw new Error('GitHub CLI (gh) не найден. Используйте токен доступа (PAT) или установите gh.');

    const child = spawn('cmd.exe', [
      '/c', 'start', '"GitHub CLI — авторизация"',
      'cmd.exe', '/k', 'gh auth login --web --git-protocol https --hostname github.com'
    ], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return { started: true, message: 'Открылось окно GitHub CLI. Следуйте инструкции в нём, затем нажмите «Проверить подключение».' };
  }

  async function logout() {
    const hadPat = Boolean(getPat());
    if (hadPat && apiKeys && typeof apiKeys.clear === 'function') {
      apiKeys.clear('github');
    }
    const current = await authStatus();
    if (current.authenticated && current.method === 'gh') {
      const result = await run('gh', ['auth', 'logout', '--hostname', 'github.com', '--user', current.username], 30000);
      if (!result.ok) throw new Error(result.error || 'Не удалось выйти из GitHub.');
    }
    return { authenticated: false, hasPat: false, message: 'Аккаунт GitHub отключён.' };
  }

  async function list() {
    const { token } = await resolveToken();
    if (token) {
      const { data } = await ghApiRequest('/user/repos?sort=updated&per_page=100&affiliation=owner,collaborator,organization_member', { token });
      const repositories = (Array.isArray(data) ? data : []).map(r => ({
        nameWithOwner: r.full_name,
        name: r.name,
        description: r.description || '',
        isPrivate: Boolean(r.private),
        defaultBranch: r.default_branch || 'main',
        updatedAt: r.updated_at,
        htmlUrl: r.html_url
      }));
      return { repositories };
    }
    const output = await githubCli(['repo', 'list', '--limit', '100', '--json', 'nameWithOwner,name,description,isPrivate,updatedAt'], process.cwd());
    try { return { repositories: JSON.parse(output || '[]') }; }
    catch { throw new Error('GitHub вернул некорректный список репозиториев.'); }
  }

  async function status(folder) {
    const cwd = validFolder(folder);
    const branchRes = await run('git', ['branch', '--show-current'], 15000, cwd);
    const statusRes = await run('git', ['status', '--porcelain=v1', '-uall'], 30000, cwd);
    if (!statusRes.ok) throw new Error(statusRes.error || 'Папка не является Git-репозиторием.');

    const currentBranch = branchRes.ok ? branchRes.output.trim() : '';
    const files = [];
    for (const line of statusRes.output.split(/\r?\n/)) {
      if (!line || line.length < 4) continue;
      const code = line.slice(0, 2);
      let filePath = line.slice(3).trim();
      if (filePath.includes(' -> ')) filePath = filePath.split(' -> ').pop().trim();
      if (filePath.startsWith('"') && filePath.endsWith('"')) filePath = filePath.slice(1, -1);
      let statusLabel = 'modified';
      if (code.includes('?')) statusLabel = 'added';
      else if (code.includes('A')) statusLabel = 'added';
      else if (code.includes('D')) statusLabel = 'deleted';
      else if (code.includes('R')) statusLabel = 'renamed';
      files.push({ path: filePath, code: code.trim(), status: statusLabel });
    }

    const remote = await run('git', ['remote', 'get-url', 'origin'], 15000, cwd);
    const remoteUrl = remote.ok ? remote.output.trim() : '';
    const repoSlug = parseRepoSlugFromRemote(remoteUrl);
    return {
      branch: currentBranch || 'HEAD',
      changes: files.map(f => `${f.code} ${f.path}`),
      files,
      remote: remoteUrl,
      repoSlug
    };
  }

  async function listBranches({ repo = '', folder = '' } = {}) {
    let targetRepo = repo ? repoName(repo) : '';
    let localBranches = [];
    let currentBranch = '';

    if (folder && fs.existsSync(folder)) {
      try {
        const localStatus = await status(folder);
        currentBranch = localStatus.branch;
        if (!targetRepo && localStatus.repoSlug) targetRepo = localStatus.repoSlug;
        const br = await run('git', ['branch', '--format=%(refname:short)'], 15000, validFolder(folder));
        if (br.ok) {
          localBranches = br.output.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        }
      } catch (_) {}
    }

    let remoteBranches = [];
    let defaultBranch = '';
    const { token } = await resolveToken();
    if (token && targetRepo) {
      const [repoRes, branchesRes] = await Promise.all([
        ghApiRequest(`/repos/${targetRepo}`, { token }),
        ghApiRequest(`/repos/${targetRepo}/branches?per_page=100`, { token })
      ]);
      defaultBranch = repoRes.data?.default_branch || '';
      remoteBranches = (Array.isArray(branchesRes.data) ? branchesRes.data : []).map(b => b.name).filter(Boolean);
    }

    const merged = [...new Set([...(currentBranch ? [currentBranch] : []), ...localBranches, ...remoteBranches])];
    return {
      repo: targetRepo,
      defaultBranch: defaultBranch || merged[0] || 'main',
      currentBranch: currentBranch || defaultBranch || merged[0] || 'main',
      branches: merged
    };
  }

  async function createBranch({ repo = '', folder = '', branchName, fromBranch = '' } = {}) {
    const newBranch = validateBranchName(branchName);
    let targetRepo = repo ? repoName(repo) : '';

    if (folder && fs.existsSync(path.join(folder, '.git'))) {
      const cwd = validFolder(folder);
      const args = ['checkout', '-b', newBranch];
      if (fromBranch) args.push(validateBranchName(fromBranch));
      const res = await run('git', args, 30000, cwd);
      if (!res.ok) throw new Error(res.error || 'Не удалось создать локальную ветку.');
      const st = await status(cwd);
      if (!targetRepo && st.repoSlug) targetRepo = st.repoSlug;
    }

    const { token } = await resolveToken();
    if (token && targetRepo) {
      let baseName = fromBranch ? validateBranchName(fromBranch) : '';
      if (!baseName) {
        const repoInfo = await ghApiRequest(`/repos/${targetRepo}`, { token });
        baseName = repoInfo.data?.default_branch || 'main';
      }
      const refRes = await ghApiRequest(`/repos/${targetRepo}/git/ref/heads/${encodeBranchRef(baseName)}`, { token });
      const baseSha = refRes.data?.object?.sha;
      if (!baseSha) throw new Error(`Не найден исходный коммит ветки ${baseName}.`);
      await ghApiRequest(`/repos/${targetRepo}/git/refs`, {
        method: 'POST',
        token,
        body: { ref: `refs/heads/${newBranch}`, sha: baseSha }
      });
    } else if (!folder) {
      await requireToken();
    }

    return { branch: newBranch, repo: targetRepo };
  }

  async function switchBranch({ folder, branchName }) {
    const cwd = validFolder(folder);
    const branch = validateBranchName(branchName);
    let res = await run('git', ['checkout', branch], 30000, cwd);
    if (!res.ok) {
      await runGit(['fetch', 'origin', branch], cwd, 60000);
      res = await run('git', ['checkout', '-b', branch, `origin/${branch}`], 30000, cwd);
    }
    if (!res.ok) throw new Error(res.error || `Не удалось переключиться на ветку ${branch}.`);
    return { branch };
  }

  async function clone(repo, parentFolder, onProgress, branch = '') {
    const parent = validFolder(parentFolder);
    const repoFull = repoName(repo);
    const name = repoFull.split('/')[1];
    const targetPath = path.join(parent, name);
    if (fs.existsSync(targetPath)) {
      throw new Error(`Папка ${name} уже существует в указанном каталоге.`);
    }

    const { token } = await resolveToken();
    if (token) {
      const args = ['clone', '--progress'];
      if (branch) args.push('--branch', validateBranchName(branch));
      args.push(`https://github.com/${repoFull}.git`, targetPath);
      const res = await runGit(args, parent, 300000, onProgress);
      if (!res.ok) throw new Error(res.error || 'Не удалось клонировать репозиторий.');
      return { path: targetPath };
    }

    const ghArgs = ['repo', 'clone', repoFull, targetPath];
    if (branch) ghArgs.push('--', '--branch', validateBranchName(branch));
    await githubCli(ghArgs, process.cwd(), 300000, onProgress);
    return { path: targetPath };
  }

  async function pull(folder, onProgress) {
    const cwd = validFolder(folder);
    const result = await runGit(['pull', '--ff-only', '--progress'], cwd, 300000, onProgress);
    if (!result.ok) throw new Error(result.error || 'Не удалось загрузить изменения.');
    return { output: result.output || 'Изменения уже актуальны.' };
  }

  async function push(folder, message, onProgress, options = {}) {
    const cwd = validFolder(folder);
    const selectedFiles = Array.isArray(options.files) ? options.files.map(validateRelPath) : null;
    if (selectedFiles && selectedFiles.length) {
      const add = await run('git', ['add', '-A', '--', ...selectedFiles], 60000, cwd);
      if (!add.ok) throw new Error(add.error || 'Не удалось подготовить выбранные файлы.');
    } else {
      const add = await run('git', ['add', '-A'], 60000, cwd);
      if (!add.ok) throw new Error(add.error || 'Не удалось подготовить изменения.');
    }

    const commitMessage = typeof message === 'string' && message.trim()
      ? message.trim().slice(0, 200)
      : 'Изменения из Hermes Launcher';
    const commit = await run('git', ['commit', '-m', commitMessage], 60000, cwd);
    if (!commit.ok && !/nothing to commit|nothing added/i.test(`${commit.output}\n${commit.error}`)) {
      throw new Error(commit.error || 'Не удалось создать коммит.');
    }

    const pushArgs = ['push', '--progress'];
    if (options.branch) {
      pushArgs.push('-u', 'origin', validateBranchName(options.branch));
    }
    const pushResult = await runGit(pushArgs, cwd, 300000, onProgress);
    if (!pushResult.ok) throw new Error(pushResult.error || 'Не удалось отправить изменения.');
    return { output: [commit.output, pushResult.output].filter(Boolean).join('\n') || 'Изменения отправлены.' };
  }

  async function getTree({ mode = 'remote', repo = '', branch = '', folder = '' } = {}) {
    if (mode === 'local') {
      const root = validFolder(folder);
      const items = [];
      function walk(dir, relBase) {
        if (items.length >= MAX_TREE_ITEMS) return;
        const entries = fs.readdirSync(dir, { withFileTypes: true })
          .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (items.length >= MAX_TREE_ITEMS) break;
          if (entry.name === '.git' || entry.name === 'node_modules') continue;
          const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            items.push({ path: rel, type: 'tree', size: 0 });
            walk(full, rel);
          } else if (entry.isFile()) {
            let size = 0;
            try { size = fs.statSync(full).size; } catch (_) {}
            items.push({ path: rel, type: 'blob', size });
          }
        }
      }
      walk(root, '');
      let st = { branch: '', repoSlug: '' };
      try { st = await status(root); } catch (_) {}
      return {
        mode: 'local',
        folder: root,
        repo: repo || st.repoSlug || '',
        branch: st.branch || branch || 'HEAD',
        truncated: items.length >= MAX_TREE_ITEMS,
        items
      };
    }

    const token = await requireToken();
    const targetRepo = repoName(repo);
    let targetBranch = branch ? validateBranchName(branch) : '';
    if (!targetBranch) {
      const repoRes = await ghApiRequest(`/repos/${targetRepo}`, { token });
      targetBranch = repoRes.data?.default_branch || 'main';
    }

    try {
      const { data } = await ghApiRequest(`/repos/${targetRepo}/git/trees/${encodeURIComponent(targetBranch)}?recursive=1`, { token });
      const items = (Array.isArray(data?.tree) ? data.tree : [])
        .filter(item => item.type === 'blob' || item.type === 'tree')
        .slice(0, MAX_TREE_ITEMS)
        .map(item => ({ path: item.path, type: item.type, size: item.size || 0, sha: item.sha || '' }))
        .sort((a, b) => Number(b.type === 'tree') - Number(a.type === 'tree') || a.path.localeCompare(b.path));
      return {
        mode: 'remote',
        repo: targetRepo,
        branch: targetBranch,
        truncated: Boolean(data?.truncated) || items.length >= MAX_TREE_ITEMS,
        empty: false,
        items
      };
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 409) {
        return { mode: 'remote', repo: targetRepo, branch: targetBranch, truncated: false, empty: true, items: [] };
      }
      throw err;
    }
  }

  async function readFile({ mode = 'remote', repo = '', branch = '', folder = '', filePath } = {}) {
    if (mode === 'local') {
      const { cleanRel, resolved } = resolveLocalRepoPath(folder, filePath);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new Error('Файл не найден в локальном репозитории.');
      }
      const stat = fs.statSync(resolved);
      if (stat.size > MAX_FILE_BYTES) {
        throw new Error('Файл превышает лимит 10 МБ для просмотра в редакторе.');
      }
      const buf = fs.readFileSync(resolved);
      const binary = isBinaryBuffer(buf, cleanRel);
      const mimeType = mimeForFile(cleanRel);
      return {
        path: cleanRel,
        size: buf.length,
        binary,
        mimeType,
        content: binary ? '' : buf.toString('utf8'),
        base64: binary && mimeType.startsWith('image/') ? buf.toString('base64') : undefined
      };
    }

    const token = await requireToken();
    const targetRepo = repoName(repo);
    const targetBranch = validateBranchName(branch || 'main');
    const cleanRel = validateRelPath(filePath);
    const { data } = await ghApiRequest(
      `/repos/${targetRepo}/contents/${encodeRepoPath(cleanRel)}?ref=${encodeURIComponent(targetBranch)}`,
      { token }
    );
    if (Array.isArray(data) || data.type !== 'file') {
      throw new Error('Выбранный элемент не является файлом.');
    }
    if ((data.size || 0) > MAX_FILE_BYTES) {
      throw new Error('Файл превышает лимит 10 МБ для просмотра в редакторе.');
    }

    let buf;
    if (typeof data.content === 'string') {
      buf = Buffer.from(data.content.replace(/\s+/g, ''), 'base64');
    } else if (data.sha) {
      const blobRes = await ghApiRequest(`/repos/${targetRepo}/git/blobs/${encodeURIComponent(data.sha)}`, { token });
      buf = Buffer.from(String(blobRes.data?.content || '').replace(/\s+/g, ''), 'base64');
    } else {
      buf = Buffer.alloc(0);
    }

    const binary = isBinaryBuffer(buf, cleanRel);
    const mimeType = mimeForFile(cleanRel);
    return {
      path: cleanRel,
      sha: data.sha || '',
      size: buf.length,
      binary,
      mimeType,
      content: binary ? '' : buf.toString('utf8'),
      base64: binary && mimeType.startsWith('image/') ? buf.toString('base64') : undefined
    };
  }

  async function writeLocalFile({ folder, filePath, content = '', contentBase64 = null }) {
    const { cleanRel, resolved } = resolveLocalRepoPath(folder, filePath);
    const buf = typeof contentBase64 === 'string'
      ? Buffer.from(contentBase64, 'base64')
      : Buffer.from(String(content ?? ''), 'utf8');
    if (buf.length > MAX_FILE_BYTES) {
      throw new Error('Размер файла превышает допустимый предел 10 МБ.');
    }
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, buf);
    return { path: cleanRel, size: buf.length };
  }

  async function deleteLocalFile({ folder, filePath }) {
    const { cleanRel, resolved } = resolveLocalRepoPath(folder, filePath);
    if (!fs.existsSync(resolved)) throw new Error('Файл уже отсутствует.');
    fs.unlinkSync(resolved);
    return { deleted: true, path: cleanRel };
  }

  async function localDiff({ folder, filePath }) {
    const { root, cleanRel, resolved } = resolveLocalRepoPath(folder, filePath);
    const unstaged = await run('git', ['diff', '--', cleanRel], 15000, root);
    const staged = await run('git', ['diff', '--cached', '--', cleanRel], 15000, root);
    const combined = [staged.output, unstaged.output].filter(Boolean).join('\n');
    if (combined.trim()) {
      return { path: cleanRel, diff: combined.slice(0, 200000), untracked: false, binary: false };
    }
    if (!fs.existsSync(resolved)) {
      return { path: cleanRel, diff: '--- Файл удалён ---', untracked: false, binary: false };
    }
    const buf = fs.readFileSync(resolved);
    if (isBinaryBuffer(buf, cleanRel)) {
      return { path: cleanRel, diff: `[Бинарный файл · ${buf.length} байт]`, untracked: true, binary: true };
    }
    const preview = buf.toString('utf8').split(/\r?\n/).slice(0, 200).map(l => `+ ${l}`).join('\n');
    return { path: cleanRel, diff: preview, untracked: true, binary: false };
  }

  async function commitRemote({ repo, branch, message, changes, createBranchFrom = '' }) {
    const token = await requireToken();
    const targetRepo = repoName(repo);
    const targetBranch = validateBranchName(branch);
    if (!Array.isArray(changes) || !changes.length) {
      throw new Error('Нет изменений для отправки.');
    }
    if (changes.length > 100) {
      throw new Error('За один коммит можно отправить не более 100 файлов.');
    }
    const commitMsg = typeof message === 'string' && message.trim()
      ? message.trim().slice(0, 500)
      : 'Обновление файлов через Hermes Launcher';

    const validatedChanges = changes.map(item => {
      const cleanPath = validateRelPath(item.path);
      const action = item.action === 'delete' ? 'delete' : 'upsert';
      let base64 = null;
      if (action === 'upsert') {
        base64 = typeof item.contentBase64 === 'string'
          ? item.contentBase64
          : Buffer.from(String(item.content ?? ''), 'utf8').toString('base64');
        const byteLen = Buffer.byteLength(base64, 'base64');
        if (byteLen > MAX_FILE_BYTES) {
          throw new Error(`Файл ${cleanPath} превышает лимит 10 МБ.`);
        }
      }
      return { path: cleanPath, action, base64 };
    });

    const sourceBranch = createBranchFrom ? validateBranchName(createBranchFrom) : targetBranch;
    let baseCommitSha = '';
    let isNewBranch = Boolean(createBranchFrom);

    try {
      const refRes = await ghApiRequest(`/repos/${targetRepo}/git/ref/heads/${encodeBranchRef(sourceBranch)}`, { token });
      baseCommitSha = refRes.data?.object?.sha || '';
    } catch (err) {
      if (err.statusCode !== 404 && err.statusCode !== 409) throw err;
    }

    if (!baseCommitSha) {
      const firstUpsert = validatedChanges.find(c => c.action === 'upsert');
      if (!firstUpsert) throw new Error('Нельзя создать первый коммит с удалением файла в пустом репозитории.');
      const putRes = await ghApiRequest(`/repos/${targetRepo}/contents/${encodeRepoPath(firstUpsert.path)}`, {
        method: 'PUT',
        token,
        body: {
          message: commitMsg,
          content: firstUpsert.base64,
          branch: targetBranch
        }
      });
      if (validatedChanges.length === 1) {
        return {
          commitSha: putRes.data?.commit?.sha || '',
          branch: targetBranch,
          count: 1
        };
      }
      baseCommitSha = putRes.data?.commit?.sha || '';
      isNewBranch = false;
      validatedChanges.splice(validatedChanges.indexOf(firstUpsert), 1);
    }

    const commitRes = await ghApiRequest(`/repos/${targetRepo}/git/commits/${encodeURIComponent(baseCommitSha)}`, { token });
    const baseTreeSha = commitRes.data?.tree?.sha;
    if (!baseTreeSha) throw new Error('Не удалось получить дерево исходного коммита.');

    const treeEntries = [];
    for (const item of validatedChanges) {
      if (item.action === 'delete') {
        treeEntries.push({ path: item.path, mode: '100644', type: 'blob', sha: null });
      } else {
        const blobRes = await ghApiRequest(`/repos/${targetRepo}/git/blobs`, {
          method: 'POST',
          token,
          body: { content: item.base64, encoding: 'base64' }
        });
        treeEntries.push({ path: item.path, mode: '100644', type: 'blob', sha: blobRes.data.sha });
      }
    }

    const newTree = await ghApiRequest(`/repos/${targetRepo}/git/trees`, {
      method: 'POST',
      token,
      body: { base_tree: baseTreeSha, tree: treeEntries }
    });

    const newCommit = await ghApiRequest(`/repos/${targetRepo}/git/commits`, {
      method: 'POST',
      token,
      body: { message: commitMsg, tree: newTree.data.sha, parents: [baseCommitSha] }
    });

    if (isNewBranch) {
      try {
        await ghApiRequest(`/repos/${targetRepo}/git/refs`, {
          method: 'POST',
          token,
          body: { ref: `refs/heads/${targetBranch}`, sha: newCommit.data.sha }
        });
      } catch (err) {
        if (err.statusCode === 422) {
          await ghApiRequest(`/repos/${targetRepo}/git/refs/heads/${encodeBranchRef(targetBranch)}`, {
            method: 'PATCH',
            token,
            body: { sha: newCommit.data.sha, force: false }
          });
        } else {
          throw err;
        }
      }
    } else {
      await ghApiRequest(`/repos/${targetRepo}/git/refs/heads/${encodeBranchRef(targetBranch)}`, {
        method: 'PATCH',
        token,
        body: { sha: newCommit.data.sha, force: false }
      });
    }

    return {
      commitSha: newCommit.data.sha,
      branch: targetBranch,
      count: validatedChanges.length
    };
  }

  async function createPullRequest({ repo = '', folder = '', title, body = '', head, base }) {
    const token = await requireToken();
    let targetRepo = repo ? repoName(repo) : '';
    if (!targetRepo && folder) {
      const st = await status(folder);
      targetRepo = st.repoSlug;
    }
    targetRepo = repoName(targetRepo);
    const prTitle = typeof title === 'string' && title.trim() ? title.trim().slice(0, 250) : '';
    if (!prTitle) throw new Error('Укажите заголовок Pull Request.');
    const headBranch = validateBranchName(head);
    const baseBranch = validateBranchName(base);
    if (headBranch === baseBranch) {
      throw new Error('Исходная и целевая ветки Pull Request должны отличаться.');
    }

    const { data } = await ghApiRequest(`/repos/${targetRepo}/pulls`, {
      method: 'POST',
      token,
      body: {
        title: prTitle,
        body: typeof body === 'string' ? body.slice(0, 32000) : '',
        head: headBranch,
        base: baseBranch
      }
    });
    return {
      number: data.number,
      url: data.html_url,
      title: data.title,
      state: data.state
    };
  }

  return {
    saveToken,
    clearToken,
    authStatus,
    login,
    logout,
    status,
    list,
    listBranches,
    createBranch,
    switchBranch,
    clone,
    pull,
    push,
    getTree,
    readFile,
    writeLocalFile,
    deleteLocalFile,
    localDiff,
    commitRemote,
    createPullRequest
  };
}

const defaultInstance = createGitHubService();

module.exports = {
  createGitHubService,
  validateRelPath,
  validateBranchName,
  repoName,
  parseRepoSlugFromRemote,
  ...defaultInstance
};
