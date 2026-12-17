const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const clone = x => JSON.parse(JSON.stringify(x));
const initial = () => ({ projects: [{ id: 'p1', name: 'Project', tasks: [
  { id: 't1', title: 'Task one', status: 'not-started' },
  { id: 't2', title: 'Task two', status: 'not-started' },
] }], teamMembers: [], taskTemplates: [] });
const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: () => 'application/json' },
  json: async () => clone(body), text: async () => JSON.stringify(body),
});

// Minimal IndexedDB stand-in (one object store), asynchronous like the real one.
function fakeIndexedDB(records = new Map()) {
  const idb = { records, failPuts: false };
  const later = fn => Promise.resolve().then(fn);
  idb.open = () => {
    const req = {};
    later(() => {
      req.result = {
        objectStoreNames: { contains: () => true },
        createObjectStore() {},
        transaction() {
          const tx = {};
          const finish = (r, value, ok = true) => later(() => {
            if (!ok) { if (tx.onabort) tx.onabort(); return; }
            r.result = value; if (r.onsuccess) r.onsuccess();
            later(() => tx.oncomplete && tx.oncomplete());
          });
          tx.objectStore = () => ({
            get(k) { const r = {}; finish(r, records.has(k) ? clone(records.get(k)) : undefined); return r; },
            put(v, k) { const r = {}; if (idb.failPuts) finish(r, undefined, false); else { records.set(k, clone(v)); finish(r, k); } return r; },
            delete(k) { const r = {}; records.delete(k); finish(r, undefined); return r; },
          });
          return tx;
        },
      };
      if (req.onsuccess) req.onsuccess();
    });
    return req;
  };
  return idb;
}
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };
const cacheRecord = (state, version, exact = true) => ({ format: 3, version, exact, savedAt: 1, raw: JSON.stringify(state) });

function browser(state = initial(), storage = new Map(), indexedDB = null) {
  const handlers = {}, timers = [];
  const element = () => ({ classList: { add() {}, toggle() {}, contains: () => false }, style: {},
    querySelector: () => element(), addEventListener() {}, appendChild() {}, remove() {}, setAttribute() {} });
  const context = {
    console: { log() {}, warn() {} }, state: clone(state),
    setTimeout: fn => { timers.push(fn); return timers.length; }, clearTimeout() {}, setInterval() {},
    document: { querySelector: () => null, getElementById: () => null,
      createElement: element, head: { appendChild(el) { if (el.onload) el.onload(); } },
      body: element(), addEventListener: (event, fn) => { handlers[event] = fn; } },
    localStorage: { getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) },
    location: { reload() { context.__reloaded = true; } },
    api: { enabled: false },
    __timers: timers, __handlers: handlers,
  };
  if (indexedDB) context.indexedDB = indexedDB;
  context.window = context;
  vm.createContext(context);
  context.load = name => vm.runInContext(fs.readFileSync(path.join(__dirname, '../../frontend/js', name), 'utf8'), context);
  context.receive = async payload => {
    context.auth = { token: 'test', user: { id: 'user' } };
    context.io = () => ({ on: (event, fn) => { handlers[event] = fn; }, emit() {} });
    context.load('realtime.js');
    handlers.DOMContentLoaded();
    await Promise.resolve(); await Promise.resolve();
    context.receive = async next => { handlers['state:updated'](clone(next)); timers.pop()(); };
    await context.receive(payload);
  };
  return context;
}

test('remote updates preserve unsaved local edits and do not bless them as synced', async () => {
  const b = browser(); b.load('sync-integration.js');
  b.lastSyncedState = clone(b.state);
  b.state.projects[0].tasks[0].title = 'Pending title';
  const writes = [];
  b.api = { enabled: true, cacheState() {}, setStateVersion() {}, putTaskState: async (pid, task) => writes.push(clone(task)) };
  await b.receive({ state: {}, version: 2, taskUpsert: { projectId: 'p1', task: { id: 't2', title: 'Remote title', status: 'done' } } });
  assert.equal(b.state.projects[0].tasks[0].title, 'Pending title');
  assert.equal(b.lastSyncedState.projects[0].tasks[0].title, 'Task one');
  await b.performIncrementalSync();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].title, 'Pending title');
  assert.equal(b.lastSyncedState.projects[0].tasks.find(t => t.id === 't2').title, 'Remote title');
  // The live UI and baseline must not share mutable task objects.
  b.state.projects[0].tasks[1].title = 'Another edit';
  assert.notEqual(b.lastSyncedState.projects[0].tasks[1].title, 'Another edit');
});

