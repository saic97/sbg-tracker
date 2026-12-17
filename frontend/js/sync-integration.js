/* =============================================================================
 * sync-integration.js -- bolts the backend (local-first incremental sync) onto
 * the app WITHOUT touching app.js.
 *
 * The app's own code (app.js, generated from the single-file source) only
 * knows localStorage. This file layers the multi-user backend on top by:
 *   - wrapping the global saveState() so every save schedules a debounced,
 *     per-subdomain incremental PUT;
 *   - pulling the canonical state from the server on boot (304-aware);
 *   - resolving any deep-linked route once server data lands (router hook).
 *
 * It reads/writes the global `state` (window.state) and calls window.api
 * (api.js) + window.router (router.js). Load order: AFTER app.js, api.js,
 * realtime.js, router.js. Everything lives in one IIFE so it never collides
 * with app.js's top-level declarations.
 *
 * This is the piece the build-from-monolith pipeline relies on: regenerate
 * app.js from the single-file source as-is, and this file re-applies the whole
 * sync architecture externally.
 * =============================================================================
 */
(function () {
  const STORAGE_KEY = 'sbg_precon_tracker_v3';

  // Shared-config sync groups. Each is its own backend subdomain
  // (`settings:<group>`); keys NOT listed here (sidebarCollapsed, homeView,
  // currentUser, and all the active*/view-mode/calendar-cursor UI state) never
  // sync -- they're device-local and live only in localStorage.
  const SETTINGS_GROUPS = {
    branding: ['companyLogo'],
    calendar: ['holidays', 'skipWeekends', 'skipHolidays'],
    lists: ['stages', 'ballInCourtOptions', 'csiDivisions', 'sourceOptions', 'milestoneTypes'],
    // Who the team lead is (drives realtime.js edit-popup routing: only the lead
    // sees everyone's edits; everyone else sees only the lead's). Shared, synced.
    team: ['teamLead'],
    // The shared activity feed (bell dropdown). Each entry is authored on the
    // ACTOR's tab by _emitNotification; syncing the array (capped at 200 by the
    // app) is what lets OTHER computers see it -- and toast it (see
    // installNotificationRelay). notificationsLastSeenAt deliberately NOT here:
    // it's each user's own unread pointer.
    notifications: ['notifications'],
    // v140 deletion tombstones ({tasks:[],projects:[]}, boot-pruned by the
    // app). Created only on the DELETER's tab; syncing them means every
    // computer's merge-import honors deletions instead of resurrecting
    // deleted work from an old backup.
    tombstones: ['tombstones'],
  };

  // If more than this many tasks changed in one project in one pass, it's
  // cheaper to replace the whole project than to fire that many per-task PUTs.
  const TASK_LEVEL_THRESHOLD = 8;

  // ---- debounce ------------------------------------------------------------
  let _apiSyncTimer = null;
  function scheduleApiSync() {
    if (!window.api || !window.api.enabled) return;
    if (_apiSyncTimer) clearTimeout(_apiSyncTimer);
    _apiSyncTimer = setTimeout(() => {
      _apiSyncTimer = null;
      performIncrementalSync();
    }, 150);
  }

  // True once window.state came from (or was confirmed current by) the
  // server during this page load. Until then the tab shows the local copy.
  let _serverConfirmed = false;
  // Version of the IndexedDB copy hydrated into window.state, if any.
  let _hydratedVersion = null;

  // opts.ifNoneMatch: version of the copy on screen; a 304 confirms it.
  async function syncStateFromServer(opts = {}) {
    if (!window.api || !window.api.enabled) return false;
    try {
      const res = await window.api.getState({ ifNoneMatch: opts.ifNoneMatch });
      if (res && res.state && Object.keys(res.state).length > 0) {
        const local = { ...window.state };
        window.state = { ...local, ...res.state };
        window.state.bulkSelectionMode = false;
        window.state.bulkSelectedTaskIds = [];
        window.lastSyncedState = JSON.parse(JSON.stringify(window.state));
        if (typeof window.api.markBaselineExact === 'function') window.api.markBaselineExact(res.version);
        _serverConfirmed = true;
        _hydratedVersion = null;
        window.api.cacheState(window.state);
        return true;
      }
      if (res === null && typeof opts.ifNoneMatch === 'number') {
        _serverConfirmed = true;   // 304: the copy on screen is current
      }
    } catch (err) {
      console.warn('Could not load state from backend (using local cache):', err.message);
    }
    return false;
  }

  // ---- local copy: IndexedDB hydration + slim localStorage -----------------
  // Keys that belong to THIS device/person and must never be taken from the
  // cached workspace (same list api.js / realtime.js preserve on merges, plus
  // each person's own unread pointer for the bell).
  const DEVICE_UI_KEYS = ['activeProjectId', 'activeStageId', 'activeAssignee', 'grouping', 'viewMode',
    'sidebarCollapsed', 'homeView', 'currentUser', 'notificationsLastSeenAt'];

  // Put the IndexedDB copy on screen right away (about 0.3 s) instead of an
  // empty tracker while the server download runs. Returns its version or null.
  async function hydrateFromLocalCache() {
    if (!window.api || typeof window.api.readLocalCache !== 'function') return null;
    let rec = null;
    try { rec = await window.api.readLocalCache(); } catch (e) { rec = null; }
    if (!rec || _serverConfirmed) return null;   // never step back from server data
    let a, b;
    try { a = JSON.parse(rec.raw); b = JSON.parse(rec.raw); } catch (e) { return null; }
    if (!a || !Array.isArray(a.projects) || a.projects.length === 0) return null;
    const cur = window.state || {};
    const keep = {};
    DEVICE_UI_KEYS.forEach(k => { if (k in cur) keep[k] = cur[k]; });
    window.state = Object.assign({}, cur, a, keep, { bulkSelectionMode: false, bulkSelectedTaskIds: [] });
    // The sync baseline gets its own copy (b): it must never share objects
    // with window.state, or in-place edits would look already-synced.
    Object.keys(window.state).forEach(k => {
      if (!(k in b) || DEVICE_UI_KEYS.indexOf(k) !== -1) {
        try { b[k] = JSON.parse(JSON.stringify(window.state[k] === undefined ? null : window.state[k])); } catch (e) {}
      }
    });
    b.bulkSelectionMode = false;
    b.bulkSelectedTaskIds = [];
    window.lastSyncedState = b;
    if (typeof window.api.adoptLocalCache === 'function') window.api.adoptLocalCache(rec.version, rec.exact);
    else window.api.setStateVersion(rec.version);
    _hydratedVersion = rec.version;
    try { document.body.setAttribute('data-hours-enabled', window.state.hoursEnabled ? 'true' : 'false'); } catch (e) {}
    try { resyncRuntimeStages(); } catch (e) {}
    try { if (typeof renderCompanyLogo === 'function') renderCompanyLogo(); } catch (e) {}
    try { if (typeof render === 'function') render(); } catch (e) { console.warn('[sync] render after cache load failed:', e && e.message); }
    return rec.version;
  }

  // The full workspace no longer fits in localStorage (~5 MB per site);
  // IndexedDB holds it (api.js). The app's own saveState() still stringifies
  // all 12+ MB on every edit (~90 ms) only for the write to fail -- and it
  // leaves behind whatever small copy last fit: an EMPTY workspace saved
  // during boot, which is what every load showed first. Once the workspace
  // is known to be too big, keep only the small device-level part in
  // localStorage (lists, stages, "act as", sidebar... about 0.7 MB).
  const LS_FULL_LIMIT = 4 * 1024 * 1024;
  function workspaceTooBigForLocalStorage() {
    return !!(window.api && window.api.localCacheBytes > LS_FULL_LIMIT);
  }
  function saveSlimLocalCopy() {
    try {
      const slim = Object.assign({}, window.state);
      delete slim.projects;
      slim.bulkSelectionMode = false;
      slim.bulkSelectedTaskIds = [];
      localStorage.setItem(STORAGE_KEY, JSON.stringify(slim));
    } catch (e) { /* best effort */ }
  }

  // ---- "Loading workspace" screen ------------------------------------------
  // mode 'blank': nothing to show yet. 'refresh': the local copy is on screen
  // (see-through) but edits wait until the server copy is confirmed, so
  // nothing typed now can be overwritten by the download. null: done.
  let _loadingSlowTimer = null;
  function workspaceLoading(mode) {
    let el = document.getElementById('sbg-workspace-loading');
    if (!mode) {
      if (_loadingSlowTimer) { clearTimeout(_loadingSlowTimer); _loadingSlowTimer = null; }
      if (el) {
        el.classList.add('sbg-wl-done');
        setTimeout(() => { if (el.classList.contains('sbg-wl-done')) el.remove(); }, 250);
      }
      return;
    }
    if (!document.getElementById('sbg-workspace-loading-css')) {
      const css = document.createElement('style');
      css.id = 'sbg-workspace-loading-css';
      css.textContent =
        '#sbg-workspace-loading{position:fixed;inset:0;z-index:99990;display:flex;align-items:center;justify-content:center;background:#f4f5f7;transition:opacity .2s ease}' +
        '#sbg-workspace-loading.sbg-wl-refresh{background:rgba(244,245,247,.5)}' +
        '#sbg-workspace-loading.sbg-wl-done{opacity:0;pointer-events:none}' +
        '#sbg-workspace-loading .sbg-wl-card{display:flex;align-items:center;gap:12px;padding:14px 20px;border-radius:10px;background:#fff;box-shadow:0 6px 24px rgba(10,37,64,.14);color:#0a2540;font:600 14px/1.3 Inter,system-ui,sans-serif;max-width:86vw}' +
        '#sbg-workspace-loading .sbg-wl-sub{display:block;font-weight:400;font-size:12px;color:#6b7687;margin-top:2px}' +
        '#sbg-workspace-loading .sbg-wl-spin{flex:none;width:18px;height:18px;border-radius:50%;border:2px solid #dbdfe5;border-top-color:#c8322b;animation:sbg-wl-spin .8s linear infinite}' +
        '@keyframes sbg-wl-spin{to{transform:rotate(360deg)}}';
      document.head.appendChild(css);
    }
    if (!el) {
      el = document.createElement('div');
      el.id = 'sbg-workspace-loading';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      el.innerHTML = '<div class="sbg-wl-card"><span class="sbg-wl-spin"></span><span><span class="sbg-wl-text"></span><span class="sbg-wl-sub"></span></span></div>';
      (document.body || document.documentElement).appendChild(el);
    }
    el.className = mode === 'refresh' ? 'sbg-wl-refresh' : '';
    el.querySelector('.sbg-wl-text').textContent = mode === 'refresh' ? 'Getting the latest changes\u2026' : 'Loading workspace\u2026';
    el.querySelector('.sbg-wl-sub').textContent = '';
    if (!_loadingSlowTimer) {
      _loadingSlowTimer = setTimeout(() => {
        _loadingSlowTimer = null;
        const sub = document.querySelector('#sbg-workspace-loading .sbg-wl-sub');
        if (sub) sub.textContent = 'Still loading. This can take a moment on a slow connection.';
      }, 10000);
    }
  }

  // Boot / first sign-in: local copy on screen first, then the server copy.
  let _workspaceLoad = null;
  function loadWorkspace() {
    if (_workspaceLoad) return _workspaceLoad;
    _workspaceLoad = (async () => {
      workspaceLoading(_hydratedVersion !== null ? 'refresh' : 'blank');
      // Never trap anyone behind the screen if a request hangs.
      const safety = setTimeout(() => workspaceLoading(null), 60000);
      try {
        if (_hydratedVersion === null && !_serverConfirmed) {
          const v = await hydrateFromLocalCache();
          if (v !== null) workspaceLoading('refresh');
        }
        // Ask "anything newer than what's on screen?" (304 = no) only when
        // that copy is exactly the server's state at its version; otherwise
        // it may be missing changes, so download the whole workspace.
        const hasCopy = _hydratedVersion !== null && ((window.state && window.state.projects) || []).length > 0;
        const canRevalidate = hasCopy && window.api.baselineExact === true && typeof window.api.stateVersion === 'number';
        return await syncStateFromServer({ ifNoneMatch: canRevalidate ? window.api.stateVersion : undefined });
      } finally {
        clearTimeout(safety);
        workspaceLoading(null);
        _workspaceLoad = null;
      }
    })();
    return _workspaceLoad;
  }

  // Called by auth-ui.js after a successful sign-in.
  window.sbgAfterSignIn = function () {
    // Realtime authenticates only when it connects: give the socket the new
    // token for its next (re)connect.
    try {
      const sock = window.realtime && window.realtime.socket;
      if (sock && window.auth && window.auth.token) {
        sock.auth = Object.assign({}, sock.auth || {}, { token: window.auth.token });
        if (!sock.connected && typeof sock.connect === 'function') sock.connect();
      }
    } catch (e) { /* realtime is optional */ }
    if (_serverConfirmed) {
      // Expired session in a running tab: the workspace is here, and every
      // edit that failed with 401 is still dirty against lastSyncedState.
      // Re-reading the local copy would overwrite those edits; just save.
      scheduleApiSync();
      return true;
    }
    loadWorkspace().then(afterWorkspaceLoaded);
    return true;
  };
  // auth-ui.js words the expired-session notice with this.
  Object.defineProperty(window, 'sbgWorkspaceLoaded', { get: () => _serverConfirmed, configurable: true });

  // ---- incremental sync ----------------------------------------------------
  let _syncInFlight = false;
  let _syncQueued = false;

  async function performIncrementalSync() {
    if (!window.api || !window.api.enabled) return;
    if (!window.lastSyncedState) {
      window.lastSyncedState = JSON.parse(JSON.stringify(window.state));
      return;
    }
    if (_syncInFlight) { _syncQueued = true; return; }
    _syncInFlight = true;
    try {
      await _performIncrementalSyncInner();
    } catch (err) {
      // A conflict refetch replaced the state/baseline. Stop using the stale
      // references from this pass, including subsequent tasks and deletions.
      console.warn('Sync pass stopped:', err.message);
    } finally {
      _syncInFlight = false;
      if (_syncQueued) { _syncQueued = false; scheduleApiSync(); }
    }
  }

  async function _performIncrementalSyncInner() {
    const state = window.state;
    const currentProjects = state.projects || [];
    const syncedProjects = window.lastSyncedState.projects || [];

    // Projects to delete
    for (const sp of syncedProjects) {
      if (!(window.state.projects || []).some(p => p.id === sp.id)) {
        try {
          await window.api.deleteProjectState(sp.id);
          window.lastSyncedState.projects =
            (window.lastSyncedState.projects || []).filter(p => p.id !== sp.id);
        } catch (err) { handleSyncError(err); }
      }
    }

    // Projects to add / update (task-level diff)
    for (const queuedProject of currentProjects) {
      const cp = (window.state.projects || []).find(p => p.id === queuedProject.id);
      if (!cp) continue;
      const sp = (window.lastSyncedState.projects || []).find(p => p.id === cp.id);
      if (sp && JSON.stringify(cp) === JSON.stringify(sp)) continue;
      if (!sp) {
        const sentCopy = JSON.parse(JSON.stringify(cp));
        try {
          await window.api.putProjectState(sentCopy);
          replaceInLastSynced(sentCopy);
        } catch (err) { handleSyncError(err); }
        continue;
      }
      await syncProjectIncrementally(cp, sp);
    }

    // Team members diff
    if (JSON.stringify(window.state.teamMembers) !== JSON.stringify(window.lastSyncedState.teamMembers)) {
      const sentCopy = JSON.parse(JSON.stringify(window.state.teamMembers));
      try {
        await window.api.putTeamMembersState(sentCopy);
        window.lastSyncedState.teamMembers = sentCopy;
      } catch (err) { handleSyncError(err); }
    }

    // Templates diff
    if (JSON.stringify(window.state.taskTemplates) !== JSON.stringify(window.lastSyncedState.taskTemplates)) {
      const sentCopy = JSON.parse(JSON.stringify(window.state.taskTemplates));
      try {
        await window.api.putTemplatesState(sentCopy);
        window.lastSyncedState.taskTemplates = sentCopy;
      } catch (err) { handleSyncError(err); }
    }

    // Shared config, per-group subdomains
    for (const group of Object.keys(SETTINGS_GROUPS)) {
      const keys = SETTINGS_GROUPS[group];
      const payload = {};
      const changed = [];
      for (const key of keys) {
        if (JSON.stringify(window.state[key]) !== JSON.stringify(window.lastSyncedState[key])) {
          payload[key] = JSON.parse(JSON.stringify(window.state[key] === undefined ? null : window.state[key]));
          changed.push(key);
        }
      }
      if (!changed.length) continue;
      try {
        await window.api.putSettingsState(payload, group);
        for (const key of changed) window.lastSyncedState[key] = payload[key];
      } catch (err) { handleSyncError(err); }
    }

    // Cache the current UI state, including remote updates received while
    // this pass was waiting for PUT responses, before persisting its version.
    if (window.api && typeof window.api.cacheState === 'function') {
      window.api.cacheState(window.state);
    } else {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
      catch (e) {
        try { localStorage.removeItem(STORAGE_KEY); localStorage.removeItem('sbg_state_version'); } catch (e2) {}
      }
    }
  }

  async function syncProjectIncrementally(cp, sp) {
    const cpTasks = cp.tasks || [];
    const spTasks = sp.tasks || [];
    const cpTaskMap = new Map(cpTasks.map(t => [t.id, t]));
    const spTaskMap = new Map(spTasks.map(t => [t.id, t]));

    const changedTasks = [];
    for (const t of cpTasks) {
      const old = spTaskMap.get(t.id);
      if (!old || JSON.stringify(t) !== JSON.stringify(old)) changedTasks.push(t);
    }
    const deletedTaskIds = [];
    for (const t of spTasks) {
      if (!cpTaskMap.has(t.id)) deletedTaskIds.push(t.id);
    }

    const cpMeta = { ...cp }; delete cpMeta.tasks; delete cpMeta.subBids;
    const spMeta = { ...sp }; delete spMeta.tasks; delete spMeta.subBids;
    const metaChanged = JSON.stringify(cpMeta) !== JSON.stringify(spMeta);

    if (changedTasks.length + deletedTaskIds.length > TASK_LEVEL_THRESHOLD) {
      const sentCopy = JSON.parse(JSON.stringify(cp));
      try {
        await window.api.putProjectState(sentCopy);
        replaceInLastSynced(sentCopy);
      } catch (err) { handleSyncError(err); }
      return;
    }

    // Remote deltas can arrive while a PUT is awaiting its response. Patch
    // only the acknowledged entity in the latest baseline, not a pre-await
    // project snapshot that would erase those sibling changes.
    function currentBaseline() {
      return (window.lastSyncedState.projects || []).find(p => p.id === cp.id);
    }

    for (const t of changedTasks) {
      const live = (window.state.projects || []).find(p => p.id === cp.id);
      const latest = live && (live.tasks || []).find(task => task.id === t.id);
      const base = currentBaseline();
      const synced = base && (base.tasks || []).find(task => task.id === t.id);
      if (!latest || JSON.stringify(latest) === JSON.stringify(synced)) continue;
      const sent = JSON.parse(JSON.stringify(latest));
      try {
        await window.api.putTaskState(cp.id, sent);
        const proj = currentBaseline();
        if (proj) {
          const tasks = (proj.tasks || []).filter(task => task.id !== sent.id);
          tasks.push(sent);
          proj.tasks = tasks;
        }
      } catch (err) { handleSyncError(err); }
    }
    for (const tid of deletedTaskIds) {
      const live = (window.state.projects || []).find(p => p.id === cp.id);
      if (!live || (live.tasks || []).some(task => task.id === tid)) continue;
      try {
        await window.api.deleteTaskState(cp.id, tid);
        const proj = currentBaseline();
        if (proj) proj.tasks = (proj.tasks || []).filter(task => task.id !== tid);
      } catch (err) { handleSyncError(err); }
    }
    if (metaChanged) {
      const live = (window.state.projects || []).find(p => p.id === cp.id);
      if (!live) return;
      const sentMeta = JSON.parse(JSON.stringify(live));
      delete sentMeta.tasks;
      delete sentMeta.subBids;
      try {
        await window.api.putProjectMeta(sentMeta);
        const proj = currentBaseline();
        if (proj) Object.assign(proj, sentMeta);
      } catch (err) { handleSyncError(err); }
    }

  }

  function replaceInLastSynced(proj) {
    const list = window.lastSyncedState.projects || (window.lastSyncedState.projects = []);
    const idx = list.findIndex(p => p.id === proj.id);
    if (idx === -1) list.push(proj); else list[idx] = proj;
  }

  function handleSyncError(err) {
    if (err.status === 409 || err.status === 400) {
      throw err;
    } else {
      console.warn('Sync failed:', err.message);
    }
  }

  // Expose for realtime.js / debugging (api.js + realtime.js reference these
  // indirectly via window.state; nothing else needs them, but it's handy).
  window.scheduleApiSync = scheduleApiSync;
  window.syncStateFromServer = syncStateFromServer;
  window.performIncrementalSync = performIncrementalSync;
  window.dedupRecurringDuplicates = function () { return dedupRecurringDuplicates(); };

  // ---- import override -----------------------------------------------------
  // The app's applyImport() (app.js) replaces/merges window.state, calls
  // saveState(), then reloads the page ~250ms later. With the backend enabled
  // that RACES the debounced per-subdomain sync: the reload fires before the
  // upload finishes, boot() refetches the server's OLD copy, and the import is
  // silently lost -- "I import, refresh, and it goes back to the old data."
  // A wholesale import is also the one case the per-task incremental diff
  // handles badly (replacing every project at once can 404 / trip the
  // destructive-delete guard mid-stream).
  //
  // Wrap applyImport: DELEGATE the state mutation to the app's own
  // implementation (whose merge logic keeps evolving -- v134 fixed the
  // taskTemplates key, v136 added classification/notification/pref merging;
  // reimplementing it here drifted), but swallow the timers it schedules
  // (the ~250ms location.reload() race + the saveState debounce), then push
  // the result ATOMICALLY via PUT /api/state (confirmDestructive), WAIT for
  // the server to confirm, reset the sync baseline, and only THEN reload.
  function installImportOverride() {
    if (!window.api || !window.api.enabled) return;
    const appApplyImport = window.applyImport;
    if (typeof appApplyImport !== 'function' || appApplyImport.__sbgImportWrapped) return;

    const wrapped = async function (mode) {
      // Fingerprint so a cancelled confirm / failed parse (which the app
      // handles internally) doesn't trigger a pointless server push.
      const fingerprint = function () {
        try { return (window.state.projects || []).length + ':' + JSON.stringify(window.state).length; }
        catch (e) { return String(Math.random()); }
      };
      const before = fingerprint();

      // Run the app's own import synchronously, capturing every timer it
      // schedules: its reload would race the async push, and the saveState
      // debounce would fight the atomic PUT below.
      const origSetTimeout = window.setTimeout;
      window.setTimeout = function () { return 0; };
      try {
        appApplyImport(mode);
      } finally {
        window.setTimeout = origSetTimeout;
      }

      if (fingerprint() === before) return;   // user cancelled / import no-op

      try {
        window.state.bulkSelectionMode = false;
        window.state.bulkSelectedTaskIds = [];
        if (window.api && typeof window.api.cacheState === 'function') {
          window.api.cacheState(window.state);
        } else {
          try { localStorage.setItem(STORAGE_KEY, JSON.stringify(window.state)); }
          catch (e) {
            try { localStorage.removeItem(STORAGE_KEY); localStorage.removeItem('sbg_state_version'); } catch (e2) {}
          }
        }

        // Push the whole state and WAIT. getState() first so expectedVersion
        // matches the server (the version guard is NOT bypassed by
        // confirmDestructive); retry in case the version moves between calls.
        const full = JSON.parse(JSON.stringify(window.state));
        let saved = false, lastErr = null;
        for (let attempt = 0; attempt < 4 && !saved; attempt++) {
          try {
            await window.api.getState({ force: true });
            await window.api.putState(full, { confirmDestructive: true });
            saved = true;
          } catch (err) {
            lastErr = err;
            await new Promise(r => setTimeout(r, 300));
          }
        }
        if (!saved) throw (lastErr || new Error('could not save to server'));

        // Reset the baseline so the incremental diff doesn't fight the push.
        window.lastSyncedState = JSON.parse(JSON.stringify(window.state));
        window.location.reload();
      } catch (e) {
        console.error('Import backend push failed:', e);
        alert('Import could NOT be saved to the server:\n' + (e && e.message ? e.message : e) +
              '\n\nThe server copy is unchanged. Fix the connection and try the import again.');
      }
    };
    wrapped.__sbgImportWrapped = true;
    window.applyImport = wrapped;
  }

  // ---- cross-computer notification toasts -----------------------------------
  // The app's _emitNotification runs on the ACTOR's tab only: it appends to
  // state.notifications and toasts locally. Syncing the array (settings group
  // 'notifications' above) delivers the entries to everyone else's state via
  // the realtime merge -- but nothing would POP for them. This relay watches
  // for entries this tab didn't author and runs them through the app's own
  // _spawnToast, so the app's rules (Just Mine / Team-wide scope, silence
  // toggle, Manager Mode) decide what actually pops.
  var _notifSeen = null;   // Set of notification ids this tab has processed
  function _seedNotifSeen() {
    _notifSeen = new Set();
    ((window.state && window.state.notifications) || []).forEach(function (n) {
      if (n && n.id) _notifSeen.add(n.id);
    });
  }
  function relayFreshNotifications() {
    if (!window.state || !Array.isArray(window.state.notifications)) return;
    if (_notifSeen === null) { _seedNotifSeen(); return; }   // first pass: history, don't toast
    var fresh = [];
    for (var i = 0; i < window.state.notifications.length; i++) {
      var n = window.state.notifications[i];
      if (!n || !n.id || _notifSeen.has(n.id)) continue;
      _notifSeen.add(n.id);
      fresh.push(n);
    }
    if (!fresh.length) return;
    // Keep the seen-set bounded (the feed itself is capped at 200 by the app).
    if (_notifSeen.size > 600) _seedNotifSeen();
    if (typeof window._spawnToast !== 'function') return;
    // Newest-first array; toast oldest-first so stacking reads naturally.
    for (var k = fresh.length - 1; k >= 0; k--) {
      try { window._spawnToast(fresh[k]); } catch (e) {}
    }
    if (typeof window._refreshNotificationBell === 'function') {
      try { window._refreshNotificationBell(); } catch (e) {}
    }
  }
  function installNotificationRelay() {
    // (a) register self-authored entries as seen BEFORE any render pass, so
    // this tab never re-toasts what the app already toasted locally.
    var origEmit = window._emitNotification;
    if (typeof origEmit === 'function' && !origEmit.__sbgNotifHooked) {
      var wrappedEmit = function () {
        var r = origEmit.apply(this, arguments);
        if (_notifSeen === null) _seedNotifSeen();
        else {
          var head = (window.state.notifications || [])[0];
          if (head && head.id) _notifSeen.add(head.id);
        }
        return r;
      };
      wrappedEmit.__sbgNotifHooked = true;
      window._emitNotification = wrappedEmit;
    }
    // (b) after every render (realtime merges always end in one), toast any
    // entry that arrived from another computer.
    var origRender = window.render;
    if (typeof origRender === 'function' && !origRender.__sbgNotifHooked) {
      var wrappedRender = function () {
        // Before painting: make sure the runtime stage list matches
        // state.stages. Covers realtime merges + imports that swap the stage
        // list mid-session, not just boot. Cheap -- returns immediately when
        // the two already agree.
        try { resyncRuntimeStages(); } catch (e) {}
        var r = origRender.apply(this, arguments);
        try { relayFreshNotifications(); } catch (e) {}
        try { throttledRecurringSweep(); } catch (e) {}
        return r;
      };
      wrappedRender.__sbgNotifHooked = true;
      window.render = wrappedRender;
    }
  }

  // ---- runtime stage-list resync ---------------------------------------------
  // app.js keeps a module-scoped runtime array (STAGES) that every stage-driven
  // view reads through getProjectStages(): the board columns, the pill-tab
  // strip, the table's stage cells, the task modal's stage dropdown. loadState()
  // syncs it from state.stages ONCE, in place. But this layer replaces
  // window.state wholesale when the server copy arrives, so state.stages
  // becomes the server's list (e.g. 20 customized stages) while the runtime
  // array still holds whatever loadState() saw -- on a cold boot with no cache,
  // that's the 9 DEFAULT_STAGES. Result: custom stages silently disappear from
  // the board and their tasks have no column. Cold boots are now COMMON because
  // the poisoned-cache guard heals by clearing the cache and full-fetching.
  //
  // getProjectStages({workstream:'bidding'}) returns that very array, which is
  // how we get a reference to mutate in place (keeping every existing closure
  // over it valid) without app.js exposing it.
  function resyncRuntimeStages() {
    const st = window.state;
    if (!st || !Array.isArray(st.stages) || st.stages.length === 0) return false;
    if (typeof window.getProjectStages !== 'function') return false;
    let ref;
    try { ref = window.getProjectStages({ workstream: 'bidding' }); } catch (e) { return false; }
    if (!Array.isArray(ref) || ref === st.stages) return false;
    const same = ref.length === st.stages.length &&
                 ref.every((s, i) => s && st.stages[i] && s.id === st.stages[i].id && s.name === st.stages[i].name);
    if (same) return false;
    const was = ref.length;
    ref.length = 0;
    st.stages.forEach(s => ref.push(s));
    console.log('[sync] resynced runtime stage list: ' + was + ' -> ' + ref.length + ' stages');
    return true;
  }

  // ---- recurring-duplicate guard ---------------------------------------------
  // V139's spawn-recurrence-on-edit creates a brand-NEW series each time a
  // recurring task's recurrence is re-saved, instead of replacing the old one.
  // Every series then generates its own instances, so the same task piles up
  // N times per occurrence day (observed live: 295 groups / 849 extra tasks).
  // Until the monolith fixes that, this boot-time pass deletes same-day copies:
  // recurring instances only (seriesId + dueDate set), same project + same
  // normalized title + same due date; keeps the most-progressed copy
  // (done > in-progress > rest), tie-broken toward the OLDEST series (uids
  // sort chronologically). Deletions go through the app's own tombstone
  // recorder so V140 merge-imports keep them dead everywhere.
  function dedupRecurringDuplicates() {
    const st = window.state;
    if (!st || !Array.isArray(st.projects)) return 0;
    const rank = function (s) { return s === 'done' ? 3 : s === 'in-progress' ? 2 : 1; };

    // Occurrence dates the user deliberately deleted: tombstones that carry a
    // dueDate (stamped by installTombstoneDateStamp below). The app's rolling
    // 60-day generator (refreshAllSeriesInstances / ensureSeriesInstances-
    // Generated, runs on EVERY page load) regenerates deleted future
    // occurrences with FRESH ids -- id-based tombstones never match, so
    // deleted recurring tasks resurrected on refresh. Blocking by
    // seriesId+dueDate kills the respawn no matter what id it got. Completed
    // tasks are always spared.
    const blocked = new Set();
    const tombs = (st.tombstones && st.tombstones.tasks) || [];
    for (const ts of tombs) {
      if (ts && ts.seriesId && ts.dueDate) blocked.add(ts.seriesId + '|' + ts.dueDate);
    }

    let removed = 0;
    for (const p of st.projects) {
      if (!Array.isArray(p.tasks) || !p.tasks.length) continue;
      const doomed = new Set();

      // Pass 1: respawn blocker (tombstoned series+date, non-done only)
      if (blocked.size) {
        for (const t of p.tasks) {
          if (!t || !t.seriesId || !t.dueDate || t.status === 'done') continue;
          if (blocked.has(t.seriesId + '|' + t.dueDate)) doomed.add(t.id);
        }
      }

      // Pass 2: same-day duplicate collapse (recurring instances only)
      if (p.tasks.length > 1) {
        const groups = {};
        for (const t of p.tasks) {
          if (!t || !t.seriesId || !t.dueDate || doomed.has(t.id)) continue;
          const key = (t.title || '').trim().toLowerCase() + '|' + t.dueDate;
          (groups[key] = groups[key] || []).push(t);
        }
        for (const key in groups) {
          const g = groups[key];
          if (g.length < 2) continue;
          g.sort(function (a, b) {
            return (rank(b.status) - rank(a.status)) ||
                   String(a.seriesId).localeCompare(String(b.seriesId)) ||
                   String(a.id).localeCompare(String(b.id));
          });
          for (let i = 1; i < g.length; i++) doomed.add(g[i].id);
        }
      }

      if (!doomed.size) continue;
      const goners = p.tasks.filter(function (t) { return doomed.has(t.id); });
      p.tasks = p.tasks.filter(function (t) { return !doomed.has(t.id); });
      if (typeof window._recordTaskTombstonesBulk === 'function') {
        try { window._recordTaskTombstonesBulk(p, goners); } catch (e) {}
      }
      removed += goners.length;
    }
    return removed;
  }

  // Stamp dueDate onto every task tombstone the app records, so the respawn
  // blocker above can match regenerated copies (which carry new ids). The
  // app's own tombstone shape is otherwise untouched.
  function installTombstoneDateStamp() {
    const orig = window._recordTaskTombstone;
    if (typeof orig !== 'function' || orig.__sbgDateStamped) return;
    const wrapped = function (project, task) {
      const r = orig.apply(this, arguments);
      try {
        if (task && task.id && task.dueDate && window.state && window.state.tombstones) {
          const list = window.state.tombstones.tasks || [];
          for (let i = list.length - 1; i >= 0; i--) {
            if (list[i] && list[i].id === task.id) { list[i].dueDate = task.dueDate; break; }
          }
        }
      } catch (e) {}
      return r;
    };
    wrapped.__sbgDateStamped = true;
    window._recordTaskTombstone = wrapped;
  }

  // When the user deletes "this and future" or the "entire series", the
  // SERIES must stop generating -- otherwise the rolling 60-day generator
  // invents occurrence dates beyond the ones that existed (and were
  // tombstoned) at delete time. Cap every surviving member's
  // recurrence.endDate so computeNextRecurrenceDate returns null past the
  // cut; the app already honors endDate ("recurrence series has ended").
  // 'this-only' deletes leave the series alive (date-block handles those).
  function installSeriesDeleteStop() {
    const orig = window._applySeriesDelete;
    if (typeof orig !== 'function' || orig.__sbgSeriesStop) return;
    const dayBefore = function (iso) {
      try {
        const d = new Date(iso + 'T12:00:00');
        d.setDate(d.getDate() - 1);
        return d.toISOString().slice(0, 10);
      } catch (e) { return iso; }
    };
    const wrapped = function (project, existing, scope) {
      const n = orig.apply(this, arguments);
      try {
        if (n > 0 && project && existing && (scope === 'this-and-future' || scope === 'entire-series')) {
          const sid = existing.seriesId || existing.id;
          const cap = (scope === 'entire-series' || !existing.dueDate)
            ? dayBefore(new Date().toISOString().slice(0, 10))
            : dayBefore(existing.dueDate);
          for (const t of (project.tasks || [])) {
            if (!t || t.seriesId !== sid || !t.recurrence) continue;
            if (!t.recurrence.endDate || t.recurrence.endDate > cap) t.recurrence.endDate = cap;
          }
        }
      } catch (e) {}
      return n;
    };
    wrapped.__sbgSeriesStop = true;
    window._applySeriesDelete = wrapped;
  }

  // Mid-session sweep: the generator also tops up when a series member is
  // EDITED, which can resurrect deleted occurrences long after boot. Run the
  // guard (throttled) after renders; it converges to zero removals.
  let _lastSweep = 0;
  function throttledRecurringSweep() {
    const now = Date.now();
    if (now - _lastSweep < 5000) return;
    _lastSweep = now;
    try {
      const n = dedupRecurringDuplicates();
      if (n > 0) {
        console.log('[sync] recurring guard removed ' + n + ' resurrected/duplicate task(s)');
        if (typeof window.saveState === 'function') window.saveState();
        // Deferred so we never recurse into the render wrapper we're called
        // from; the 5s throttle makes the follow-up pass a no-op.
        setTimeout(function () {
          try { if (typeof window.render === 'function') window.render(); } catch (e) {}
        }, 50);
      }
    } catch (e) {}
  }

  // ---- hook saveState ------------------------------------------------------
  // The app's saveState() only writes localStorage. Wrap it so every save also
  // schedules a backend sync. Because saveState is a function-declaration
  // global, reassigning window.saveState also redirects the app's own bare
  // saveState() calls through this wrapper.
  function installSaveHook() {
    const orig = window.saveState;
    if (typeof orig !== 'function' || orig.__sbgSyncHooked) return;
    const wrapped = function () {
      let r;
      if (workspaceTooBigForLocalStorage()) saveSlimLocalCopy();
      else r = orig.apply(this, arguments);
      scheduleApiSync();
      return r;
    };
    wrapped.__sbgSyncHooked = true;
    window.saveState = wrapped;
  }

  // ---- boot ----------------------------------------------------------------
  // app.js (deferred, earlier in the document) has already run loadState() +
  // render() by the time this deferred script executes, so window.state is
  // populated. Mirror the original split app's boot tail here.
  function boot() {
    installSaveHook();
    installImportOverride();
    installNotificationRelay();
    installTombstoneDateStamp();
    installSeriesDeleteStop();
    if (typeof window.state === 'undefined') return;
    if (!window.api || !window.api.enabled) {
      if (window.router && typeof window.router.afterStateLoad === 'function') window.router.afterStateLoad();
      return;
    }
    if (!window.lastSyncedState) {
      window.lastSyncedState = JSON.parse(JSON.stringify(window.state));
    }
    // Not signed in: the sign-in form is up, and window.sbgAfterSignIn loads
    // the workspace afterwards (requests now would only 401).
    if (!(window.auth && window.auth.token)) return;
    loadWorkspace().then(afterWorkspaceLoaded);
  }

  function afterWorkspaceLoaded(updated) {
    if (updated) {
      try { document.body.setAttribute('data-hours-enabled', window.state.hoursEnabled ? 'true' : 'false'); } catch (e) {}
      window.state.sidebarCollapsed = true;
      // MUST run before the first render: the server's stage list just
      // replaced state.stages, and every stage-driven view reads the runtime
      // array instead (see resyncRuntimeStages).
      try { resyncRuntimeStages(); } catch (e) {}
      if (typeof renderCompanyLogo === 'function') renderCompanyLogo();
      if (typeof render === 'function') render();
    }
    if (window.router && typeof window.router.afterStateLoad === 'function') window.router.afterStateLoad();
    // The guards below edit data: only run them on a server-confirmed copy,
    // never on a local copy shown while offline.
    if (!_serverConfirmed) return;
    // Recurring-duplicate guard: runs once the server copy IS the sync
    // baseline, so the removals diff-sync as ordinary deletions.
    try {
      const n = dedupRecurringDuplicates();
      // Empty-leads normalizer: newer saves/clones write `leads: []`, which
      // several aggregators treat as authoritative ("this task has no
      // people") instead of falling back to task.assignee -- the task then
      // vanishes from workload cards, insights, etc. An empty array is
      // semantically identical to an absent field everywhere the fallback
      // exists, so drop the key and every consumer heals at once.
      let normalized = 0;
      for (const p of (window.state.projects || [])) {
        for (const t of (p.tasks || [])) {
          if (t && Array.isArray(t.leads) && t.leads.length === 0) { delete t.leads; normalized++; }
        }
      }
      if (n > 0 || normalized > 0) {
        if (n > 0) console.log('[sync] recurring-duplicate guard removed ' + n + ' same-day duplicate task(s)');
        if (normalized > 0) console.log('[sync] normalized ' + normalized + ' empty leads[] arrays (workload attribution fix)');
        if (typeof window.saveState === 'function') window.saveState();
        if (typeof render === 'function') render();
      }
    } catch (e) { console.warn('[sync] boot guard failed:', e && e.message); }
  }

  boot();
})();
