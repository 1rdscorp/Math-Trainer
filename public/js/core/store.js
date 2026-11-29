// Where progress lives, and optional accounts.
//
//   Guest (default)     progress is kept in sessionStorage: it survives a page refresh but is gone
//                       when the tab or app is closed. Nothing is ever required of a guest.
//   Signed in, device   used when the app is served as plain static files (no server). The account and
//                       its progress are kept in this browser's localStorage.
//   Signed in, online   progress is saved to an online account, so the student can sign in from any
//                       device. The account service is either Supabase (set up in config.js; works
//                       with static hosting such as GitHub Pages) or the app's own server/server.js.
//                       Both are reached through the same small "remote" interface below; the
//                       session's `where` is 'server' for either.
//
// The store is created with its environment passed in, so the same code runs in tests.

import { emptyProgress, normalizeProgress, mergeProgress, hasActivity } from './progress.js';
import { hashSecret, randomHex } from './sha256.js';

const KEY = {
  guest: 'mt.guest',
  session: 'mt.session',
  account: (k) => `mt.acct.${k}`,
  data: (k) => `mt.data.${k}`,
  pending: (k) => `mt.pending.${k}`,
};

export class StoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

export const NAME_MIN = 3;
export const NAME_MAX = 20;
export const PASSWORD_MIN = 6;
export const PASSWORD_MAX = 72;
const NAME_RULE = /^[A-Za-z0-9](?:[A-Za-z0-9 _-]*[A-Za-z0-9])?$/;

/** Returns the cleaned nickname or throws StoreError('invalid-name'). */
export function validateName(name) {
  const clean = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (clean.length < NAME_MIN || clean.length > NAME_MAX || !NAME_RULE.test(clean)) {
    throw new StoreError('invalid-name', `Pick a nickname with ${NAME_MIN} to ${NAME_MAX} letters or numbers.`);
  }
  return clean;
}

export function validatePassword(password) {
  const p = String(password ?? '');
  if (p.length < PASSWORD_MIN || p.length > PASSWORD_MAX) {
    throw new StoreError('weak-password', `Your secret word needs at least ${PASSWORD_MIN} characters.`);
  }
  return p;
}

const nameKey = (name) => name.toLowerCase();