test('whole-project broadcasts merge different task edits and report overlapping edits', async () => {
  const b = browser(); b.lastSyncedState = clone(b.state);
  b.state.projects[0].tasks[0].title = 'Local title';
  const remote = initial(); remote.projects[0].tasks[1].status = 'done';
  let notices = 0;
  b.api = { enabled: true, cacheState() {}, setStateVersion() {}, showConflictBanner() { notices++; } };
  await b.receive({ state: remote, version: 2 });
  assert.equal(b.state.projects[0].tasks[0].title, 'Local title');
  assert.equal(b.state.projects[0].tasks[1].status, 'done');
  assert.equal(notices, 0);
  await b.receive({ state: {}, version: 3, taskUpsert: { projectId: 'p1', task: { id: 't1', title: 'Remote overlapping title', status: 'not-started' } } });
  assert.equal(b.state.projects[0].tasks[0].title, 'Remote overlapping title');
  assert.equal(notices, 1);
});

test('remote sibling edits during an in-flight save survive its acknowledgement', async () => {
  const b = browser(); b.load('sync-integration.js'); b.lastSyncedState = clone(b.state);
  b.state.projects[0].tasks[0].title = 'Local';
  let writes = 0;
  b.api = { enabled: true, cacheState() {}, setStateVersion() {}, putTaskState: async () => {
    writes++;
    await b.receive({ state: {}, version: 3, taskUpsert: { projectId: 'p1', task: { id: 't2', title: 'Remote', status: 'done' } } });
  } };
  await b.performIncrementalSync();
  assert.equal(b.lastSyncedState.projects[0].tasks.find(t => t.id === 't2').title, 'Remote');
  await b.performIncrementalSync();
  assert.equal(writes, 1);
});

test('conflicting project writes fetch current data once and never retry a stale replacement', async () => {
  const b = browser(); let writes = 0, reads = 0;
  const remote = initial(); remote.projects[0].tasks.push({ id: 'new', title: 'Teammate task' });
  b.fetch = async (url, opts) => {
    if (url.endsWith('/health')) return response({ ok: true });
    if (opts.method === 'PUT') { writes++; return response({ code: 'VERSION_CONFLICT', currentVersion: 2 }, 409); }
    reads++; return response({ state: remote, version: 2 });
  };
  b.load('api.js'); b.api.setStateVersion(1);
  await assert.rejects(b.api.putProjectState(initial().projects[0]), e => e.status === 409);
  assert.equal(writes, 1); assert.equal(reads, 1);
  assert.ok(b.state.projects[0].tasks.find(t => t.id === 'new'));
});

test('queued tasks use the merged live state after a remote update during an earlier PUT', async () => {
  const b = browser(); b.load('sync-integration.js'); b.lastSyncedState = clone(b.state);
  b.state.projects[0].tasks.forEach(task => { task.status = 'done'; });
  const writes = [];
  b.api = { enabled: true, cacheState() {}, setStateVersion() {}, putTaskState: async (_pid, task) => {
    writes.push(clone(task));
    if (task.id === 't1') await b.receive({ state: {}, version: 3, taskUpsert: {
      projectId: 'p1', task: { id: 't2', title: 'Teammate title', status: 'not-started' },
    } });
  } };
  await b.performIncrementalSync();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].title, 'Teammate title', 'queued payload must not undo the teammate edit');
  assert.equal(writes[1].status, 'done', 'non-overlapping pending edit is still saved');
});

test('failed conflict refetch does not advance the version for stale writes', async () => {
  const b = browser();
  b.fetch = async (url, opts) => {
    if (url.endsWith('/health')) return response({ ok: true });
    if (opts.method === 'PUT') return response({ code: 'VERSION_CONFLICT', currentVersion: 8 }, 409);
    throw Error('offline');
  };
  b.load('api.js'); b.api.setStateVersion(1);
  await assert.rejects(b.api.putProjectState(initial().projects[0]));
  assert.equal(b.api.stateVersion, 1);
});

