/* =============================================================================
 * api.js -- REST client for the SBG Tracker backend, with bearer-token auth.
 *
 * Strategy: local-first with backend sync, gated by an optimistic-concurrency
 * version token.
 *   - localStorage stays the source of truth for instant first paint.
 *   - On boot we ALSO fire async GET /api/state; if newer, replace local +
 *     render. The GET response includes the current `version` -- we cache it
 *     on `api.stateVersion` and send it as `expectedVersion` on every PUT.
 *   - Every saveState() writes localStorage immediately AND debounces a
 *     PUT /api/state. On a successful PUT we update `api.stateVersion` to
 *     the value the server returns.
 *
 * Conflict handling (the whole point of versioning):
 *   - 409 VERSION_CONFLICT: another tab/user wrote since we loaded. We splice
 *     the server's current state into window.state, update version, render,
 *     and surface a banner so the user knows their last edit didn't land.
 *   - 409 DESTRUCTIVE_DELETE: the save would drop one or more existing
 *     projects. We prompt with the project NAMES so the user can recognize
 *     "oh that's the new project I added in another tab" and choose to
 *     reload (default) instead of force-deleting.
 *   - 400 EXPECTED_VERSION_REQUIRED: client sent no version. Treated like
 *     VERSION_CONFLICT -- typically means a stale cached bundle.
 *
 * Auth integration: every fetch attaches Authorization: Bearer <token> if
 * window.auth.token is set (managed by auth-ui.js). On 401, we clear the
 * session and reload, which re-shows the login overlay.
 *
 * Meta tags read at boot:
 *   <meta name="api-base">    -- backend URL (empty = same origin)
 *   <meta name="api-enabled"> -- "false" disables backend sync entirely
 * =============================================================================
 */