function readJson(storage, key) {
  try {
    const raw = storage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(storage, key, value) {
  try {
    storage?.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function remove(storage, key) {
  try {
    storage?.removeItem(key);
  } catch {
    /* storage unavailable: nothing to remove */
  }
}

export function createStore(env = {}) {
  const local = env.local ?? safeStorage('localStorage');
  const session = env.session ?? safeStorage('sessionStorage');
  const doFetch = env.fetch ?? globalThis.fetch?.bind(globalThis);
  const base = env.base ?? globalThis.document?.baseURI ?? 'http://localhost/';
  const now = env.now ?? (() => Date.now());
  const later = env.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const saveDelay = env.saveDelay ?? 1200;
  // A cross-device account service (core/cloud.js), or null to look for the app's own server.
  const cloud = env.cloud ?? null;

  let doc = emptyProgress();
  let user = null; // { name, where: 'device' | 'server' }
  let status = 'local'; // 'local' | 'saved' | 'saving' | 'offline'
  let serverProbe = null;
  let saveTimer = null;
  let saving = null;
  const listeners = new Set();

  // Listeners are told why: 'change' (the student did something), 'auth' (signed in or out),
  // 'replaced' (progress was loaded from the server) or 'status' (saving state changed).
  const notify = (reason = 'change') => listeners.forEach((fn) => fn(reason));

  // ── server calls ──
  async function api(method, path, body, { keepalive = false, timeout = 10000 } = {}) {
    if (!doFetch) throw new StoreError('network', 'No network available.');
    let res;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeout) : null;
    try {
      res = await doFetch(new URL(path, base).href, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MathTrainer' },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'same-origin',
        keepalive,
        signal: ctrl?.signal,
      });
    } catch {
      throw new StoreError('network', 'Could not reach the server. Check your connection and try again.');
    } finally {
      if (timer) clearTimeout(timer);
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* empty or non-JSON body */
    }
    if (!res.ok) {
      const code = data?.error ?? (res.status === 401 ? 'unauthorized' : res.status === 429 ? 'rate-limited' : 'server');
      throw new StoreError(code, data?.message ?? `The server said no (${res.status}).`);
    }
    return data;
  }

  // The account service: Supabase when configured, otherwise the app's own server.
  const remote = cloud ?? {
    signup: (name, password, progress) => api('POST', 'api/signup', { name, password, progress }),
    login: (name, password) => api('POST', 'api/login', { name, password }),
    logout: () => api('POST', 'api/logout'),
    me: () => api('GET', 'api/me'),
    getProgress: () => api('GET', 'api/progress'),
    saveProgress: (progress, opts) => api('PUT', 'api/progress', { progress }, opts),
    deleteAccount: (name, password) => api('DELETE', 'api/account', { password }),
  };

  /** Is an online account service available? (Without one, accounts live on this device.) */
  function probeServer() {
    if (cloud) return Promise.resolve(true);
    if (!serverProbe) {
      serverProbe = api('GET', 'api/health', undefined, { timeout: 3000 })
        .then((d) => d?.ok === true && d?.accounts === true)
        .catch(() => false);
    }
    return serverProbe;
  }

  // ── persistence ──
  function persist() {
    if (!user) {
      writeJson(session, KEY.guest, doc);
      return;
    }
    const k = nameKey(user.name);
    const ok = writeJson(local, KEY.data(k), doc);
    if (user.where === 'device') {
      status = ok ? 'local' : 'offline';
      return;
    }
    writeJson(local, KEY.pending(k), 1);
    scheduleRemoteSave();
  }

  function scheduleRemoteSave(delay = saveDelay, retry = false) {
    if (!retry) status = 'saving';
    if (saveTimer != null) return;
    saveTimer = later(() => {
      saveTimer = null;
      pushNow().catch(() => {});
    }, delay);
  }

  async function pushNow({ keepalive = false } = {}) {
    if (!user || user.where !== 'server') return;
    if (saving) {
      await saving.catch(() => {});
    }
    const k = nameKey(user.name);
    const snapshotTime = doc.updatedAt;
    status = 'saving';
    saving = remote.saveProgress(doc, { keepalive })
      .then(() => {
        if (doc.updatedAt === snapshotTime) {
          remove(local, KEY.pending(k));
          status = 'saved';
        } else {
          scheduleRemoteSave();
        }
      })
      .catch((err) => {
        if (err.code === 'unauthorized') {
          // The sign-in expired. Keep the unsaved copy on this device; it is pushed on the next sign-in.
          dropSession();
        } else {
          status = 'offline';
          scheduleRemoteSave(15000, true);
        }
        throw err;
      })
      .finally(() => {
        saving = null;
        notify(user ? 'status' : 'auth');
      });
    notify('status');
    return saving;
  }

  function dropSession() {
    user = null;
    remove(local, KEY.session);
    remove(session, KEY.guest);
    doc = emptyProgress();
    status = 'local';
  }

  function becomeUser(name, where, progress) {
    user = { name, where };
    doc = normalizeProgress(progress);
    writeJson(local, KEY.session, { name, where });
    writeJson(local, KEY.data(nameKey(name)), doc);
    remove(session, KEY.guest);
    status = where === 'server' ? 'saved' : 'local';
  }

  // ── start-up ──
  /** Restore whoever was signed in (if anyone), otherwise this tab's guest progress. */
  async function init() {
    const sess = readJson(local, KEY.session);
    if (sess?.where === 'device' && typeof sess.name === 'string' && readJson(local, KEY.account(nameKey(sess.name)))) {
      user = { name: sess.name, where: 'device' };
      doc = normalizeProgress(readJson(local, KEY.data(nameKey(sess.name))));
      status = 'local';
    } else if (sess?.where === 'server' && typeof sess.name === 'string') {
      // Show the copy cached on this device straight away, then check with the server.
      user = { name: sess.name, where: 'server' };
      doc = normalizeProgress(readJson(local, KEY.data(nameKey(sess.name))));
      status = 'saving';
      refreshFromServer().catch(() => {});
    } else {
      doc = normalizeProgress(readJson(session, KEY.guest));
    }
    notify('auth');
  }

  async function refreshFromServer() {
    const k = nameKey(user.name);
    try {
      await remote.me();
      if (readJson(local, KEY.pending(k))) {
        await pushNow(); // this device has changes the server has not seen yet
        return;
      }
      const fresh = await remote.getProgress();
      if (!user) return; // signed out while the request was in flight
      if (readJson(local, KEY.pending(k))) {
        // The student answered something while we were asking: their work wins.
        await pushNow();
        return;
      }
      doc = normalizeProgress(fresh?.progress);
      writeJson(local, KEY.data(k), doc);
      status = 'saved';
      notify('replaced');
    } catch (err) {
      if (err.code === 'unauthorized') {
        dropSession();
        notify('auth');
      } else {
        status = 'offline';
        notify('status');
      }
    }
  }

  // ── accounts ──
  async function signUp(name, password) {
    const clean = validateName(name);
    const pw = validatePassword(password);
    const k = nameKey(clean);
    if (await probeServer()) {
      const res = await remote.signup(clean, pw, doc);
      becomeUser(res?.name ?? clean, 'server', doc);
    } else {
      if (readJson(local, KEY.account(k))) throw new StoreError('name-taken', 'That nickname is already used on this device. Try another one.');
      const salt = randomHex(16);
      const ok = writeJson(local, KEY.account(k), { name: clean, salt, hash: hashSecret(pw, salt), created: now() });
      if (!ok) throw new StoreError('storage', 'This browser would not let us save. Private browsing mode can block saving.');
      becomeUser(clean, 'device', doc);
    }
    notify('auth');
    return { name: user.name, where: user.where };
  }

  async function signIn(name, password) {
    const clean = validateName(name);
    const pw = String(password ?? '');
    const k = nameKey(clean);
    const guestDoc = user ? emptyProgress() : doc;
    const bringGuest = hasActivity(guestDoc);
    let saved;
    let where;
    let displayName = clean;
    if (await probeServer()) {
      const res = await remote.login(clean, pw);
      displayName = res?.name ?? clean;
      where = 'server';
      if (readJson(local, KEY.pending(k))) {
        saved = readJson(local, KEY.data(k)); // unsaved changes from an expired session on this device
      } else {
        saved = (await remote.getProgress())?.progress;
      }
    } else {
      const acct = readJson(local, KEY.account(k));
      if (!acct || hashSecret(pw, acct.salt) !== acct.hash) {
        throw new StoreError('bad-credentials', 'That nickname and secret word do not match. Check them and try again.');
      }
      displayName = acct.name;
      where = 'device';
      saved = readJson(local, KEY.data(k));
    }
    const merged = bringGuest ? mergeProgress(saved, guestDoc) : normalizeProgress(saved);
    becomeUser(displayName, where, merged);
    if (where === 'server' && (bringGuest || readJson(local, KEY.pending(k)))) {
      doc.updatedAt = now();
      persist();
    }
    notify('auth');
    return { name: user.name, where: user.where, merged: bringGuest };
  }

  async function signOut() {
    if (user?.where === 'server') {
      try {
        if (readJson(local, KEY.pending(nameKey(user.name)))) await pushNow();
      } catch {
        /* still sign out; the unsaved copy stays on this device for the next sign-in */
      }
      try {
        await remote.logout();
      } catch {
        /* the cookie is cleared on the next successful request */
      }
    }
    dropSession();
    notify('auth');
  }

  async function deleteAccount(password) {
    if (!user) throw new StoreError('unauthorized', 'You are not signed in.');
    const k = nameKey(user.name);
    if (user.where === 'server') {
      try {
        await remote.deleteAccount(user.name, String(password ?? ''));
      } catch (err) {
        if (err.code === 'bad-credentials') throw new StoreError('bad-credentials', 'That secret word is not right, so nothing was deleted.');
        throw err;
      }
    } else {
      const acct = readJson(local, KEY.account(k));
      if (!acct || hashSecret(String(password ?? ''), acct.salt) !== acct.hash) {
        throw new StoreError('bad-credentials', 'That secret word is not right, so nothing was deleted.');
      }
      remove(local, KEY.account(k));
    }
    remove(local, KEY.data(k));
    remove(local, KEY.pending(k));
    dropSession();
    notify('auth');
  }

  return {
    init,
    /** The live progress document. Change it only through change(). */
    get progress() {
      return doc;
    },
    get user() {
      return user;
    },
    get isGuest() {
      return user == null;
    },
    /** 'local' (saved here instantly) | 'saved' | 'saving' | 'offline'. */
    get status() {
      return status;
    },
    /** Apply a change to the progress document, save it, and tell the UI. */
    change(mutator) {
      mutator(doc);
      doc.updatedAt = now();
      persist();
      notify();
    },
    /** Erase all progress for the current guest or account (the account itself is kept). */
    reset() {
      doc = emptyProgress();
      doc.updatedAt = now();
      persist();
      notify('replaced');
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** Push any unsaved changes right now (called when the page is being hidden or closed). */
    flush() {
      if (user?.where === 'server' && readJson(local, KEY.pending(nameKey(user.name)))) {
        return pushNow({ keepalive: true }).catch(() => {});
      }
      return Promise.resolve();
    },
    probeServer,
    signUp,
    signIn,
    signOut,
    deleteAccount,
    exportJson() {
      return JSON.stringify({ app: 'math-trainer', name: user?.name ?? null, exportedAt: new Date(now()).toISOString(), progress: doc }, null, 2);
    },
  };
}

function safeStorage(name) {
  try {
    const s = globalThis[name];
    if (!s) return null;
    const probe = '__mt_probe__';
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return null;
  }
}
