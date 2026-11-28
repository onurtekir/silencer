import { configurePush, notify, validEndpoint } from './push.js';

const encoder = new TextEncoder();
const SESSION_DAYS = 30;
const cookieName = '__Host-calc_session';
const usernamePattern = /^[a-zA-Z0-9_.-]{3,32}$/;
const identifier = /^[a-zA-Z0-9_-]{1,100}$/;
const hex = bytes => Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
const hash = async value => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
const username = value => typeof value === 'string' ? value.trim() : '';
const json = (value, status = 200, headers = {}) => Response.json(value, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers }
});
const error = (code, status) => json({ error: code }, status);
const sessionCookie = (value, seconds) =>
  `${cookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${seconds}`;

async function derive(password, salt, rounds) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({
    name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: rounds
  }, key, 256));
}

function equalHash(left, right) {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

async function bodyOf(request) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error('missing body');
  const bytes = new Uint8Array(32768);
  let offset = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (offset + value.length > bytes.length) {
      await reader.cancel();
      throw new Error('large body');
    }
    bytes.set(value, offset);
    offset += value.length;
  }
  const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)));
  if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error('invalid body');
  return body;
}

async function limited(q, key, windowSeconds, maximum) {
  const now = Math.floor(Date.now() / 1000);
  const row = await q(`INSERT INTO rate_limits(key, expires, hits) VALUES (?, ?, 1)
    ON CONFLICT(key) DO UPDATE SET
      hits = CASE WHEN expires <= ? THEN 1 ELSE hits + 1 END,
      expires = CASE WHEN expires <= ? THEN excluded.expires ELSE expires END
    WHERE expires <= ? OR hits < ? RETURNING hits`,
    key, now + windowSeconds, now, now, now, maximum).first();
  return !row;
}

