// Cross-device accounts through Supabase (public/js/core/cloud.js), tested against an in-memory
// stand-in that answers like Supabase's auth (GoTrue) and database (PostgREST) endpoints, including
// the row-level-security rule that each student sees only their own row.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createCloud, nicknameToEmail } from '../public/js/core/cloud.js';
import { createStore } from '../public/js/core/store.js';
import { recordAnswer } from '../public/js/core/progress.js';

const URL_ = 'https://demo.supabase.co';
const ANON = 'anon-key';
const CONFIG = { supabaseUrl: URL_, supabaseAnonKey: ANON, accountDomain: 'students.mathtrainer.invalid' };
const KEY = 'g1-5/add-sub-20';

function fakeStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

/** A tiny Supabase. `clock` lets a test move time forward to expire access tokens. */
function fakeSupabase() {
  const users = new Map(); // email → { id, password, meta }
  const tokens = new Map(); // access token → { id, expires }
  const refresh = new Map(); // refresh token → id
  const rows = new Map(); // user id → doc
  const clock = { now: 1_000_000 };
  let n = 0;
  const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
  const session = (u) => {
    const access = `at${++n}`;
    const ref = `rt${n}`;
    tokens.set(access, { id: u.id, expires: clock.now + 3600_000 });
    refresh.set(ref, u.id);
    return { access_token: access, refresh_token: ref, expires_in: 3600, user: { id: u.id, user_metadata: u.meta } };
  };
  const byId = (id) => [...users.values()].find((u) => u.id === id);
  const caller = (headers) => {
    const t = tokens.get(String(headers.Authorization ?? '').replace('Bearer ', ''));
    return t && t.expires > clock.now ? t.id : null;
  };
  async function fetch(url, opts) {
    const u = new URL(url);
    assert.equal(opts.headers.apikey, ANON, 'every call carries the public key');
    const body = opts.body ? JSON.parse(opts.body) : null;
    const route = `${opts.method} ${u.pathname}`;
    if (route === 'POST /auth/v1/signup') {
      if (users.has(body.email)) return reply(422, { code: 422, error_code: 'user_already_exists', msg: 'User already registered' });
      if (body.password.length < 6) return reply(422, { error_code: 'weak_password', msg: 'Password should be at least 6 characters.' });
      const user = { id: `u${++n}`, password: body.password, meta: body.data ?? {} };
      users.set(body.email, user);
      return reply(200, session(user));
    }
    if (route === 'POST /auth/v1/token') {
      if (u.searchParams.get('grant_type') === 'password') {
        const user = users.get(body.email);
        if (!user || user.password !== body.password) return reply(400, { error: 'invalid_grant', error_code: 'invalid_credentials', error_description: 'Invalid login credentials' });
        return reply(200, session(user));
      }
      const id = refresh.get(body.refresh_token);
      if (!id || !byId(id)) return reply(400, { error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
      refresh.delete(body.refresh_token);
      return reply(200, session(byId(id)));
    }
    if (route === 'POST /auth/v1/logout') return reply(204, null);
    const id = caller(opts.headers);
    if (route === 'GET /auth/v1/user') return id ? reply(200, { id, user_metadata: byId(id).meta }) : reply(401, { msg: 'invalid JWT' });
    if (!id) return reply(401, { code: 'PGRST301', message: 'JWT expired' });
    if (route === 'GET /rest/v1/progress') {
      const want = u.searchParams.get('user_id').replace('eq.', '');
      return reply(200, want === id && rows.has(id) ? [{ doc: rows.get(id) }] : []); // row-level security
    }
    if (route === 'POST /rest/v1/progress') {
      if (body.user_id !== id) return reply(403, { code: '42501', message: 'new row violates row-level security policy' });
      rows.set(id, body.doc);
      return reply(201, null);
    }
    if (route === 'POST /rest/v1/rpc/delete_my_account') {
      for (const [email, user] of users) if (user.id === id) users.delete(email);
      rows.delete(id);
      return reply(204, null);
    }
    return reply(404, { message: `no route ${route}` });
  }
  return { fetch, users, rows, clock };
}

/** One device: its own storage, the shared fake service. */
function device(service) {
  const local = fakeStorage();
  const env = { local, fetch: service.fetch, now: () => service.clock.now };
  const make = () => createStore({ local, session: fakeStorage(), fetch: service.fetch, now: env.now, saveDelay: 0, cloud: createCloud(CONFIG, env) });
  return { make };
}

test('nicknames map to distinct email-shaped login names', () => {
  const d = 'students.mathtrainer.invalid';
  assert.equal(nicknameToEmail('Sam', d), 'sam@students.mathtrainer.invalid');
  assert.notEqual(nicknameToEmail('a b', d), nicknameToEmail('a_b', d));
  assert.notEqual(nicknameToEmail('a b', d), nicknameToEmail('ab', d));
  assert.match(nicknameToEmail('Big Cat_7-x', d), /^[a-z0-9.-]+@/);
});

test('progress saved on one device appears on another, and back again', async () => {
  const service = fakeSupabase();
  const phone = device(service);
  const laptop = device(service);

  // On the phone: practise as a guest, then save the progress to a new account.
  const a = phone.make();
  await a.init();
  a.change((d) => recordAnswer(d, KEY, { tier: 0, correct: true, delta: 5 }));
  const signed = await a.signUp('Maya', 'apples99');
  assert.equal(signed.where, 'server');
  assert.equal(service.rows.size, 1, 'progress is stored online');

  // On the laptop: sign in and find the phone's progress.
  const b = laptop.make();
  await b.init();
  const res = await b.signIn('maya', 'apples99');
  assert.equal(res.name, 'Maya', 'the nickname keeps its original spelling');
  assert.equal(b.progress.points, 5);

  // Practise more on the laptop; it is saved online.
  b.change((d) => recordAnswer(d, KEY, { tier: 0, correct: true, delta: 5 }));
  await b.flush();
  await new Promise((r) => setTimeout(r, 10));

  // Back on the phone, a fresh start loads the laptop's work.
  const a2 = phone.make();
  await a2.init();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(a2.user?.name, 'Maya', 'the phone stays signed in');
  assert.equal(a2.progress.points, 10);
});

test('wrong secret word, taken nickname and short secret word are refused kindly', async () => {
  const service = fakeSupabase();
  const s = device(service).make();
  await s.init();
  await s.signUp('Leo', 'secret1');
  await s.signOut();
  await assert.rejects(s.signIn('Leo', 'nope123'), { code: 'bad-credentials' });
  await assert.rejects(device(service).make().signUp('leo', 'another1'), { code: 'name-taken' });
  await assert.rejects(s.signUp('Lea', '123'), { code: 'weak-password' });
});

test('an expired sign-in is renewed without asking the student again', async () => {
  const service = fakeSupabase();
  const d = device(service);
  const s = d.make();
  await s.init();
  await s.signUp('Ana', 'pears123');
  service.clock.now += 2 * 3600_000; // the access token has expired
  s.change((doc) => recordAnswer(doc, KEY, { tier: 0, correct: true, delta: 5 }));
  await s.flush();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.user?.name, 'Ana', 'still signed in');
  assert.equal(service.rows.values().next().value.points, 5, 'the change reached the service');
});

test('deleting an account needs the secret word and removes everything', async () => {
  const service = fakeSupabase();
  const s = device(service).make();
  await s.init();
  await s.signUp('Kim', 'plums123');
  await assert.rejects(s.deleteAccount('wrong1'), { code: 'bad-credentials' });
  assert.equal(service.users.size, 1, 'nothing deleted after a wrong secret word');
  await s.deleteAccount('plums123');
  assert.equal(service.users.size, 0);
  assert.equal(service.rows.size, 0);
  assert.equal(s.isGuest, true);
  await assert.rejects(device(service).make().signIn('Kim', 'plums123'), { code: 'bad-credentials' });
});

test('students cannot write each other\'s progress', async () => {
  const service = fakeSupabase();
  const cloud = createCloud(CONFIG, { local: fakeStorage(), fetch: service.fetch, now: () => service.clock.now });
  await cloud.signup('Ola', 'grape123', {});
  const other = createCloud(CONFIG, { local: fakeStorage(), fetch: service.fetch, now: () => service.clock.now });
  await other.signup('Eve', 'grape123', { mine: true });
  // Eve's client only ever writes its own row; the service refuses anything else.
  const res = await service.fetch(`${URL_}/rest/v1/progress`, { method: 'POST', headers: { apikey: ANON, Authorization: 'Bearer at4' }, body: JSON.stringify({ user_id: 'u1', doc: {} }) });
  assert.equal(res.status, 403);
});