test('a conflicting sync stops before later stale tasks can be submitted', async () => {
  const b = browser(); b.load('sync-integration.js'); b.lastSyncedState = clone(b.state);
  b.state.projects[0].tasks.forEach(t => { t.status = 'done'; });
  let calls = 0;
  b.api = { enabled: true, putTaskState: async () => { calls++; throw Object.assign(Error('conflict'), { status: 409 }); } };
  await b.performIncrementalSync();
  assert.equal(calls, 1);
});

test('fetched data is stored in IndexedDB with its version; the next load shows it and a 304 confirms it', async () => {
  const idb = fakeIndexedDB();
  const remote = initial(); remote.projects[0].name = 'New name';
  // First visit: full download; the copy is written (flushed when the tab is hidden).
  const a = browser(initial(), new Map(), idb);
  a.fetch = async url => url.endsWith('/health') ? response({ ok: true }) : response({ state: remote, version: 2 });
  a.load('api.js'); a.api.enabled = false; a.load('sync-integration.js'); a.api.enabled = true;
  assert.equal(await a.syncStateFromServer(), true);
  a.document.visibilityState = 'hidden'; a.__handlers.visibilitychange(); await settle();
  const rec = idb.records.get('workspace');
  assert.equal(rec.version, 2);
  assert.equal(rec.exact, true);
  assert.equal(JSON.parse(rec.raw).projects[0].name, 'New name');
  // Next visit: the stored copy is on screen before the server answers; 304 confirms it.
  const b = browser(initial(), new Map(), idb); const sent = [];
  b.auth = { token: 'test', user: { id: 'u' } };
  b.fetch = async (url, opts) => {
    if (url.endsWith('/health')) return response({ ok: true });
    sent.push(opts.headers['If-None-Match']); return response(null, 304);
  };
  b.load('api.js'); b.load('sync-integration.js'); await settle();
  assert.deepEqual(sent, ['"v2"']);
  assert.equal(b.state.projects[0].name, 'New name');
  assert.equal(b.api.stateVersion, 2);
  assert.equal(b.sbgWorkspaceLoaded, true);
  assert.notEqual(b.state.projects, b.lastSyncedState.projects, 'the sync baseline must not share objects with live state');
});

test('a failed IndexedDB write keeps the old copy paired with its own version', async () => {
  const idb = fakeIndexedDB(new Map([['workspace', cacheRecord(initial(), 1)]]));
  const remote = initial(); remote.projects[0].name = 'New name';
  const a = browser(initial(), new Map(), idb);
  a.fetch = async url => url.endsWith('/health') ? response({ ok: true }) : response({ state: remote, version: 2 });
  a.load('api.js'); a.api.enabled = false; a.load('sync-integration.js'); a.api.enabled = true;
  idb.failPuts = true;
  await a.syncStateFromServer();
  a.document.visibilityState = 'hidden'; a.__handlers.visibilitychange(); await settle();
  const rec = idb.records.get('workspace');
  assert.equal(rec.version, 1);
  assert.equal(JSON.parse(rec.raw).projects[0].name, 'Project');
  // The next load revalidates against v1, so the server sends v2 instead of a false 304.
  const b = browser(initial(), new Map(), idb); const sent = [];
  b.auth = { token: 'test', user: { id: 'u' } };
  b.fetch = async (url, opts) => {
    if (url.endsWith('/health')) return response({ ok: true });
    sent.push(opts.headers['If-None-Match']);
    return opts.headers['If-None-Match'] === '"v2"' ? response(null, 304) : response({ state: remote, version: 2 });
  };
  b.load('api.js'); b.load('sync-integration.js'); await settle();
  assert.deepEqual(sent, ['"v1"']);
  assert.equal(b.state.projects[0].name, 'New name');
});

test('a copy that missed a change is shown, but the next load downloads everything instead of trusting a 304', async () => {
  const idb = fakeIndexedDB();
  const a = browser(initial(), new Map(), idb);
  a.fetch = async url => url.endsWith('/health') ? response({ ok: true }) : response({ state: initial(), version: 2 });
  a.load('api.js'); a.api.enabled = false; a.load('sync-integration.js'); a.api.enabled = true;
  await a.syncStateFromServer();
  a.api.setStateVersion(3);   // contiguous realtime update: still exact
  assert.equal(a.api.baselineExact, true);
  a.api.setStateVersion(6);   // versions 4-5 never arrived (realtime was disconnected)
  assert.equal(a.api.baselineExact, false);
  a.document.visibilityState = 'hidden'; a.__handlers.visibilitychange(); await settle();
  assert.equal(idb.records.get('workspace').exact, false);
  const b = browser(initial(), new Map(), idb); const sent = [];
  b.auth = { token: 'test', user: { id: 'u' } };
  b.fetch = async (url, opts) => {
    if (url.endsWith('/health')) return response({ ok: true });
    sent.push(opts.headers['If-None-Match']); return response({ state: initial(), version: 6 });
  };
  b.load('api.js'); b.load('sync-integration.js'); await settle();
  assert.deepEqual(sent, [undefined]);
  assert.equal(b.api.baselineExact, true, 'the full download is exact again');
});