async function authenticate(q, path, body, request, ctx) {
  const name = username(body.username);
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  if (await limited(q, 'auth:' + await hash(ip), 900, 25)) return error('rate', 429);
  if (Math.random() < 0.02) ctx.waitUntil(q(
    'DELETE FROM rate_limits WHERE expires < unixepoch() - 86400').run().catch(() => {}));
  const password = body.password;
  if (!usernamePattern.test(name) || typeof password !== 'string' ||
      password.length < 12 || password.length > 128) return error('credentials_format', 400);
  let user;
  if (path === 'register') {
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    const passwordHash = salt + ':' + await derive(password, salt, 100000);
    user = await q(`INSERT INTO users(id,username,password_hash) VALUES(?,?,?)
      ON CONFLICT(username) DO NOTHING RETURNING id,username`, crypto.randomUUID(), name, passwordHash).first();
    if (!user) return error('name_taken', 409);
  } else {
    if (await limited(q, 'login:' + await hash(name.toLowerCase()), 900, 12)) return error('rate', 429);
    user = await q('SELECT id,username,password_hash FROM users WHERE username=? COLLATE NOCASE', name).first();
    const [salt, expected] = user?.password_hash.split(':') ?? ['unknown-user', '0'.repeat(64)];
    const actual = await derive(password, salt, 100000);
    if (!equalHash(actual, expected || '') || !user) return error('credentials', 401);
  }
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const device = crypto.randomUUID();
  const tokenHash = await hash(token);
  const previous = request.headers.get('Cookie')?.match(/(?:^|; *)__Host-calc_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  if (previous) await q('UPDATE devices SET revoked_at=CURRENT_TIMESTAMP WHERE token_hash=?', await hash(previous)).run();
  await q('INSERT INTO devices(id,user_id,token_hash) VALUES(?,?,?)', device, user.id, tokenHash).run();
  return json({ id: user.id, username: user.username }, 200, {
    'Set-Cookie': sessionCookie(token, SESSION_DAYS * 86400)
  });
}

const pending = "id=? AND receiver_id=? AND status='pending'";
const peerAccess = `SELECT other.user_id FROM conversation_members mine
  JOIN conversation_members other ON other.conversation_id=mine.conversation_id AND other.user_id<>mine.user_id
  JOIN connections c ON c.user_id=mine.user_id AND c.connected_user_id=other.user_id
  WHERE mine.conversation_id=? AND mine.user_id=?
  AND NOT EXISTS (SELECT 1 FROM blocked_users b WHERE
    (b.user_id=mine.user_id AND b.blocked_user_id=other.user_id) OR
    (b.user_id=other.user_id AND b.blocked_user_id=mine.user_id))`;

async function connections(q, db, id) {
  const [contacts, requests, blocks] = await db.batch([
    q(`SELECT u.id,u.username, min(c.user_id,c.connected_user_id)||':'||max(c.user_id,c.connected_user_id)
      AS conversation FROM connections c JOIN users u ON u.id=c.connected_user_id
      WHERE c.user_id=? ORDER BY u.username COLLATE NOCASE`, id),
    q(`SELECT r.id,u.id AS peer,u.username,r.receiver_id=? AS incoming FROM connection_requests r
      JOIN users u ON u.id=CASE WHEN r.sender_id=? THEN r.receiver_id ELSE r.sender_id END
      WHERE (r.sender_id=? OR r.receiver_id=?) AND r.status='pending' ORDER BY r.created_at DESC`, id,id,id,id),
    q(`SELECT u.id,u.username FROM blocked_users b JOIN users u ON u.id=b.blocked_user_id
      WHERE b.user_id=? ORDER BY u.username COLLATE NOCASE`, id)
  ]);
  return json({ connections: contacts.results, requests: requests.results, blocked: blocks.results });
}

async function changeConnection(q, db, path, body, me) {
  if (path === 'request') {
    const name = username(body.username);
    if (!usernamePattern.test(name)) return error('name_format', 400);
    const inserted = await q(`INSERT INTO connection_requests(id,sender_id,receiver_id)
      SELECT ?,?,u.id FROM users u WHERE u.username=? COLLATE NOCASE AND u.id<>?
      AND NOT EXISTS (SELECT 1 FROM connections WHERE user_id=? AND connected_user_id=u.id)
      AND NOT EXISTS (SELECT 1 FROM blocked_users WHERE (user_id=? AND blocked_user_id=u.id)
        OR (user_id=u.id AND blocked_user_id=?))
      ON CONFLICT DO NOTHING RETURNING id`, crypto.randomUUID(), me, name, me, me, me, me).first();
    return inserted ? json({ ok: true }) : error('request_unavailable', 409);
  }
  if (typeof body.id !== 'string' || !identifier.test(body.id)) return error('invalid', 400);
  if (path === 'respond') {
    if (typeof body.accept !== 'boolean') return error('invalid', 400);
    const args = [body.id, me];
    const pair = "min(sender_id,receiver_id)||':'||max(sender_id,receiver_id)";
    const statements = body.accept ? [
      q(`INSERT OR IGNORE INTO conversations(id) SELECT ${pair} FROM connection_requests WHERE ${pending}`, ...args),
      ...['sender_id', 'receiver_id'].map(column => q(`INSERT OR IGNORE INTO conversation_members(conversation_id,user_id)
        SELECT ${pair},${column} FROM connection_requests WHERE ${pending}`, ...args)),
      ...[['sender_id','receiver_id'], ['receiver_id','sender_id']].map(([a,b]) => q(
        `INSERT OR IGNORE INTO connections(user_id,connected_user_id)
         SELECT ${a},${b} FROM connection_requests WHERE ${pending}`, ...args))
    ] : [];
    statements.push(q(`UPDATE connection_requests SET status=?,responded_at=CURRENT_TIMESTAMP WHERE ${pending}`,
      body.accept ? 'accepted' : 'rejected', ...args));
    const results = await db.batch(statements);
    return results.at(-1).meta.changes ? json({ ok: true }) : error('not_found', 404);
  }
  if (path === 'cancel') {
    const row = await q(`UPDATE connection_requests SET status='cancelled',responded_at=CURRENT_TIMESTAMP
      WHERE id=? AND sender_id=? AND status='pending' RETURNING id`, body.id, me).first();
    return row ? json({ ok: true }) : error('not_found', 404);
  }
  const peer = body.id;
  if (peer === me) return error('invalid', 400);
  if (path === 'unblock') {
    await q('DELETE FROM blocked_users WHERE user_id=? AND blocked_user_id=?', me, peer).run();
    return json({ ok: true });
  }
  const statements = [
    q(`DELETE FROM connections WHERE (user_id=? AND connected_user_id=?) OR
      (user_id=? AND connected_user_id=?)`, me, peer, peer, me),
    q(`UPDATE connection_requests SET status='cancelled',responded_at=CURRENT_TIMESTAMP WHERE status='pending'
      AND ((sender_id=? AND receiver_id=?) OR (sender_id=? AND receiver_id=?))`, me, peer, peer, me)
  ];
  if (path === 'block') statements.unshift(q(`INSERT OR IGNORE INTO blocked_users(user_id,blocked_user_id)
    SELECT ?,id FROM users WHERE id=?`, me, peer));
  await db.batch(statements);
  return json({ ok: true });
}

async function messages(q, url, method, body, me, ctx, env) {
  const conversation = method === 'GET' ? url.searchParams.get('conversation') : body.conversation;
  if (typeof conversation !== 'string' || !/^[a-zA-Z0-9_:-]{3,201}$/.test(conversation)) return error('invalid', 400);
  if (method === 'GET') {
    const before = url.searchParams.get('before');
    const after = url.searchParams.get('after');
    const cursor = before ?? after;
    if ((before !== null && after !== null) || (cursor !== null && !/^[0-9]{1,15}$/.test(cursor))) {
      return error('invalid', 400);
    }
    const direction = after === null ? 'DESC' : 'ASC';
    const bound = cursor === null ? '' : `AND m.rowid ${before !== null ? '<' : '>'} ?`;
    const { results } = await q(`WITH access AS (${peerAccess})
      SELECT access.user_id AS peer,m.rowid AS cursor,m.id,m.sender_id AS sender,m.ciphertext AS text,
        m.created_at AS created FROM access LEFT JOIN messages m ON m.conversation_id=? ${bound}
      ORDER BY m.rowid ${direction} LIMIT 51`, conversation, me, conversation,
      ...(cursor === null ? [] : [Number(cursor)])).all();
    if (!results.length) return error('not_found', 404);
    const items = results.filter(row => row.id).map(({ peer, ...row }) => row);
    const more = items.length > 50;
    const page = items.slice(0, 50);
    return json({ messages: after === null ? page.reverse() : page, more });
  }
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text || text.length > 4000 || typeof body.id !== 'string' || !identifier.test(body.id)) return error('invalid', 400);
  const access = await q(peerAccess, conversation, me).first();
  if (!access) return error('not_found', 404);
  const saved = await q(`INSERT INTO messages(id,conversation_id,sender_id,ciphertext)
    SELECT ?,?,?,? WHERE EXISTS(${peerAccess}) ON CONFLICT(id) DO NOTHING
    RETURNING id`, body.id, conversation, me, text, conversation, me).first();
  if (!saved) {
    const prior = await q(`SELECT id FROM messages WHERE id=? AND conversation_id=? AND sender_id=?
      AND ciphertext=? AND EXISTS(${peerAccess})`, body.id, conversation, me, text, conversation, me).first();
    return prior ? json({ ok: true }) : error('not_found', 404);
  }
  if (configurePush(env)) ctx.waitUntil(notify(q, env, access.user_id, conversation, me)
    .catch(exception => console.error('Push delivery failed', exception.name)));
  return json({ ok: true }, 201);
}

