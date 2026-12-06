'use strict';
(function (root) {
  root.HermesUI = root.HermesUI || {};

  function el(id) {
    return document.getElementById(id);
  }

  async function refreshAuthStatus() {
    const result = await root.HermesUI.call('githubAuthStatus');
    const status = el('githubAccountStatus');
    const login = el('githubLoginBtn');
    const logout = el('githubLogoutBtn');
    const clearToken = el('githubClearTokenBtn');

    if (status) status.textContent = result.message || (result.authenticated ? 'GitHub подключён.' : 'GitHub не подключён.');
    if (login) login.hidden = Boolean(result.authenticated && result.method === 'gh');
    if (logout) logout.hidden = !result.authenticated;
    if (clearToken) clearToken.hidden = !result.hasPat;

    for (const id of ['githubListBtn', 'githubCloneBtn', 'githubOpenWorkspaceBtn']) {
      const button = el(id);
      if (button) button.disabled = !result.authenticated;
    }
    return result;
  }

  async function saveToken() {
    const input = el('githubTokenInput');
    const token = input?.value?.trim() || '';
    if (!token) throw new Error('Введите персональный токен доступа (PAT).');
    const result = await root.HermesUI.call('githubSaveToken', token);
    if (input) input.value = '';
    await refreshAuthStatus();
    if (root.HermesUI.notify) root.HermesUI.notify.log(result.message);
    await refreshGitHubRepos();
  }

  async function clearToken() {
    await root.HermesUI.call('githubClearToken');
    await refreshAuthStatus();
    if (root.HermesUI.notify) root.HermesUI.notify.log('Токен GitHub удалён.');
  }

  async function login() {
    const result = await root.HermesUI.call('githubLogin');
    if (el('githubAccountStatus')) el('githubAccountStatus').textContent = result.message;
    if (root.HermesUI.notify) root.HermesUI.notify.log(result.message);
  }

  async function logout() {
    const result = await root.HermesUI.call('githubLogout');
    await refreshAuthStatus();
    if (el('githubStatus')) el('githubStatus').textContent = result.message;
    if (root.HermesUI.notify) root.HermesUI.notify.log(result.message);
  }

  async function refreshGitHubRepos() {
    const auth = await refreshAuthStatus();
    if (!auth.authenticated) throw new Error('Сначала подключите GitHub (сохраните PAT или войдите через gh).');
    const result = await root.HermesUI.call('githubList');
    const picker = el('githubRepoPicker');
    if (picker) {
      picker.replaceChildren(new Option('Выберите репозиторий…', ''));
      for (const repo of result.repositories || []) {
        picker.appendChild(new Option(`${repo.nameWithOwner}${repo.isPrivate ? ' · private' : ''}`, repo.nameWithOwner));
      }
    }
    if (el('githubStatus')) el('githubStatus').textContent = `Репозиториев доступно: ${(result.repositories || []).length}`;
  }

  async function refreshGitHubStatus() {
    const projectPath = el('projectPath')?.value.trim() || '';
    const result = await root.HermesUI.call('githubStatus', projectPath);
    if (el('githubStatus')) {
      el('githubStatus').textContent = `${result.remote || 'origin не настроен'} · ${result.branch || ''} · ${result.changes && result.changes.length ? `изменений: ${result.changes.length}` : 'изменений нет'}`;
    }
  }

  async function clone() {
    let repo = el('githubRepoPicker')?.value;
    if (!repo && root.HermesUI.dialogs) {
      repo = await root.HermesUI.dialogs.askText({ title: 'Репозиторий GitHub', placeholder: 'владелец/название' });
    }
    if (!repo?.trim()) return;
    const chooseResult = await root.HermesUI.call('chooseFolder');
    const parent = chooseResult.path;
    if (!parent) return;

    const branch = el('githubBranchPicker')?.value || '';
    const result = await root.HermesUI.call('githubClone', repo.trim(), parent, branch);
    if (el('projectPath')) el('projectPath').value = result.path;
    const state = root.HermesUI.state || {};
    if (state.cfg) state.cfg.projectFolder = result.path;
    if (root.HermesUI.configForm) await root.HermesUI.configForm.save();

    const sessionActive = ['starting', 'running', 'stopping'].includes(state.processState);
    const nextStep = sessionActive
      ? 'Текущая сессия не переключена. Остановите её и нажмите «Запустить», чтобы Hermes открыл проект.'
      : 'Папка проекта обновлена. Нажмите «Запустить», чтобы Hermes открыл этот проект.';
    if (el('githubStatus')) el('githubStatus').textContent = `Репозиторий загружен: ${result.path}. ${nextStep}`;
    if (root.HermesUI.notify) root.HermesUI.notify.log(`GitHub: репозиторий загружен в ${result.path}. ${nextStep}`);
    if (root.HermesUI.githubWorkspace) {
      await root.HermesUI.githubWorkspace.openFromPanel({ mode: 'local', repo: repo.trim(), branch, folder: result.path });
    }
  }

  async function pull() {
    const projectPath = el('projectPath')?.value.trim() || '';
    const result = await root.HermesUI.call('githubPull', projectPath);
    if (el('githubStatus')) el('githubStatus').textContent = result.output;
    if (root.HermesUI.notify) root.HermesUI.notify.log(`GitHub pull: ${result.output}`);
    await refreshGitHubStatus();
  }

  async function push() {
    let message = 'Изменения из Hermes Launcher';
    if (root.HermesUI.dialogs) {
      message = await root.HermesUI.dialogs.askText({ title: 'Сообщение коммита', value: 'Изменения из Hermes Launcher' });
    }
    if (message === null) return;

    const projectPath = el('projectPath')?.value.trim() || '';
    const branch = el('githubBranchPicker')?.value || '';
    const result = await root.HermesUI.call('githubPush', projectPath, message, branch ? { branch } : {});
    if (el('githubStatus')) el('githubStatus').textContent = 'Изменения отправлены на GitHub.';
    if (root.HermesUI.notify) root.HermesUI.notify.log(`GitHub push: ${result.output}`);
    await refreshGitHubStatus();
  }

  function init() {
    if (root.HermesUI.githubWorkspace) {
      root.HermesUI.githubWorkspace.init();
    }

    el('githubSaveTokenBtn')?.addEventListener('click', () => {
      saveToken().catch(e => {
        if (root.HermesUI.notify) root.HermesUI.notify.log(e.message, true);
        if (el('githubAccountStatus')) el('githubAccountStatus').textContent = e.message;
      });
    });

    el('githubClearTokenBtn')?.addEventListener('click', () => {
      clearToken().catch(e => root.HermesUI.notify?.log(e.message, true));
    });

    el('githubLoginBtn')?.addEventListener('click', () => {
      login().catch(e => {
        if (root.HermesUI.notify) root.HermesUI.notify.log(e.message, true);
        if (el('githubAccountStatus')) el('githubAccountStatus').textContent = e.message;
      });
    });
    el('githubAuthCheckBtn')?.addEventListener('click', () => {
      refreshAuthStatus().catch(e => {
        if (root.HermesUI.notify) root.HermesUI.notify.log(e.message, true);
      });
    });
    el('githubLogoutBtn')?.addEventListener('click', () => {
      logout().catch(e => {
        if (root.HermesUI.notify) root.HermesUI.notify.log(e.message, true);
      });
    });
    refreshAuthStatus().catch(e => {
      if (el('githubAccountStatus')) el('githubAccountStatus').textContent = e.message;
    });

    el('githubListBtn')?.addEventListener('click', () => {
      refreshGitHubRepos().catch(e => {
        if (root.HermesUI.notify) root.HermesUI.notify.log(e.message, true);
      });
    });

    el('githubRepoPicker')?.addEventListener('change', event => {
      const repo = event.target.value;
      if (repo && root.HermesUI.githubWorkspace) {
        root.HermesUI.githubWorkspace.setRepoContext(repo);
      }
    });

    el('githubBranchPicker')?.addEventListener('change', event => {
      const branch = event.target.value;
      if (branch && root.HermesUI.githubWorkspace) {
        root.HermesUI.githubWorkspace.switchToBranch(branch).catch(e => root.HermesUI.notify?.log(e.message, true));
      }
    });

    el('githubNewBranchBtn')?.addEventListener('click', () => {
      if (root.HermesUI.githubWorkspace) {
        root.HermesUI.githubWorkspace.createNewBranch().catch(e => root.HermesUI.notify?.log(e.message, true));
      }
    });

    el('githubOpenWorkspaceBtn')?.addEventListener('click', () => {
      const repo = el('githubRepoPicker')?.value || '';
      const branch = el('githubBranchPicker')?.value || '';
      const folder = el('projectPath')?.value?.trim() || '';
      const mode = repo ? 'remote' : 'local';
      if (root.HermesUI.githubWorkspace) {
        root.HermesUI.githubWorkspace.openFromPanel({ mode, repo, branch, folder })
          .catch(e => root.HermesUI.notify?.log(e.message, true));
      }
    });

    el('githubCreatePrBtn')?.addEventListener('click', () => {
      const repo = el('githubRepoPicker')?.value || '';
      const branch = el('githubBranchPicker')?.value || '';
      const folder = el('projectPath')?.value?.trim() || '';
      if (root.HermesUI.githubWorkspace) {
        root.HermesUI.githubWorkspace.openFromPanel({ mode: repo ? 'remote' : 'local', repo, branch, folder })
          .then(() => root.HermesUI.githubWorkspace.openPrForm())
          .catch(e => root.HermesUI.notify?.log(e.message, true));
      }
    });

    el('githubCloneBtn')?.addEventListener('click', () => {
      clone().catch(e => {
        if (root.HermesUI.notify) root.HermesUI.notify.log(e.message, true);
      });
    });

    el('githubPullBtn')?.addEventListener('click', () => {
      pull().catch(e => {
        if (root.HermesUI.notify) root.HermesUI.notify.log(e.message, true);
      });
    });

    el('githubPushBtn')?.addEventListener('click', () => {
      push().catch(e => {
        if (root.HermesUI.notify) root.HermesUI.notify.log(e.message, true);
      });
    });
  }

  const githubPanelModule = {
    refreshGitHubRepos,
    refreshGitHubStatus,
    refreshAuthStatus,
    saveToken,
    clearToken,
    login,
    logout,
    clone,
    pull,
    push,
    init
  };

  root.HermesUI.githubPanel = githubPanelModule;
  if (typeof module !== 'undefined' && module.exports) module.exports = githubPanelModule;
})(typeof window !== 'undefined' ? window : globalThis);