test('an empty workspace is never stored as the local copy', async () => {
  const idb = fakeIndexedDB(new Map([['workspace', cacheRecord(initial(), 1)]]));
  const a = browser(initial(), new Map(), idb);
  a.fetch = async url => url.endsWith('/health') ? response({ ok: true }) : response({ state: { projects: [] }, version: 2 });
  a.load('api.js'); a.api.enabled = false; a.load('sync-integration.js'); a.api.enabled = true;
  await a.syncStateFromServer();
  a.document.visibilityState = 'hidden'; a.__handlers.visibilitychange(); await settle();
  assert.equal(idb.records.get('workspace').version, 1);
});

test('an expired session opens sign-in in place: no reload, and the request fails as 401', async () => {
  const b = browser(); let shown = null;
  b.auth = { token: 'old', user: { id: 'u' }, clearSession() { this.token = null; this.user = null; }, showLogin(o) { shown = o; } };
  b.fetch = async url => url.endsWith('/health') ? response({ ok: true }) : response({ error: 'expired' }, 401);
  b.load('api.js');
  await assert.rejects(b.api.putTaskState('p1', { id: 't1' }), e => e.status === 401);
  assert.equal(shown && shown.reason, 'expired');
  assert.equal(b.auth.token, null);
  assert.equal(b.__reloaded, undefined, 'reloading would throw away the unsaved edits');
  // No session at all (first visit): auth-ui's own session check shows the form.
  shown = null;
  await assert.rejects(b.api.getState(), e => e.status === 401);
  assert.equal(shown, null);
});

test('signing in again after an expiry saves the edits that failed, without reloading the workspace', async () => {
  const b = browser(); const puts = [];
  b.auth = { token: 'new', user: { id: 'u' } };
  b.fetch = async (url, opts) => {
    if (url.endsWith('/health')) return response({ ok: true });
    if (opts.method === 'PUT') { puts.push(JSON.parse(opts.body)); return response({ ok: true, version: 3 }); }
    return response({ state: initial(), version: 2 });
  };
  b.load('api.js'); b.api.enabled = false; b.load('sync-integration.js'); b.api.enabled = true;
  await b.syncStateFromServer();
  b.state.projects[0].tasks[0].title = 'Edited while signed out';   // its save had failed with 401
  b.sbgAfterSignIn();
  b.__timers.pop()();   // the debounced sync pass
  await settle();
  assert.equal(puts.length, 1);
  assert.equal(puts[0].task.title, 'Edited while signed out');
  assert.equal(b.state.projects[0].tasks[0].title, 'Edited while signed out');
});

test('legacy and empty caches fetch full state even when their saved version matches', async () => {
  for (const empty of [false, true]) {
    const cached = empty ? { projects: [] } : initial();
    const storage = new Map([['sbg_precon_tracker_v3', JSON.stringify(cached)], ['sbg_state_version', '2']]);
    if (empty) storage.set('sbg_state_cache_format', '2');
    const b = browser(cached, storage);
    let conditional;
    b.fetch = async (url, opts) => {
      if (url.endsWith('/health')) return response({ ok: true });
      conditional = opts.headers['If-None-Match'];
      return response({ state: initial(), version: 2 });
    };
    b.load('api.js');
    assert.equal(storage.has('sbg_state_version'), false, 'legacy version stamps are dropped on load');
    const loaded = await b.api.getState();
    assert.equal(conditional, undefined);
    assert.equal(loaded.state.projects.length, 1);
  }
});

test('an authoritative CRUD deletion removes the project from local state and baseline', async () => {
  const b = browser(); b.lastSyncedState = clone(b.state);
  await b.receive({ state: { projects: [] }, replaceState: true, version: 2 });
  assert.equal(b.state.projects.length, 0); assert.equal(b.lastSyncedState.projects.length, 0);
});