async function route(request, env, ctx, url) {
  const path = url.pathname.slice(5);
  const method = request.method;
  const db = env.DB;
  const q = (sql, ...values) => db.prepare(sql).bind(...values);
  if (method === 'GET' && path === 'health') {
    await q('SELECT 1 FROM rate_limits LIMIT 1').first();
    return json({ ok: true, version: '0.2.0' });
  }
  const getRoutes = ['me', 'connections', 'messages', 'push'];
  const postRoutes = ['register', 'login', 'rename', 'logout', 'request', 'respond',
    'cancel', 'remove', 'block', 'unblock', 'messages', 'push'];
  if (![...getRoutes, ...postRoutes].includes(path)) return error('not_found', 404);
  if (!(method === 'GET' && getRoutes.includes(path) || method === 'POST' && postRoutes.includes(path))) {
    return error('method', 405);
  }
  if (method === 'POST' && request.headers.get('Origin') !== url.origin) return error('origin', 403);
  if (method === 'POST' && !/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) {
    return error('invalid', 415);
  }
  let body = {};
  if (method === 'POST') {
    try { body = await bodyOf(request); } catch { return error('invalid', 400); }
  }
  if (path === 'login' || path === 'register') return authenticate(q, path, body, request, ctx);
  const token = request.headers.get('Cookie')?.match(/(?:^|; *)__Host-calc_session=([a-f0-9]{64})(?:;|$)/)?.[1];
  if (!token) return error('auth', 401);
  const me = await q(`SELECT u.id,u.username,d.id AS device FROM devices d JOIN users u ON u.id=d.user_id
    WHERE d.token_hash=? AND d.revoked_at IS NULL AND d.created_at>datetime('now','-30 days')`, await hash(token)).first();
  if (!me) return error('auth', 401);
  if (path === 'logout') {
    await q('UPDATE devices SET revoked_at=CURRENT_TIMESTAMP WHERE id=?', me.device).run();
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
  }
  if (method === 'POST' && await limited(q, 'write:' + me.id, 60, 45)) return error('rate', 429);
  if (path === 'me') return json({ id: me.id, username: me.username });
  if (path === 'connections') return connections(q, db, me.id);
  if (path === 'messages') return messages(q, url, method, body, me.id, ctx, env);
  if (path === 'rename') {
    const name = username(body.username);
    if (!usernamePattern.test(name)) return error('name_format', 400);
    const renamed = await q('UPDATE OR IGNORE users SET username=? WHERE id=? RETURNING username', name, me.id).first();
    return renamed ? json(renamed) : error('name_taken', 409);
  }
  if (path === 'push') {
    const publicKey = configurePush(env);
    if (method === 'GET') {
      const row = await q('SELECT 1 FROM push_subscriptions WHERE device_id=? AND enabled=1', me.device).first();
      return json({ publicKey, enabled: Boolean(row) });
    }
    if (body.enabled === false) {
      await q('DELETE FROM push_subscriptions WHERE device_id=?', me.device).run();
      return json({ ok: true });
    }
    if (!publicKey) return error('push_config', 503);
    const { endpoint, keys } = body.subscription || {};
    if (body.enabled !== true || typeof endpoint !== 'string' || endpoint.length > 2048 ||
        !validEndpoint(endpoint) || !/^[A-Za-z0-9_-]{87}$/.test(keys?.p256dh || '') ||
        !/^[A-Za-z0-9_-]{22}$/.test(keys?.auth || '')) return error('invalid', 400);
    await db.batch([
      q('DELETE FROM push_subscriptions WHERE device_id=?', me.device),
      q(`INSERT INTO push_subscriptions(id,device_id,endpoint,p256dh,auth)
        VALUES(?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET
        device_id=excluded.device_id,p256dh=excluded.p256dh,auth=excluded.auth,enabled=1`,
        crypto.randomUUID(), me.device, endpoint, keys.p256dh, keys.auth)
    ]);
    return json({ ok: true });
  }
  return changeConnection(q, db, path, body, me.id);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await route(request, env, ctx, url);
    } catch (exception) {
      console.error('API failure', url.pathname, exception.name);
      return error('server', 500);
    }
  }
};
