'use strict';
(function (root) {
  root.HermesUI = root.HermesUI || {};

  function el(id) {
    return document.getElementById(id);
  }

  const state = {
    mode: 'remote',
    repo: '',
    branch: '',
    defaultBranch: 'main',
    branches: [],
    folder: '',
    tree: [],
    activeFile: null,
    dirtyEditor: false,
    pendingRemoteChanges: new Map(),
    localChanges: [],
    selectedDiffPath: '',
    diffVisible: true
  };

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes || 0} Б`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
  }

  function buildSimpleDiff(filePath, oldText, newText) {
    if (oldText === newText) return 'Нет текстовых изменений.';
    const oldLines = String(oldText || '').split(/\r?\n/);
    const newLines = String(newText || '').split(/\r?\n/);
    const out = [`--- a/${filePath}`, `+++ b/${filePath}`];
    const maxLen = Math.max(oldLines.length, newLines.length);
    let shown = 0;
    for (let i = 0; i < maxLen && shown < 250; i++) {
      const a = oldLines[i];
      const b = newLines[i];
      if (a === b) continue;
      if (a !== undefined) { out.push(`- ${a}`); shown++; }
      if (b !== undefined) { out.push(`+ ${b}`); shown++; }
    }
    if (shown >= 250) out.push('… (показаны первые 250 строк изменений)');
    return out.join('\n');
  }

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      if (file.size > 10 * 1024 * 1024) {
        reject(new Error(`Файл ${file.name} превышает ограничение 10 МБ.`));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        const comma = result.indexOf(',');
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(new Error(`Не удалось прочитать файл ${file.name}.`));
      reader.readAsDataURL(file);
    });
  }

  function isLikelyBinaryName(name) {
    return /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tar|7z|rar|exe|dll|so|woff2?|ttf|otf|mp3|mp4|wav|wasm|bin|db|sqlite)$/i.test(name || '');
  }

  function setWorkspaceTab(tab) {
    const isGithub = tab === 'github';
    const termView = el('terminalWorkspaceView');
    const ghView = el('githubWorkspaceView');
    const termBtn = el('modeTerminalBtn');
    const ghBtn = el('modeGithubBtn');

    if (termView) termView.hidden = isGithub;
    if (ghView) ghView.hidden = !isGithub;
    if (termBtn) termBtn.setAttribute('aria-selected', String(!isGithub));
    if (ghBtn) ghBtn.setAttribute('aria-selected', String(isGithub));

    if (!isGithub && root.HermesUI.terminal) {
      setTimeout(() => root.HermesUI.terminal.fitTerminal(), 0);
    }
  }

  function updateSourceButtons() {
    const remoteBtn = el('ghModeRemoteBtn');
    const localBtn = el('ghModeLocalBtn');
    if (remoteBtn) remoteBtn.setAttribute('aria-pressed', String(state.mode === 'remote'));
    if (localBtn) localBtn.setAttribute('aria-pressed', String(state.mode === 'local'));

    const label = el('ghActiveRepoLabel');
    if (label) {
      if (state.mode === 'local') {
        label.textContent = state.folder ? `Локально: ${state.folder}` : 'Локальная папка не выбрана';
      } else {
        label.textContent = state.repo ? `GitHub: ${state.repo}` : 'Репозиторий не выбран';
      }
    }
  }

  function populateBranchSelects() {
    const targets = [el('ghWorkspaceBranch'), el('githubBranchPicker'), el('ghPrBaseBranch')];
    for (const select of targets) {
      if (!select) continue;
      const isPrBase = select.id === 'ghPrBaseBranch';
      select.replaceChildren();
      if (!state.branches.length) {
        select.appendChild(new Option('Ветка…', ''));
        continue;
      }
      for (const b of state.branches) {
        select.appendChild(new Option(b, b));
      }
      if (isPrBase) {
        const preferred = state.branches.find(b => b === state.defaultBranch && b !== state.branch)
          || state.branches.find(b => b !== state.branch)
          || state.branches[0];
        select.value = preferred || '';
      } else {
        select.value = state.branches.includes(state.branch) ? state.branch : (state.branches[0] || '');
      }
    }
  }

  function getRemoteStatusMap() {
    const map = new Map();
    for (const [filePath, item] of state.pendingRemoteChanges.entries()) {
      if (item.action === 'delete') map.set(filePath, 'deleted');
      else if (item.isNew) map.set(filePath, 'added');
      else map.set(filePath, 'modified');
    }
    return map;
  }

  function getLocalStatusMap() {
    const map = new Map();
    for (const item of state.localChanges) {
      map.set(item.path, item.status);
    }
    return map;
  }

  function renderTree() {
    const container = el('ghFileTree');
    const search = el('ghFileSearch');
    if (!container) return;

    const query = (search?.value || '').trim().toLowerCase();
    const statusMap = state.mode === 'remote' ? getRemoteStatusMap() : getLocalStatusMap();

    const items = [...state.tree];
    if (state.mode === 'remote') {
      const existingPaths = new Set(items.map(i => i.path));
      for (const [filePath, change] of state.pendingRemoteChanges.entries()) {
        if (change.action === 'upsert' && !existingPaths.has(filePath)) {
          items.push({ path: filePath, type: 'blob', size: change.size || 0 });
        }
      }
      items.sort((a, b) => Number(b.type === 'tree') - Number(a.type === 'tree') || a.path.localeCompare(b.path));
    }

    const filtered = query
      ? items.filter(item => item.type === 'blob' && item.path.toLowerCase().includes(query))
      : items;

    container.replaceChildren();
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'hint';
      empty.textContent = query ? 'Файлы по фильтру не найдены.' : 'Файлы не загружены. Выберите репозиторий или папку и нажмите «Обновить».';
      container.appendChild(empty);
      return;
    }

    for (const item of filtered) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `gh-tree-item${item.type === 'tree' ? ' is-dir' : ''}`;
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-selected', String(state.activeFile?.path === item.path));

      const nameSpan = document.createElement('span');
      nameSpan.className = 'gh-tree-name';
      nameSpan.textContent = item.type === 'tree' ? `📁 ${item.path}` : item.path;
      nameSpan.title = item.path;
      row.appendChild(nameSpan);

      const st = statusMap.get(item.path);
      if (st) {
        const badge = document.createElement('span');
        badge.className = 'gh-tree-status';
        badge.dataset.status = st;
        badge.textContent = st === 'added' ? 'A' : st === 'deleted' ? 'D' : 'M';
        row.appendChild(badge);
      }

      if (item.type === 'blob') {
        row.addEventListener('click', () => {
          openFile(item.path).catch(err => root.HermesUI.notify?.log(err.message, true));
        });
      }
      container.appendChild(row);
    }
  }

  function renderEditor() {
    const pathEl = el('ghCurrentFilePath');
    const dirtyEl = el('ghFileDirtyBadge');
    const emptyEl = el('ghEditorEmpty');
    const editorEl = el('ghFileEditor');
    const binaryEl = el('ghBinaryPreview');
    const binaryMeta = el('ghBinaryMeta');
    const binaryImg = el('ghBinaryImage');
    const saveBtn = el('ghSaveFileBtn');
    const replaceBtn = el('ghReplaceCurrentBtn');
    const deleteBtn = el('ghDeleteFileBtn');

    if (!state.activeFile) {
      if (pathEl) pathEl.textContent = 'Файл не выбран';
      if (dirtyEl) dirtyEl.hidden = true;
      if (emptyEl) emptyEl.hidden = false;
      if (editorEl) { editorEl.hidden = true; editorEl.value = ''; }
      if (binaryEl) binaryEl.hidden = true;
      if (saveBtn) saveBtn.disabled = true;
      if (replaceBtn) replaceBtn.disabled = true;
      if (deleteBtn) deleteBtn.disabled = true;
      return;
    }

    if (pathEl) pathEl.textContent = state.activeFile.path;
    if (dirtyEl) dirtyEl.hidden = !state.dirtyEditor;
    if (emptyEl) emptyEl.hidden = true;
    if (replaceBtn) replaceBtn.disabled = false;
    if (deleteBtn) deleteBtn.disabled = false;

    if (state.activeFile.binary) {
      if (editorEl) editorEl.hidden = true;
      if (binaryEl) binaryEl.hidden = false;
      if (saveBtn) saveBtn.disabled = true;
      if (binaryMeta) {
        binaryMeta.textContent = `Бинарный файл · ${formatBytes(state.activeFile.size)} · ${state.activeFile.mimeType || 'application/octet-stream'}`;
      }
      if (binaryImg) {
        const safeImgMime = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/x-icon'];
        if (state.activeFile.base64 && safeImgMime.includes(state.activeFile.mimeType)) {
          binaryImg.src = `data:${state.activeFile.mimeType};base64,${state.activeFile.base64}`;
          binaryImg.hidden = false;
        } else {
          binaryImg.removeAttribute('src');
          binaryImg.hidden = true;
        }
      }
    } else {
      if (binaryEl) binaryEl.hidden = true;
      if (editorEl) {
        editorEl.hidden = false;
        editorEl.value = state.activeFile.content || '';
      }
      if (saveBtn) saveBtn.disabled = !state.dirtyEditor && !state.activeFile.isNew;
    }
  }

  function renderChanges() {
    const list = el('ghChangesList');
    const summary = el('ghChangesSummary');
    const badge = el('ghChangesBadge');
    const discardBtn = el('ghDiscardChangesBtn');
    const diffEl = el('ghDiffPreview');

    const entries = state.mode === 'remote'
      ? Array.from(state.pendingRemoteChanges.values()).map(item => ({
          path: item.path,
          status: item.action === 'delete' ? 'deleted' : (item.isNew ? 'added' : 'modified'),
          selected: true,
          item
        }))
      : state.localChanges;

    if (summary) summary.textContent = `Изменения к отправке: ${entries.length}`;
    if (badge) {
      badge.textContent = String(entries.length);
      badge.hidden = entries.length === 0;
    }
    if (discardBtn) discardBtn.disabled = state.mode !== 'remote' || entries.length === 0;

    if (!list) return;
    list.replaceChildren();

    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'hint';
      empty.textContent = state.mode === 'remote'
        ? 'Черновиков нет. Измените, загрузите или удалите файлы.'
        : 'Нет локальных изменений в репозитории.';
      list.appendChild(empty);
      if (diffEl) diffEl.textContent = 'Выберите изменённый файл для просмотра различий.';
      return;
    }

    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'gh-change-row';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(state.selectedDiffPath === entry.path));

      if (state.mode === 'local') {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = entry.selected !== false;
        cb.addEventListener('click', ev => ev.stopPropagation());
        cb.addEventListener('change', () => {
          entry.selected = cb.checked;
        });
        row.appendChild(cb);
      }

      const st = document.createElement('span');
      st.className = 'gh-tree-status';
      st.dataset.status = entry.status;
      st.textContent = entry.status === 'added' ? 'A' : entry.status === 'deleted' ? 'D' : 'M';
      row.appendChild(st);

      const pathSpan = document.createElement('span');
      pathSpan.className = 'gh-change-path';
      pathSpan.textContent = entry.path;
      pathSpan.title = entry.path;
      row.appendChild(pathSpan);

      row.addEventListener('click', () => {
        showDiff(entry.path).catch(err => root.HermesUI.notify?.log(err.message, true));
      });

      list.appendChild(row);
    }

    if (!state.selectedDiffPath || !entries.some(e => e.path === state.selectedDiffPath)) {
      showDiff(entries[0].path).catch(() => {});
    }
  }

  async function showDiff(filePath) {
    state.selectedDiffPath = filePath;
    const diffEl = el('ghDiffPreview');
    if (!diffEl) return;

    for (const row of el('ghChangesList')?.querySelectorAll('.gh-change-row') || []) {
      const text = row.querySelector('.gh-change-path')?.textContent;
      row.setAttribute('aria-selected', String(text === filePath));
    }

    if (state.mode === 'remote') {
      const item = state.pendingRemoteChanges.get(filePath);
      if (!item) {
        diffEl.textContent = 'Файл не найден в списке изменений.';
        return;
      }
      if (item.action === 'delete') {
        diffEl.textContent = `--- Файл удалён: ${filePath} ---`;
      } else if (item.binary) {
        diffEl.textContent = `[Бинарный файл для загрузки/замены: ${filePath} · ${formatBytes(item.size)}]`;
      } else {
        diffEl.textContent = buildSimpleDiff(filePath, item.originalContent || '', item.content || '');
      }
      return;
    }

    diffEl.textContent = 'Загрузка diff…';
    const res = await root.HermesUI.call('githubLocalDiff', { folder: state.folder, filePath });
    diffEl.textContent = res.diff || 'Изменения отсутствуют.';
  }

  async function refreshBranches() {
    const repo = state.repo || el('githubRepoPicker')?.value || '';
    const folder = state.folder || el('projectPath')?.value?.trim() || '';
    if (!repo && !folder) return;

    try {
      const res = await root.HermesUI.call('githubBranches', {
        repo: state.mode === 'remote' ? repo : (repo || ''),
        folder: state.mode === 'local' ? folder : ''
      });
      state.branches = res.branches || [];
      state.defaultBranch = res.defaultBranch || state.branches[0] || 'main';
      if (res.repo && !state.repo) state.repo = res.repo;
      if (!state.branch || !state.branches.includes(state.branch)) {
        state.branch = res.currentBranch || state.defaultBranch;
      }
      populateBranchSelects();
    } catch (err) {
      root.HermesUI.notify?.log(`GitHub ветки: ${err.message}`, true);
    }
  }

  async function refreshLocalChanges() {
    if (state.mode !== 'local' || !state.folder) return;
    try {
      const st = await root.HermesUI.call('githubStatus', state.folder);
      const prevSelected = new Map(state.localChanges.map(item => [item.path, item.selected]));
      state.localChanges = (st.files || []).map(f => ({
        ...f,
        selected: prevSelected.has(f.path) ? prevSelected.get(f.path) : true
      }));
      if (st.branch) state.branch = st.branch;
      if (st.repoSlug) state.repo = st.repoSlug;
      updateSourceButtons();
      renderChanges();
      renderTree();
    } catch (err) {
      state.localChanges = [];
      renderChanges();
      root.HermesUI.notify?.log(`GitHub статус: ${err.message}`, true);
    }
  }

  async function loadTree() {
    state.folder = el('projectPath')?.value?.trim() || state.folder;
    if (state.mode === 'remote' && !state.repo) {
      state.tree = [];
      renderTree();
      return;
    }
    if (state.mode === 'local' && !state.folder) {
      state.tree = [];
      renderTree();
      return;
    }

    updateSourceButtons();
    const res = await root.HermesUI.call('githubTree', {
      mode: state.mode,
      repo: state.repo,
      branch: state.branch,
      folder: state.folder
    });
    state.tree = res.items || [];
    if (res.branch) state.branch = res.branch;
    if (res.repo) state.repo = res.repo;
    updateSourceButtons();

    if (state.mode === 'local') {
      await refreshLocalChanges();
    } else {
      renderTree();
      renderChanges();
    }
  }

  async function openFile(filePath) {
    if (state.dirtyEditor && state.activeFile && root.HermesUI.dialogs) {
      const discard = await root.HermesUI.dialogs.confirm(`Есть несохранённые правки в ${state.activeFile.path}. Закрыть без сохранения?`);
      if (!discard) return;
    }

    if (state.mode === 'remote' && state.pendingRemoteChanges.has(filePath)) {
      const staged = state.pendingRemoteChanges.get(filePath);
      if (staged.action === 'delete') {
        throw new Error('Этот файл помечен к удалению в черновиках.');
      }
      state.activeFile = {
        path: filePath,
        binary: Boolean(staged.binary),
        originalContent: staged.originalContent || '',
        content: staged.content || '',
        base64: staged.contentBase64,
        mimeType: staged.mimeType || 'application/octet-stream',
        size: staged.size || 0,
        isNew: Boolean(staged.isNew)
      };
      state.dirtyEditor = false;
      renderTree();
      renderEditor();
      return;
    }

    const res = await root.HermesUI.call('githubReadFile', {
      mode: state.mode,
      repo: state.repo,
      branch: state.branch,
      folder: state.folder,
      filePath
    });
    state.activeFile = {
      path: res.path,
      binary: Boolean(res.binary),
      originalContent: res.content || '',
      content: res.content || '',
      base64: res.base64,
      mimeType: res.mimeType || 'application/octet-stream',
      size: res.size || 0,
      isNew: false
    };
    state.dirtyEditor = false;
    renderTree();
    renderEditor();
  }

  async function saveCurrentFile() {
    if (!state.activeFile || state.activeFile.binary) return;
    const editor = el('ghFileEditor');
    const content = editor ? editor.value : '';

    if (state.mode === 'local') {
      await root.HermesUI.call('githubWriteLocalFile', {
        folder: state.folder,
        filePath: state.activeFile.path,
        content
      });
      state.activeFile.content = content;
      state.activeFile.originalContent = content;
      state.dirtyEditor = false;
      renderEditor();
      await loadTree();
      root.HermesUI.notify?.log(`Файл сохранён: ${state.activeFile.path}`);
      return;
    }

    const prev = state.pendingRemoteChanges.get(state.activeFile.path);
    const originalContent = prev ? prev.originalContent : state.activeFile.originalContent;
    const isNew = prev ? prev.isNew : state.activeFile.isNew;

    state.pendingRemoteChanges.set(state.activeFile.path, {
      action: 'upsert',
      path: state.activeFile.path,
      content,
      originalContent,
      binary: false,
      size: new Blob([content]).size,
      isNew
    });
    state.activeFile.content = content;
    state.dirtyEditor = false;
    renderEditor();
    renderTree();
    renderChanges();
    root.HermesUI.notify?.log(`Черновик сохранён к отправке: ${state.activeFile.path}`);
  }

  async function createNewFile() {
    if (state.mode === 'remote' && !state.repo) throw new Error('Сначала выберите репозиторий GitHub.');
    if (state.mode === 'local' && !state.folder) throw new Error('Сначала укажите локальную папку проекта.');

    const rawPath = await root.HermesUI.dialogs.askText({
      title: 'Путь нового файла в репозитории',
      placeholder: 'например: docs/notes.md или src/config.json'
    });
    if (!rawPath || !rawPath.trim()) return;
    const filePath = rawPath.trim().replace(/\\/g, '/').replace(/^\/+/, '');

    if (state.mode === 'local') {
      await root.HermesUI.call('githubWriteLocalFile', { folder: state.folder, filePath, content: '' });
      await loadTree();
      await openFile(filePath);
      return;
    }

    const existsInTree = state.tree.some(item => item.path === filePath);
    state.pendingRemoteChanges.set(filePath, {
      action: 'upsert',
      path: filePath,
      content: '',
      originalContent: '',
      binary: false,
      size: 0,
      isNew: !existsInTree
    });
    state.activeFile = {
      path: filePath,
      binary: false,
      originalContent: '',
      content: '',
      size: 0,
      isNew: !existsInTree
    };
    state.dirtyEditor = true;
    renderTree();
    renderEditor();
    renderChanges();
  }

  async function uploadFilesFromDisk(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (state.mode === 'remote' && !state.repo) throw new Error('Сначала выберите репозиторий GitHub.');
    if (state.mode === 'local' && !state.folder) throw new Error('Сначала укажите локальную папку проекта.');

    const prefixRaw = await root.HermesUI.dialogs.askText({
      title: 'Папка назначения в репозитории (пусто — корень)',
      value: '',
      placeholder: 'например: assets/images'
    });
    if (prefixRaw === null) return;
    const prefix = prefixRaw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');

    for (const file of files) {
      const targetPath = prefix ? `${prefix}/${file.name}` : file.name;
      const base64 = await readFileAsBase64(file);
      const binary = isLikelyBinaryName(file.name) || (file.type && !file.type.startsWith('text/') && !file.type.includes('json') && !file.type.includes('javascript') && !file.type.includes('xml'));

      if (state.mode === 'local') {
        await root.HermesUI.call('githubWriteLocalFile', {
          folder: state.folder,
          filePath: targetPath,
          contentBase64: base64
        });
      } else {
        const existsInTree = state.tree.some(item => item.path === targetPath);
        state.pendingRemoteChanges.set(targetPath, {
          action: 'upsert',
          path: targetPath,
          contentBase64: base64,
          content: binary ? '' : decodeBase64Utf8(base64),
          originalContent: '',
          binary,
          mimeType: file.type || 'application/octet-stream',
          size: file.size,
          isNew: !existsInTree
        });
      }
    }

    if (state.mode === 'local') {
      await loadTree();
    } else {
      renderTree();
      renderChanges();
    }
    root.HermesUI.notify?.log(`Подготовлено к замене/загрузке файлов: ${files.length}`);
  }

  function decodeBase64Utf8(base64) {
    try {
      const bin = atob(base64);
      const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    } catch (_) {
      return '';
    }
  }

  async function replaceCurrentWithFile(file) {
    if (!file || !state.activeFile) return;
    const targetPath = state.activeFile.path;
    const base64 = await readFileAsBase64(file);
    const binary = isLikelyBinaryName(targetPath) || isLikelyBinaryName(file.name);

    if (state.mode === 'local') {
      await root.HermesUI.call('githubWriteLocalFile', {
        folder: state.folder,
        filePath: targetPath,
        contentBase64: base64
      });
      await loadTree();
      await openFile(targetPath);
      root.HermesUI.notify?.log(`Файл заменён на диске: ${targetPath}`);
      return;
    }

    const existsInTree = state.tree.some(item => item.path === targetPath);
    const prev = state.pendingRemoteChanges.get(targetPath);
    const originalContent = prev ? prev.originalContent : state.activeFile.originalContent;
    const textContent = binary ? '' : decodeBase64Utf8(base64);

    state.pendingRemoteChanges.set(targetPath, {
      action: 'upsert',
      path: targetPath,
      contentBase64: base64,
      content: textContent,
      originalContent,
      binary,
      mimeType: file.type || state.activeFile.mimeType || 'application/octet-stream',
      size: file.size,
      isNew: prev ? prev.isNew : !existsInTree
    });
    await openFile(targetPath);
    renderTree();
    renderChanges();
    root.HermesUI.notify?.log(`Файл подготовлен к замене: ${targetPath}`);
  }

  async function deleteCurrentFile() {
    if (!state.activeFile) return;
    const targetPath = state.activeFile.path;
    const confirmed = await root.HermesUI.dialogs.confirm(`Удалить файл ${targetPath}?`);
    if (!confirmed) return;

    if (state.mode === 'local') {
      await root.HermesUI.call('githubDeleteLocalFile', { folder: state.folder, filePath: targetPath });
      state.activeFile = null;
      state.dirtyEditor = false;
      renderEditor();
      await loadTree();
      root.HermesUI.notify?.log(`Файл удалён: ${targetPath}`);
      return;
    }

    const existsInTree = state.tree.some(item => item.path === targetPath);
    if (!existsInTree) {
      state.pendingRemoteChanges.delete(targetPath);
    } else {
      state.pendingRemoteChanges.set(targetPath, {
        action: 'delete',
        path: targetPath,
        originalContent: state.activeFile.originalContent || ''
      });
    }
    state.activeFile = null;
    state.dirtyEditor = false;
    renderTree();
    renderEditor();
    renderChanges();
    root.HermesUI.notify?.log(`Файл помечен на удаление: ${targetPath}`);
  }

  async function createNewBranch(customName) {
    const branchName = customName || await root.HermesUI.dialogs.askText({
      title: 'Название новой ветки',
      placeholder: 'например: feat/update-config'
    });
    if (!branchName || !branchName.trim()) return null;

    const res = await root.HermesUI.call('githubCreateBranch', {
      repo: state.repo,
      folder: state.mode === 'local' ? state.folder : '',
      branchName: branchName.trim(),
      fromBranch: state.branch
    });
    state.branch = res.branch;
    await refreshBranches();
    if (state.mode === 'local') await loadTree();
    root.HermesUI.notify?.log(`Создана и выбрана ветка: ${res.branch}`);
    return res.branch;
  }

  async function switchToBranch(branchName) {
    if (!branchName) return;
    if (state.mode === 'local' && state.folder) {
      await root.HermesUI.call('githubSwitchBranch', { folder: state.folder, branchName });
    }
    state.branch = branchName;
    state.pendingRemoteChanges.clear();
    state.activeFile = null;
    state.dirtyEditor = false;
    populateBranchSelects();
    renderEditor();
    await loadTree();
    root.HermesUI.notify?.log(`Выбрана ветка: ${branchName}`);
  }

  async function commitAndPush({ createNewBranch: createBranchFlag = false } = {}) {
    if (state.dirtyEditor && state.activeFile && !state.activeFile.binary) {
      await saveCurrentFile();
    }

    const msgInput = el('ghCommitMessage');
    const message = (msgInput?.value || '').trim() || 'Обновление файлов через Hermes Launcher';
    let targetBranch = state.branch;
    let createFrom = '';

    if (createBranchFlag) {
      const asked = await root.HermesUI.dialogs.askText({
        title: 'Имя новой ветки для отправки изменений',
        placeholder: 'например: patch/update-files'
      });
      if (!asked || !asked.trim()) return;
      targetBranch = asked.trim();
      createFrom = state.branch || state.defaultBranch;
    }

    if (state.mode === 'remote') {
      if (!state.repo) throw new Error('Выберите репозиторий GitHub.');
      const changes = Array.from(state.pendingRemoteChanges.values()).map(item => ({
        path: item.path,
        action: item.action,
        content: item.content,
        contentBase64: item.contentBase64
      }));
      if (!changes.length) throw new Error('Нет изменений для отправки в GitHub.');

      const res = await root.HermesUI.call('githubCommitRemote', {
        repo: state.repo,
        branch: targetBranch,
        message,
        changes,
        createBranchFrom: createFrom
      });
      state.pendingRemoteChanges.clear();
      state.branch = res.branch;
      if (msgInput) msgInput.value = '';
      await refreshBranches();
      await loadTree();
      root.HermesUI.notify?.log(`Отправлено в GitHub (${res.branch}): ${res.count} файл(ов).`);
      return;
    }

    if (!state.folder) throw new Error('Укажите локальную папку репозитория.');
    const selectedFiles = state.localChanges.filter(f => f.selected !== false).map(f => f.path);
    if (!selectedFiles.length) throw new Error('Выберите хотя бы один изменённый файл для отправки.');

    if (createBranchFlag) {
      await createNewBranch(targetBranch);
    }

    const res = await root.HermesUI.call('githubPush', state.folder, message, {
      files: selectedFiles,
      branch: targetBranch
    });
    if (msgInput) msgInput.value = '';
    await refreshBranches();
    await loadTree();
    root.HermesUI.notify?.log(`GitHub push: ${res.output}`);
  }

  function openPrForm() {
    const form = el('ghPrForm');
    if (!form) return;
    populateBranchSelects();
    form.hidden = false;
    const titleEl = el('ghPrTitle');
    if (titleEl && !titleEl.value.trim()) {
      titleEl.value = el('ghCommitMessage')?.value?.trim() || `Обновление в ветке ${state.branch}`;
    }
    titleEl?.focus();
  }

  async function submitPullRequest() {
    const title = el('ghPrTitle')?.value?.trim() || '';
    const body = el('ghPrBody')?.value || '';
    const base = el('ghPrBaseBranch')?.value || state.defaultBranch;
    const resultEl = el('ghPrResult');

    const res = await root.HermesUI.call('githubCreatePr', {
      repo: state.repo,
      folder: state.mode === 'local' ? state.folder : '',
      title,
      body,
      head: state.branch,
      base
    });

    if (resultEl) {
      resultEl.replaceChildren();
      const label = document.createTextNode(`PR #${res.number} создан: `);
      resultEl.appendChild(label);
      if (typeof res.url === 'string' && /^https:\/\//i.test(res.url)) {
        const link = document.createElement('a');
        link.href = res.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.className = 'gh-pr-link';
        link.textContent = res.url;
        resultEl.appendChild(link);
      }
    }
    root.HermesUI.notify?.log(`Pull Request #${res.number} создан.`);
  }

  async function openFromPanel(opts = {}) {
    if (opts.mode) state.mode = opts.mode;
    if (opts.repo !== undefined) state.repo = opts.repo;
    if (opts.branch) state.branch = opts.branch;
    if (opts.folder !== undefined) state.folder = opts.folder;
    setWorkspaceTab('github');
    updateSourceButtons();
    await refreshBranches();
    await loadTree();
  }

  function setRepoContext(repo, branch = '') {
    state.repo = repo || '';
    if (branch) state.branch = branch;
    updateSourceButtons();
    refreshBranches().catch(() => {});
  }

  function init() {
    el('modeTerminalBtn')?.addEventListener('click', () => setWorkspaceTab('terminal'));
    el('modeGithubBtn')?.addEventListener('click', () => {
      setWorkspaceTab('github');
      if (!state.tree.length && (state.repo || state.folder)) {
        openFromPanel().catch(err => root.HermesUI.notify?.log(err.message, true));
      }
    });

    el('ghModeRemoteBtn')?.addEventListener('click', () => {
      state.mode = 'remote';
      state.activeFile = null;
      state.dirtyEditor = false;
      renderEditor();
      openFromPanel({ mode: 'remote' }).catch(err => root.HermesUI.notify?.log(err.message, true));
    });

    el('ghModeLocalBtn')?.addEventListener('click', () => {
      state.mode = 'local';
      state.folder = el('projectPath')?.value?.trim() || state.folder;
      state.activeFile = null;
      state.dirtyEditor = false;
      renderEditor();
      openFromPanel({ mode: 'local', folder: state.folder }).catch(err => root.HermesUI.notify?.log(err.message, true));
    });

    el('ghWorkspaceBranch')?.addEventListener('change', event => {
      switchToBranch(event.target.value).catch(err => root.HermesUI.notify?.log(err.message, true));
    });

    el('ghWorkspaceNewBranchBtn')?.addEventListener('click', () => {
      createNewBranch().catch(err => root.HermesUI.notify?.log(err.message, true));
    });

    el('ghRefreshTreeBtn')?.addEventListener('click', () => {
      loadTree().catch(err => root.HermesUI.notify?.log(err.message, true));
    });

    el('ghFileSearch')?.addEventListener('input', renderTree);

    el('ghFileEditor')?.addEventListener('input', () => {
      if (state.activeFile && !state.activeFile.binary) {
        state.dirtyEditor = true;
        renderEditor();
      }
    });

    el('ghSaveFileBtn')?.addEventListener('click', () => {
      saveCurrentFile().catch(err => root.HermesUI.notify?.log(err.message, true));
    });

    el('ghNewFileBtn')?.addEventListener('click', () => {
      createNewFile().catch(err => root.HermesUI.notify?.log(err.message, true));
    });

    el('ghUploadFileBtn')?.addEventListener('click', () => el('ghFileUploadInput')?.click());
    el('ghFileUploadInput')?.addEventListener('change', event => {
      const files = event.target.files;
      uploadFilesFromDisk(files)
        .catch(err => root.HermesUI.notify?.log(err.message, true))
        .finally(() => { event.target.value = ''; });
    });

    el('ghReplaceCurrentBtn')?.addEventListener('click', () => el('ghReplaceFileInput')?.click());
    el('ghBinaryReplaceBtn')?.addEventListener('click', () => el('ghReplaceFileInput')?.click());
    el('ghReplaceFileInput')?.addEventListener('change', event => {
      const file = event.target.files?.[0];
      replaceCurrentWithFile(file)
        .catch(err => root.HermesUI.notify?.log(err.message, true))
        .finally(() => { event.target.value = ''; });
    });

    el('ghDeleteFileBtn')?.addEventListener('click', () => {
      deleteCurrentFile().catch(err => root.HermesUI.notify?.log(err.message, true));
    });

    el('ghToggleDiffBtn')?.addEventListener('click', () => {
      state.diffVisible = !state.diffVisible;
      const body = el('ghChangesBody');
      const btn = el('ghToggleDiffBtn');
      if (body) body.hidden = !state.diffVisible;
      if (btn) btn.textContent = state.diffVisible ? 'Скрыть diff' : 'Показать diff';
    });

    el('ghDiscardChangesBtn')?.addEventListener('click', () => {
      state.pendingRemoteChanges.clear();
      state.activeFile = null;
      state.dirtyEditor = false;
      renderTree();
      renderEditor();
      renderChanges();
      root.HermesUI.notify?.log('Черновики изменений сброшены.');
    });

    el('ghCommitPushBtn')?.addEventListener('click', () => {
      commitAndPush({ createNewBranch: false }).catch(err => root.HermesUI.notify?.log(err.message, true));
    });

    el('ghBranchAndPushBtn')?.addEventListener('click', () => {
      commitAndPush({ createNewBranch: true }).catch(err => root.HermesUI.notify?.log(err.message, true));
    });

    el('ghOpenPrDialogBtn')?.addEventListener('click', openPrForm);
    el('ghCancelPrBtn')?.addEventListener('click', () => {
      if (el('ghPrForm')) el('ghPrForm').hidden = true;
    });
    el('ghSubmitPrBtn')?.addEventListener('click', () => {
      submitPullRequest().catch(err => root.HermesUI.notify?.log(err.message, true));
    });
  }

  const githubWorkspace = {
    init,
    openFromPanel,
    setRepoContext,
    setWorkspaceTab,
    loadTree,
    refreshBranches,
    createNewBranch,
    switchToBranch,
    openPrForm
  };

  root.HermesUI.githubWorkspace = githubWorkspace;
  if (typeof module !== 'undefined' && module.exports) module.exports = githubWorkspace;
})(typeof window !== 'undefined' ? window : globalThis);