(function () {
  const meta = document.querySelector('meta[name="api-base"]');
  const BASE = (meta && meta.content) || '';
  const ENABLED_META = document.querySelector('meta[name="api-enabled"]');
  const ENABLED = !ENABLED_META || ENABLED_META.content !== 'false';

  const status = { online: false, lastSync: null, lastError: null };

  // Legacy localStorage version stamps (pre-IndexedDB). Removed on load so
  // nothing can ever pair them with the stale localStorage copy again.
  const VERSION_KEY = 'sbg_state_version';
  const CACHE_FORMAT_KEY = 'sbg_state_cache_format';
  try { localStorage.removeItem(VERSION_KEY); localStorage.removeItem(CACHE_FORMAT_KEY); } catch (e) {}

  // The server-assigned monotonic version of the state we last saw. Updated
  // by getState(), per-subdomain write success, the realtime state:updated
  // handler (realtime.js), and boot hydration from the IndexedDB cache.
  let _stateVersion = null;
  // True while window.lastSyncedState is EXACTLY the server's state at
  // _stateVersion. Only such a copy may later be confirmed by a 304. The
  // version is global, so a jump of more than one means a change this tab
  // never saw (e.g. realtime was disconnected for a while): the copy can
  // still be shown, but the next load must download the full workspace.
  let _baselineExact = false;

  // A version from a write response or a realtime event.
  function setVersion(v) {
    if (typeof v !== 'number') return;
    if (v !== _stateVersion && v !== _stateVersion + 1) _baselineExact = false;
    _stateVersion = v;
  }
  // A version whose full state the caller has in hand (GET 200 / cached copy).
  function setBaseline(v, exact) {
    if (typeof v !== 'number') return;
    _stateVersion = v;
    _baselineExact = !!exact;
  }

  // ---- IndexedDB workspace cache ------------------------------------------
  // The workspace (12+ MB) outgrew localStorage (~5 MB per site), so the
  // browser could no longer keep a local copy: every load downloaded the
  // whole workspace and showed an empty tracker until it arrived. IndexedDB
  // holds hundreds of MB.
  //
  // ONE record holds the server snapshot AND the version it belongs to, and
  // is written in a single put, so a failed or partial write can never pair
  // old data with a newer version (the localStorage "304 trap"). The
  // snapshot is the server baseline (window.lastSyncedState), never unsaved
  // local edits. It is stored as a JSON string: on this workspace
  // stringify + parse is about twice as fast as IndexedDB's structured clone
  // of the object graph.
  const IDB_NAME = 'sbg-tracker-cache';
  const IDB_STORE = 'kv';
  const IDB_KEY = 'workspace';
  const CACHE_FORMAT = 3;
  const CACHE_MIN_INTERVAL_MS = 10000;   // at most one ~90ms serialize per 10s
  let _dbPromise = null;
  let _lastStateBytes = 0;

  function openDb() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve) => {
      try {
        if (!window.indexedDB) return resolve(null);
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => { try { db.close(); } catch (e) {} _dbPromise = null; };
          resolve(db);
        };
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch (e) { resolve(null); }
    });
    return _dbPromise;
  }

  // Resolves { ok, result }; never rejects (a cache must not break the app).
  function idbRun(mode, op) {
    return openDb().then(db => new Promise((resolve) => {
      if (!db) return resolve({ ok: false });
      try {
        const tx = db.transaction(IDB_STORE, mode);
        const req = op(tx.objectStore(IDB_STORE));
        let result;
        if (req) req.onsuccess = () => { result = req.result; };
        tx.oncomplete = () => resolve({ ok: true, result });
        tx.onerror = () => resolve({ ok: false });
        tx.onabort = () => resolve({ ok: false });
      } catch (e) { resolve({ ok: false }); }
    }));
  }

  async function readLocalCache() {
    const r = await idbRun('readonly', s => s.get(IDB_KEY));
    const rec = r.ok ? r.result : null;
    if (!rec || rec.format !== CACHE_FORMAT || typeof rec.version !== 'number' || typeof rec.raw !== 'string') return null;
    _lastStateBytes = rec.raw.length;
    return { version: rec.version, exact: rec.exact === true, raw: rec.raw, savedAt: rec.savedAt || 0 };
  }

  function clearLocalCache() {
    return idbRun('readwrite', s => s.delete(IDB_KEY)).then(r => r.ok);
  }

  let _cacheTimer = null;
  let _cacheDirty = false;
  let _lastCacheWrite = 0;

  function writeCacheNow() {
    _cacheDirty = false;
    const snap = window.lastSyncedState || window.state;
    const count = snap && Array.isArray(snap.projects) ? snap.projects.length : 0;
    // Never record an empty workspace as current (the empty-workspace trap).
    // Skipping is safe: an older record is still paired with its own version,
    // so the next load simply downloads the newer server copy.
    if (!count || typeof _stateVersion !== 'number') return Promise.resolve(false);
    let raw;
    try { raw = JSON.stringify(snap); } catch (e) { return Promise.resolve(false); }
    _lastStateBytes = raw.length;
    _lastCacheWrite = Date.now();
    const rec = { format: CACHE_FORMAT, version: _stateVersion, exact: _baselineExact, savedAt: _lastCacheWrite, raw };
    return idbRun('readwrite', s => s.put(rec, IDB_KEY)).then(r => r.ok);
  }

  function flushCacheWhenIdle() {
    _cacheTimer = null;
    if (!_cacheDirty) return;
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => { if (_cacheDirty) writeCacheNow(); }, { timeout: 5000 });
    } else {
      writeCacheNow();
    }
  }

  // Callers (server loads, realtime merges, finished sync passes) mark the
  // cache dirty; the write is throttled and runs when the browser is idle.
  function cacheState() {
    _cacheDirty = true;
    if (_cacheTimer) return true;
    const wait = Math.max(1500, CACHE_MIN_INTERVAL_MS - (Date.now() - _lastCacheWrite));
    _cacheTimer = setTimeout(flushCacheWhenIdle, wait);
    return true;
  }

  // Leaving the tab (switching away, closing it): write right away so the
  // next load starts from the freshest copy.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden' || !_cacheDirty) return;
    if (_cacheTimer) { clearTimeout(_cacheTimer); _cacheTimer = null; }
    writeCacheNow();
  });
  // We only want to surface the conflict banner once per occurrence; the
  // saveState debounce can fire multiple PUTs in flight and we don't want to
  // alert N times for the same underlying staleness.
  let _conflictBannerShown = false;
  let _destructivePromptOpen = false;

  function getToken() {
    return (window.auth && window.auth.token) || null;
  }

  async function request(path, opts = {}) {
    if (!ENABLED) throw new Error('API disabled');
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    const token = getToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    const res = await fetch(BASE + path, { ...opts, headers });
    if (res.status === 304 && opts.allow304) return null;
    if (res.status === 401) {
      // Session expired or revoked. This used to call clearSession() and THEN
      // test `auth.user` to decide whether to reload -- but clearSession()
      // nulls auth.user, so the reload never ran: no sign-in screen, every
      // save failed silently while realtime kept showing teammates' edits,
      // and a user worked for days without saving. Now the sign-in form
      // opens over the app WITHOUT reloading, so this tab keeps the edits
      // and saves them after sign-in (see window.sbgAfterSignIn).
      const hadSession = !!token;
      if (window.auth && typeof window.auth.clearSession === 'function') {
        window.auth.clearSession();
      }
      // No token at all = first visit; auth-ui's checkSession shows the form.
      if (hadSession && window.auth && typeof window.auth.showLogin === 'function') {
        window.auth.showLogin({ reason: 'expired' });
      }
      const err = new Error('not authenticated');
      err.status = 401;
      throw err;
    }
    if (!res.ok) {
      // Parse the JSON body if any so callers can inspect `code` / `state`
      // without a second fetch. We still throw so the existing .catch() paths
      // continue to log; conflict handling reads err.status + err.body.
      const text = await res.text().catch(() => '');
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = text; }
      const err = new Error(`API ${opts.method || 'GET'} ${path} failed: ${res.status}`);
      err.status = res.status;
      err.body = body;
      throw err;
    }
    if (res.status === 204) return null;
    const ct = res.headers.get('content-type') || '';
    return ct.includes('application/json') ? res.json() : res.text();
  }

  // --- conflict UI helpers ---------------------------------------------------
  // We render a sticky red banner at the top of the viewport rather than using
  // window.alert: alert() blocks all JS (including renders), and we want to
  // re-render the page with the server's fresh state behind the banner.
  function injectConflictStyles() {
    if (document.getElementById('sbg-conflict-style')) return;
    const css = `
      #sbg-conflict-banner {
        position: fixed; top: 0; left: 0; right: 0; z-index: 100000;
        background: #c8322b; color: #fff;
        font-family: 'Inter', system-ui, sans-serif; font-size: 14px;
        padding: 10px 16px; box-shadow: 0 2px 6px rgba(0,0,0,0.2);
        display: flex; align-items: center; gap: 12px;
      }
      #sbg-conflict-banner .sbg-conflict-msg { flex: 1; line-height: 1.35; }
      #sbg-conflict-banner button {
        background: #fff; color: #c8322b; border: 0; border-radius: 4px;
        padding: 6px 12px; font-weight: 600; cursor: pointer; font-size: 13px;
      }
      #sbg-conflict-banner button:hover { background: #f3f3f3; }
    `;
    const s = document.createElement('style');
    s.id = 'sbg-conflict-style';
    s.textContent = css;
    document.head.appendChild(s);
  }

  function showConflictBanner(message) {
    injectConflictStyles();
    let el = document.getElementById('sbg-conflict-banner');
    if (!el) {
      el = document.createElement('div');
      el.id = 'sbg-conflict-banner';
      el.innerHTML = '<span class="sbg-conflict-msg"></span><button type="button">Dismiss</button>';
      document.body.appendChild(el);
      el.querySelector('button').addEventListener('click', () => {
        el.remove();
        _conflictBannerShown = false;
      });
    }
    el.querySelector('.sbg-conflict-msg').textContent = message;
    _conflictBannerShown = true;
  }

  // Splice the server's current state into the running app, preserving
  // transient UI flags the server doesn't own. Mirrors realtime.js's merge.
  function applyServerState(serverState) {
    if (!serverState || typeof window.state === 'undefined') return;
    const localUiFlags = {
      activeProjectId: window.state.activeProjectId,
      activeStageId: window.state.activeStageId,
      activeAssignee: window.state.activeAssignee,
      grouping: window.state.grouping,
      viewMode: window.state.viewMode,
      // Device-local: a peer's UI prefs must never overwrite ours.
      sidebarCollapsed: window.state.sidebarCollapsed,
      homeView: window.state.homeView,
      currentUser: window.state.currentUser,
      bulkSelectionMode: false,
      bulkSelectedTaskIds: [],
    };
    window.state = { ...window.state, ...serverState, ...localUiFlags };
    // Mark everything as synced: the server copy IS the baseline now. Without
    // this, the next incremental pass would diff against a stale baseline and
    // re-PUT (and potentially resurrect) data the server just told us about.
    try { window.lastSyncedState = JSON.parse(JSON.stringify(window.state)); } catch (e) {}
    // Quota-safe + empty-workspace-safe (see cacheState).
    cacheState(window.state);
    if (typeof window.render === 'function') window.render();
  }

  // Conflict responses are deliberately small (no state payload). Recover by
  // refetching GET /api/state -- compressed at the proxy, and the response
  // also refreshes our version/ETag baseline.
  let _refetchInFlight = null;
  function refetchServerState() {
    if (_refetchInFlight) return _refetchInFlight;
    _refetchInFlight = (async () => {
      try {
        const r = await api.getState({ force: true });
        if (r && r.state) {
          applyServerState(r.state);
          if (typeof r.version === 'number') setBaseline(r.version, true);
        }
        return true;
      } catch (e) {
        console.warn('[api] state refetch after conflict failed:', e.message);
        return false;
      } finally { _refetchInFlight = null; }
    })();
    return _refetchInFlight;
  }

  async function handleVersionConflict() {
    const refreshed = await refetchServerState();
    showConflictBanner(refreshed
      ? 'Your save conflicted with newer data and was NOT applied. We refreshed this tab; please re-apply your changes.'
      : 'Your save conflicted with newer data and was NOT applied. Refresh when the connection returns before trying again.');
  }

  // A conflict means this exact subdomain changed. Retrying the stale body
  // with a new version would bypass the server's lost-update protection.
  async function subdomainWrite(send) {
    try {
      const r = await send();
      if (r && typeof r.version === 'number') setVersion(r.version);
      return r;
    } catch (e) {
      const code = e && e.body && e.body.code;
      if ((e.status === 400 && code === 'EXPECTED_VERSION_REQUIRED') ||
          (e.status === 409 && code === 'VERSION_CONFLICT')) {
        await handleVersionConflict();
      }
      throw e;
    }
  }

  // Fields every per-subdomain write carries. `actingAs` is the device's
  // "act as" identity (state.currentUser, chosen in the header dropdown) so
  // other tabs' "Updated by ..." toast credits the PERSON who made the change,
  // not the shared login account. Read fresh on each (re)try.
  function syncFields() {
    return {
      clientId: (window.realtime && window.realtime.clientId) || null,
      expectedVersion: _stateVersion,
      actingAs: (window.state && window.state.currentUser) || null,
    };
  }
  function syncQuery() {
    const f = syncFields();
    return `expectedVersion=${f.expectedVersion}` +
           `&clientId=${encodeURIComponent(f.clientId || '')}` +
           `&actingAs=${encodeURIComponent(f.actingAs || '')}`;
  }

  // Returns 'force' if the user wants to delete anyway, 'reload' otherwise.
  // Default (Cancel / dismiss) is 'reload' so a panicked enter-press is safe.
  function handleDestructiveDelete(body) {
    if (_destructivePromptOpen) return 'reload';
    _destructivePromptOpen = true;
    try {
      const names = (body.droppedProjects || []).map(p => '  • ' + (p.name || p.id)).join('\n');
      const msg =
        'This save would DELETE the following project(s) from the server:\n\n' +
        names + '\n\n' +
        'This usually means another tab/user added these and your view is out of date.\n\n' +
        'Click OK to RELOAD with the latest data (recommended).\n' +
        'Click Cancel to FORCE the save and delete those projects anyway.';
      // window.confirm is fine here -- it's exactly the modal+blocking semantics
      // we want, and the data-loss risk justifies a hard interruption.
      const reload = window.confirm(msg);
      if (reload) {
        if (body && typeof body.currentVersion === 'number') setVersion(body.currentVersion);
        refetchServerState();
        return 'reload';
      }
      return 'force';
    } finally {
      _destructivePromptOpen = false;
    }
  }

  const api = {
    status, enabled: ENABLED,
    showConflictBanner,
    get stateVersion() { return _stateVersion; },
    setStateVersion(v) { setVersion(v); },
    // Marks the IndexedDB copy stale; the (throttled) write stores the server
    // baseline + its version as one record. The argument is ignored and kept
    // for older callers.
    cacheState(st) { return cacheState(st); },
    // Boot hydration (sync-integration.js): { version, exact, raw } or null,
    // then adoptLocalCache() once that copy is window.state/lastSyncedState.
    readLocalCache,
    adoptLocalCache(version, exact) { setBaseline(version, exact); },
    // Call right after installing a full GET /api/state response as
    // window.lastSyncedState: it is then the exact server state at `version`.
    markBaselineExact(version) { setBaseline(typeof version === 'number' ? version : _stateVersion, true); },
    // May the copy on screen be revalidated with If-None-Match (304)?
    get baselineExact() { return _baselineExact; },
    // Logout on a shared computer: don't leave the workspace copy behind.
    clearLocalCache,
    // Size of the last cached/hydrated workspace, in characters (0 = unknown).
    get localCacheBytes() { return _lastStateBytes; },

    // Coarse state-blob endpoint. Pass opts.ifNoneMatch = the version of the
    // copy ALREADY ON SCREEN (hydrated from IndexedDB); the server answers
    // 304 when nothing changed and we return null ("nothing newer") instead
    // of re-downloading the whole workspace. Without it: full download.
    getState: async (opts = {}) => {
      const headers = {};
      const conditional = !opts.force && typeof opts.ifNoneMatch === 'number';
      if (conditional) headers['If-None-Match'] = '"v' + opts.ifNoneMatch + '"';
      const r = await request('/api/state', { headers, allow304: true });
      // Exactness is declared by whoever installs a full response as
      // lastSyncedState (markBaselineExact); a 304 leaves the copy on screen
      // as exact as it was when the request went out.
      if (r && typeof r.version === 'number') setVersion(r.version);
      return r;
    },
    putState: async (state, opts = {}) => {
      const body = {
        state,
        clientId: (window.realtime && window.realtime.clientId) || null,
        expectedVersion: _stateVersion,
        actingAs: (window.state && window.state.currentUser) || null,
      };
      if (opts.confirmDestructive) body.confirmDestructive = true;
      try {
        const r = await request('/api/state', { method: 'PUT', body: JSON.stringify(body) });
        if (r && typeof r.version === 'number') setVersion(r.version);
        return r;
      } catch (e) {
        const code = e && e.body && e.body.code;
        if ((e.status === 400 && code === 'EXPECTED_VERSION_REQUIRED') ||
            (e.status === 409 && code === 'VERSION_CONFLICT')) {
          await handleVersionConflict(e.body);
        } else if (e.status === 409 && code === 'DESTRUCTIVE_DELETE') {
          const choice = handleDestructiveDelete(e.body);
          if (choice === 'force') {
            // Retry with the same blob, this time bypassing the guard. Use
            // the server's reported currentVersion so the version check passes.
            if (typeof e.body.currentVersion === 'number') setVersion(e.body.currentVersion);
            return api.putState(state, { confirmDestructive: true });
          }
          // 'reload': server state was applied; let the caller see the failure.
        }
        throw e;
      }
    },
    
    // Versioned writes reject conflicts without replaying stale data.
    putProjectState: (project) => subdomainWrite(() => request(
      `/api/state/projects/${encodeURIComponent(project.id)}`,
      { method: 'PUT', body: JSON.stringify({ project, ...syncFields() }) }
    )),
    // Per-task sync. Editing one task ships one task instead of the whole
    // project, and conflicts only with a concurrent edit to that same task.
    putTaskState: (projectId, task) => subdomainWrite(() => request(
      `/api/state/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(task.id)}`,
      { method: 'PUT', body: JSON.stringify({ task, ...syncFields() }) }
    )),
    deleteTaskState: (projectId, taskId) => subdomainWrite(() => request(
      `/api/state/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}?${syncQuery()}`,
      { method: 'DELETE' }
    )),
    // Project meta (non-task fields) only.
    putProjectMeta: (meta) => subdomainWrite(() => request(
      `/api/state/projects/${encodeURIComponent(meta.id)}/meta`,
      { method: 'PUT', body: JSON.stringify({ meta, ...syncFields() }) }
    )),
    deleteProjectState: (id) => subdomainWrite(() => request(
      `/api/state/projects/${encodeURIComponent(id)}?${syncQuery()}`,
      { method: 'DELETE' }
    )),
    putTeamMembersState: (teamMembers) => subdomainWrite(() => request(
      '/api/state/team-members',
      { method: 'PUT', body: JSON.stringify({ teamMembers, ...syncFields() }) }
    )),
    putTemplatesState: (templates) => subdomainWrite(() => request(
      '/api/state/templates',
      { method: 'PUT', body: JSON.stringify({ templates, ...syncFields() }) }
    )),
    putSettingsState: (settings, group) => subdomainWrite(() => request(
      '/api/state/settings',
      { method: 'PUT', body: JSON.stringify({ settings, group: group || undefined, ...syncFields() }) }
    )),

    // Entity endpoints
    listProjects: () => request('/api/projects'),
    createProject: (data) => request('/api/projects', { method: 'POST', body: JSON.stringify(data) }),
    updateProject: (id, data) => request(`/api/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
    deleteProject: (id) => request(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    listTasks: (projectId) => request(`/api/projects/${encodeURIComponent(projectId)}/tasks`),
    createTask: (projectId, data) => request(`/api/projects/${encodeURIComponent(projectId)}/tasks`, { method: 'POST', body: JSON.stringify(data) }),
    updateTask: (projectId, taskId, data) => request(`/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`, { method: 'PATCH', body: JSON.stringify(data) }),
    deleteTask: (projectId, taskId) => request(`/api/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' }),

    listTeamMembers: () => request('/api/team-members'),
    createTeamMember: (data) => request('/api/team-members', { method: 'POST', body: JSON.stringify(data) }),
    updateTeamMember: (id, data) => request(`/api/team-members/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
    deleteTeamMember: (id) => request(`/api/team-members/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    listStages: () => request('/api/stages'),
    putStages: (stages) => request('/api/stages', { method: 'PUT', body: JSON.stringify({ stages }) }),

    listTemplates: () => request('/api/templates'),
    createTemplate: (data) => request('/api/templates', { method: 'POST', body: JSON.stringify(data) }),
    updateTemplate: (id, data) => request(`/api/templates/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
    deleteTemplate: (id) => request(`/api/templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    listHolidays: () => request('/api/holidays'),
    putHolidays: (holidays) => request('/api/holidays', { method: 'PUT', body: JSON.stringify({ holidays }) }),

    // File attachments. Multipart upload (no JSON content-type), so these
    // use bespoke fetches instead of request(). Deliverable files go through
    // here so they live in server storage instead of as base64 inside the
    // state blob (which made every save of the project re-upload them).
    uploadAttachment: async (file, { projectId, taskId } = {}) => {
      if (!ENABLED) throw new Error('API disabled');
      const fd = new FormData();
      if (projectId) fd.append('projectId', projectId);
      if (taskId) fd.append('taskId', taskId);
      fd.append('file', file);
      const headers = {};
      const token = getToken();
      if (token) headers['Authorization'] = 'Bearer ' + token;
      const res = await fetch(BASE + '/api/attachments', { method: 'POST', headers, body: fd });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || ('upload failed: ' + res.status));
      }
      return res.json();
    },
    // Fetches with the bearer token and triggers a browser download. A plain
    // <a href> can't carry the Authorization header.
    downloadAttachment: async (id, filename) => {
      if (!ENABLED) throw new Error('API disabled');
      const headers = {};
      const token = getToken();
      if (token) headers['Authorization'] = 'Bearer ' + token;
      const res = await fetch(BASE + `/api/attachments/${encodeURIComponent(id)}/download`, { headers });
      if (!res.ok) throw new Error('download failed: ' + res.status);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename || 'download';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      return true;
    },
    deleteAttachment: (id) => request(`/api/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    health: () => request('/api/health'),
  };

  api.health()
    .then(() => { status.online = true; status.lastError = null; })
    .catch((e) => { status.online = false; status.lastError = String(e); });

  window.api = api;
})();
