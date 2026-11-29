// Accounts and progress on Supabase, so a student can sign in on any device while the app itself
// stays plain static files. Talks to Supabase's REST endpoints with fetch (no library, no build step).
//
// A student's nickname becomes an email-shaped login name (see nicknameToEmail); the secret word is
// the password. The progress document is one row per student in public.progress, guarded by the
// row-level-security rules in supabase/setup.sql.
//
// The functions mirror the app's own account server (server/server.js), so the store can use either.

export class CloudError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CloudError';
    this.code = code;
  }
}

const SESSION_KEY = 'mt.cloud';

/**
 * Nickname → email-shaped login name. Letters and digits are kept (lower case); a space becomes ".s"
 * and an underscore ".u", so different nicknames never collide ("a b" and "a_b" stay apart).
 */
export function nicknameToEmail(name, domain) {
  const local = String(name)
    .toLowerCase()
    .replace(/[ _]/g, (c) => (c === ' ' ? '.s' : '.u'));
  return `${local}@${domain}`;
}

export function createCloud(config, env = {}) {
  const url = String(config.supabaseUrl).replace(/\/+$/, '');
  const key = config.supabaseAnonKey;
  const domain = config.accountDomain || 'students.mathtrainer.invalid';
  const doFetch = env.fetch ?? globalThis.fetch?.bind(globalThis);
  const storage = env.local ?? null;
  const now = env.now ?? (() => Date.now());

  let sess = read();

  function read() {
    try {
      const raw = storage?.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  function write(s) {
    sess = s;
    try {
      if (s) storage?.setItem(SESSION_KEY, JSON.stringify(s));
      else storage?.removeItem(SESSION_KEY);
    } catch {
      /* storage blocked: the session lasts until the page closes */
    }
  }

  async function call(path, { method = 'GET', body, token, headers = {}, keepalive = false, timeout = 10000 } = {}) {
    if (!doFetch) throw new CloudError('network', 'No network available.');
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeout) : null;
    let res;
    try {
      res = await doFetch(url + path, {
        method,
        // The public key goes in `apikey`; Authorization carries only a signed-in student's token (newer
        // "publishable" keys are not accepted there).
        headers: { apikey: key, ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        keepalive,
        signal: ctrl?.signal,
      });
    } catch {
      throw new CloudError('network', 'Could not reach the account service. Check your connection and try again.');
    } finally {
      if (timer) clearTimeout(timer);
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* empty body */
    }
    if (!res.ok) throw toError(res.status, data);
    return data;
  }

  function toError(status, data) {
    const code = String(data?.error_code ?? data?.code ?? data?.error ?? '');
    const msg = String(data?.msg ?? data?.message ?? data?.error_description ?? '');
    if (status === 429 || /rate.?limit/i.test(code + msg)) return new CloudError('rate-limited', 'Too many tries in a short time. Wait a minute and try again.');
    if (/user_already_exists|already.registered/i.test(code + msg)) return new CloudError('name-taken', 'That nickname is already taken. Try another one.');
    if (/weak_password/i.test(code)) return new CloudError('weak-password', 'Your secret word is too short or too simple. Try a longer one.');
    if (/invalid_credentials|invalid_grant|invalid login/i.test(code + msg)) return new CloudError('bad-credentials', 'That nickname and secret word do not match. Check them and try again.');
    if (/email_address_invalid|invalid.*email|email.*invalid/i.test(code + msg)) return new CloudError('setup', 'The account service rejected the login name. The site owner should check accountDomain in config.js.');
    if (status === 401 || status === 403 || /jwt|token/i.test(code + msg)) return new CloudError('unauthorized', 'Please sign in again.');
    return new CloudError('server', msg || `The account service said no (${status}).`);
  }

  function keep(data) {
    if (!data?.access_token) {
      throw new CloudError('setup', 'The account was created but needs email confirmation. The site owner should turn off "Confirm email" in Supabase.');
    }
    write({
      access: data.access_token,
      refresh: data.refresh_token,
      expires: now() + (Number(data.expires_in) || 3600) * 1000,
      id: data.user?.id,
      name: data.user?.user_metadata?.nickname ?? null,
    });
    return sess;
  }

  /** A valid access token, refreshed if it is about to expire. */
  async function token() {
    if (!sess?.access) throw new CloudError('unauthorized', 'Please sign in again.');
    if (sess.expires - now() > 60000) return sess.access;
    try {
      keep(await call('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: sess.refresh } }));
    } catch (err) {
      if (err.code !== 'network') write(null);
      throw err.code === 'network' ? err : new CloudError('unauthorized', 'Please sign in again.');
    }
    return sess.access;
  }

  async function saveProgress(progress, opts = {}) {
    const t = await token();
    await call('/rest/v1/progress', {
      method: 'POST',
      token: t,
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: { user_id: sess.id, doc: progress, updated_at: new Date(now()).toISOString() },
      keepalive: opts.keepalive,
    });
  }

  async function passwordLogin(name, password) {
    return keep(await call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email: nicknameToEmail(name, domain), password } }));
  }

  return {
    hasSession: () => Boolean(sess?.access),
    async signup(name, password, progress) {
      keep(await call('/auth/v1/signup', { method: 'POST', body: { email: nicknameToEmail(name, domain), password, data: { nickname: name } } }));
      await saveProgress(progress);
      return { name };
    },
    async login(name, password) {
      const s = await passwordLogin(name, password);
      return { name: s.name ?? name };
    },
    async logout() {
      const t = sess?.access;
      write(null);
      if (t) await call('/auth/v1/logout', { method: 'POST', token: t }).catch(() => {});
    },
    /** Throws 'unauthorized' if the saved sign-in is no longer valid. */
    async me() {
      const t = await token();
      const u = await call('/auth/v1/user', { token: t });
      return { name: u?.user_metadata?.nickname ?? sess.name };
    },
    async getProgress() {
      const t = await token();
      const rows = await call(`/rest/v1/progress?select=doc&user_id=eq.${encodeURIComponent(sess.id)}`, { token: t });
      return { progress: rows?.[0]?.doc ?? null };
    },
    saveProgress,
    async deleteAccount(name, password) {
      await passwordLogin(name, password); // proves the secret word before anything is deleted
      const t = await token();
      await call('/rest/v1/rpc/delete_my_account', { method: 'POST', token: t, body: {} });
      write(null);
    },
  };
}
