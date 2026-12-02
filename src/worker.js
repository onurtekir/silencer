import { adminRoute, isAdmin, validConversation } from './admin.js';
import { photoRoute, messageExtras } from './photos.js';
import { configurePush, drainPush, maintainPush, queuePushTest, validEndpoint } from './push.js';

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

const userToken = request => request.headers.get('Cookie')?.match(/(?:^|; *)__Host-calc_session=([a-f0-9]{64})(?:;|$)/)?.[1];

async function authenticate(q, db, path, body, request, ctx) {
  const name = username(body.username);
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  if (await limited(q, 'auth:' + await hash(ip), 900, 25)) return error('rate', 429);
  if (Math.random() < 0.02) ctx.waitUntil(q(
    'DELETE FROM rate_limits WHERE expires < unixepoch() - 86400').run().catch(() => {}));
  const password = body.password;
  if (!usernamePattern.test(name) || typeof password !== 'string' ||
      password.length === 0 || password.length > 128) return error('credentials_format', 400);
  let user;
  if (path === 'register') {
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    const passwordHash = salt + ':' + await derive(password, salt, 100000);
    const id = crypto.randomUUID();
    const statements = await db.batch([
      q(`INSERT INTO users(id,username,password_hash) SELECT ?,?,? WHERE NOT EXISTS
        (SELECT 1 FROM account_names WHERE username=?)`, id, '~' + id, passwordHash, name),
      q(`INSERT INTO account_names(user_id,username) SELECT id,? FROM users WHERE id=?`, name, id)
    ]);
    if (!statements[1].meta.changes) return error('name_taken', 409);
    user = { id, username:name };
  } else {
    if (await limited(q, 'login:' + await hash(name.toLowerCase()), 900, 12)) return error('rate', 429);
    user = await q(`SELECT u.id,p.username,u.password_hash FROM account_names p JOIN users u ON u.id=p.user_id
      WHERE p.username=?`, name).first();
    const [salt, expected] = user?.password_hash.split(':') ?? ['unknown-user', '0'.repeat(64)];
    const actual = await derive(password, salt, 100000);
    if (!equalHash(actual, expected || '') || !user) return error('credentials', 401);
  }
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const device = crypto.randomUUID();
  const tokenHash = await hash(token);
  const previous = userToken(request);
  const sessions = [q('INSERT INTO devices(id,user_id,token_hash) VALUES(?,?,?)', device, user.id, tokenHash)];
  if (previous) {
    const previousHash = await hash(previous);
    sessions.push(
      q(`UPDATE push_subscriptions SET device_id=? WHERE device_id IN
        (SELECT id FROM devices WHERE token_hash=? AND user_id=?)`, device, previousHash, user.id),
      q('UPDATE devices SET revoked_at=CURRENT_TIMESTAMP WHERE token_hash=?', previousHash)
    );
  }
  await db.batch(sessions);
  const profile = await q('SELECT display_name AS displayName FROM account_display_names WHERE user_id=?',user.id).first();
  return json({ id:user.id, username:user.username, displayName:profile?.displayName ?? null }, 200, {
    'Set-Cookie': sessionCookie(token, SESSION_DAYS * 86400)
  });
}

const pending = "id=? AND receiver_id=? AND status='pending'";
const visibleMessage = `NOT EXISTS (SELECT 1 FROM deleted_messages d WHERE d.message_id=m.id)
  AND NOT EXISTS (SELECT 1 FROM hidden_messages h WHERE h.message_id=m.id AND h.user_id=?)`;
const peerAccess = `SELECT other.user_id FROM conversation_members mine
  JOIN conversation_members other ON other.conversation_id=mine.conversation_id AND other.user_id<>mine.user_id
  JOIN connections c ON c.user_id=mine.user_id AND c.connected_user_id=other.user_id
  WHERE mine.conversation_id=? AND mine.user_id=?
  AND NOT EXISTS (SELECT 1 FROM blocked_users b WHERE
    (b.user_id=mine.user_id AND b.blocked_user_id=other.user_id) OR
    (b.user_id=other.user_id AND b.blocked_user_id=mine.user_id))`;

async function connections(q, db, id) {
  const [, contacts, requests, blocks] = await db.batch([
    q(`INSERT INTO chat_receipts(conversation_id,user_id,delivered)
      SELECT m.conversation_id,?,max(m.rowid) FROM connections c
      JOIN account_names u ON u.user_id=c.connected_user_id
      JOIN messages m ON m.conversation_id=min(c.user_id,c.connected_user_id)||':'||max(c.user_id,c.connected_user_id)
        AND m.sender_id=c.connected_user_id
      LEFT JOIN chat_receipts r ON r.conversation_id=m.conversation_id AND r.user_id=c.user_id
      WHERE c.user_id=? AND m.rowid>coalesce(r.delivered,0)
      GROUP BY m.conversation_id
      ON CONFLICT(conversation_id,user_id) DO UPDATE SET delivered=max(delivered,excluded.delivered)`, id,id),
    q(`SELECT u.user_id AS id,u.username, min(c.user_id,c.connected_user_id)||':'||max(c.user_id,c.connected_user_id)
      AS conversation, m.created_at AS latestAt, m.ciphertext AS preview,
      EXISTS(SELECT 1 FROM message_photos WHERE message_id=m.id) AS photo, ${messageExtras},
      EXISTS(SELECT 1 FROM messages n WHERE n.conversation_id=r.conversation_id AND n.sender_id=u.user_id
        AND n.rowid>r.read_cursor AND NOT EXISTS(SELECT 1 FROM deleted_messages d WHERE d.message_id=n.id)
        AND NOT EXISTS(SELECT 1 FROM hidden_messages h WHERE h.message_id=n.id AND h.user_id=c.user_id)) AS unread
      FROM connections c
      LEFT JOIN chat_receipts r ON r.conversation_id=min(c.user_id,c.connected_user_id)||':'||max(c.user_id,c.connected_user_id)
        AND r.user_id=c.user_id
      LEFT JOIN messages m ON m.rowid=(SELECT max(latest.rowid) FROM messages latest
        WHERE latest.conversation_id=min(c.user_id,c.connected_user_id)||':'||max(c.user_id,c.connected_user_id)
        AND NOT EXISTS(SELECT 1 FROM deleted_messages d WHERE d.message_id=latest.id)
        AND NOT EXISTS(SELECT 1 FROM hidden_messages h WHERE h.message_id=latest.id AND h.user_id=c.user_id))
      JOIN account_names u ON u.user_id=c.connected_user_id
      WHERE c.user_id=? ORDER BY m.rowid DESC,u.username COLLATE NOCASE`, id),
    q(`SELECT r.id,u.user_id AS peer,u.username,r.receiver_id=? AS incoming FROM connection_requests r
      JOIN account_names u ON u.user_id=CASE WHEN r.sender_id=? THEN r.receiver_id ELSE r.sender_id END
      WHERE (r.sender_id=? OR r.receiver_id=?) AND r.status='pending' ORDER BY r.created_at DESC`, id,id,id,id),
    q(`SELECT u.user_id AS id,u.username FROM blocked_users b JOIN account_names u ON u.user_id=b.blocked_user_id
      WHERE b.user_id=? ORDER BY u.username COLLATE NOCASE`, id)
  ]);
  return json({ connections: contacts.results, requests: requests.results, blocked: blocks.results });
}

async function changeConnection(q, db, path, body, me) {
  if (path === 'request') {
    const name = username(body.username);
    if (!usernamePattern.test(name)) return error('name_format', 400);
    const inserted = await q(`INSERT INTO connection_requests(id,sender_id,receiver_id)
      SELECT ?,?,u.user_id FROM account_names u WHERE u.username=? AND u.user_id<>?
      AND NOT EXISTS (SELECT 1 FROM connections WHERE user_id=? AND connected_user_id=u.user_id)
      AND NOT EXISTS (SELECT 1 FROM blocked_users WHERE (user_id=? AND blocked_user_id=u.user_id)
        OR (user_id=u.user_id AND blocked_user_id=?))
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
  if (!await q('SELECT 1 FROM account_names WHERE user_id=?', peer).first()) {
    return error('not_found', 404);
  }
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

const searchLetters = { İ:'i', ı:'i', Ş:'ş', Ğ:'ğ', Ü:'ü', Ö:'ö', Ç:'ç' };
const searchableMessage = Object.entries(searchLetters).reduce((sql,[from,to]) =>
  `replace(${sql},'${from}','${to}')`, 'lower(m.ciphertext)');

async function searchMessages(q, url, me) {
  const conversation = url.searchParams.get('conversation');
  const term = url.searchParams.get('q')?.trim();
  const around = url.searchParams.get('around');
  const before = url.searchParams.get('before');
  const validCursor = value => /^[1-9][0-9]{0,14}$/.test(value || '');
  if (!validConversation(conversation) ||
      (around !== null ? !validCursor(around) || before !== null || term !== undefined
        : !term || term.length > 120 || before !== null && !validCursor(before))) return error('invalid',400);

  if (around !== null) {
    const cursor = Number(around);
    const { results } = await q(`WITH access AS (${peerAccess}), target AS (
      SELECT rowid FROM messages m WHERE conversation_id=? AND rowid=? AND ${visibleMessage}
    ), nearby AS (
      SELECT rowid FROM (SELECT rowid FROM messages m WHERE conversation_id=? AND rowid<=? AND ${visibleMessage} ORDER BY rowid DESC LIMIT 6)
      UNION ALL
      SELECT rowid FROM (SELECT rowid FROM messages m WHERE conversation_id=? AND rowid>? AND ${visibleMessage} ORDER BY rowid ASC LIMIT 5)
    )
    SELECT m.rowid AS cursor,m.id,m.sender_id AS sender,m.ciphertext AS text,m.created_at AS created,
      EXISTS(SELECT 1 FROM message_photos WHERE message_id=m.id) AS photo, ${messageExtras}
    FROM access CROSS JOIN target CROSS JOIN nearby JOIN messages m ON m.rowid=nearby.rowid
    ORDER BY m.rowid`, conversation, me, conversation, cursor, me, conversation, cursor, me, conversation, cursor, me).all();
    return results.length ? json({ messages:results }) : error('not_found',404);
  }

  const normalized = term.replace(/[İıŞĞÜÖÇ]/g,char => searchLetters[char]).toLowerCase();
  const { results } = await q(`WITH access AS (${peerAccess})
    SELECT m.rowid AS cursor,m.id,m.sender_id AS sender,m.ciphertext AS text,m.created_at AS created
    FROM access LEFT JOIN messages m ON m.conversation_id=? AND m.rowid<?
      AND ${visibleMessage} AND instr(${searchableMessage},?)>0
    ORDER BY m.rowid DESC LIMIT 26`, conversation,me,conversation,Number(before ?? '999999999999999'),me,normalized).all();
  if (!results.length) return error('not_found',404);
  const matches = results.filter(row => row.id);
  return json({ messages:matches.slice(0,25), more:matches.length>25 });
}

async function messages(q, db, url, method, body, me, onMessage) {
  const conversation = method === 'GET' ? url.searchParams.get('conversation') : body.conversation;
  if (!validConversation(conversation)) return error('invalid', 400);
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
        m.created_at AS created, EXISTS(SELECT 1 FROM message_photos WHERE message_id=m.id) AS photo, ${messageExtras},
        (SELECT MAX(d.last_seen) FROM devices d WHERE d.user_id=access.user_id) AS lastSeen,
        COALESCE(receipt.delivered,0) AS delivered, COALESCE(receipt.read_cursor,0) AS readCursor,
        COALESCE(peer_state.typing_until>unixepoch(),0) AS typing,
        COALESCE(peer_state.mute='public',0) AS peerMuted, COALESCE(my_state.mute,'off') AS mute
      FROM access
      LEFT JOIN chat_preferences peer_state ON peer_state.conversation_id=? AND peer_state.user_id=access.user_id
      LEFT JOIN chat_preferences my_state ON my_state.conversation_id=? AND my_state.user_id=?
      LEFT JOIN chat_receipts receipt ON receipt.conversation_id=? AND receipt.user_id=access.user_id
      LEFT JOIN messages m ON m.conversation_id=? AND ${visibleMessage} ${bound}
      ORDER BY m.rowid ${direction} LIMIT 51`, conversation, me, conversation, conversation, me, conversation, conversation, me,
      ...(cursor === null ? [] : [Number(cursor)])).all();
    if (!results.length) return error('not_found', 404);
    const { lastSeen, typing, peerMuted, mute, delivered, readCursor } = results[0];
    const items = results.filter(row => row.id).map(({ peer, lastSeen, typing, peerMuted, mute, delivered, readCursor, ...row }) => row);
    const more = items.length > 50;
    const page = items.slice(0, 50);
    const removed = after === null ? [] : (await q(`SELECT d.message_id AS id FROM deleted_messages d
      JOIN messages m ON m.id=d.message_id WHERE m.conversation_id=? AND EXISTS(${peerAccess})
      UNION SELECT h.message_id AS id FROM hidden_messages h JOIN messages m ON m.id=h.message_id
      WHERE m.conversation_id=? AND h.user_id=? AND EXISTS(${peerAccess})`,
      conversation,conversation,me,conversation,me,conversation,me).all()).results.map(row => row.id);
    return json({ messages: after === null ? page.reverse() : page, removed, more, state:{ lastSeen, typing, peerMuted, mute, delivered, readCursor } });
  }
  if (body.location !== undefined) {
    const { latitude, longitude } = body.location || {};
    if (typeof body.id !== 'string' || !identifier.test(body.id) ||
        !Number.isFinite(latitude) || Math.abs(latitude)>90 ||
        !Number.isFinite(longitude) || Math.abs(longitude)>180) return error('invalid',400);
    const [message,location] = await db.batch([
      q(`INSERT INTO messages(id,conversation_id,sender_id,ciphertext)
        SELECT ?,?,?,''
        WHERE EXISTS(${peerAccess}) ON CONFLICT(id) DO NOTHING`,body.id,conversation,me,conversation,me),
      q(`INSERT INTO message_locations(message_id,latitude,longitude)
        SELECT id,?,? FROM messages WHERE id=? AND conversation_id=? AND sender_id=? AND ciphertext=''
        AND NOT EXISTS(SELECT 1 FROM message_photos WHERE message_id=messages.id)
        AND NOT EXISTS(SELECT 1 FROM message_audio WHERE message_id=messages.id)
        AND NOT EXISTS(SELECT 1 FROM deleted_messages WHERE message_id=messages.id)
        AND EXISTS(${peerAccess}) ON CONFLICT DO NOTHING`,latitude,longitude,body.id,conversation,me,conversation,me)
    ]);
    if (location.meta.changes) { onMessage(body.id); return json({ok:true},201); }
    if (!message.meta.changes && await q(`SELECT 1 FROM message_locations l JOIN messages m ON m.id=l.message_id
      WHERE l.message_id=? AND m.conversation_id=? AND m.sender_id=? AND l.latitude=? AND l.longitude=?
      AND EXISTS(${peerAccess})`,body.id,conversation,me,latitude,longitude,conversation,me).first()) return json({ok:true});
    return error('not_found',404);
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
      AND ciphertext=? AND NOT EXISTS(SELECT 1 FROM deleted_messages WHERE message_id=messages.id) AND EXISTS(${peerAccess})`, body.id, conversation, me, text, conversation, me).first();
    return prior ? json({ ok: true }) : error('not_found', 404);
  }
  onMessage(body.id);
  return json({ ok: true }, 201);
}

async function route(request, env, ctx, url) {
  const path = url.pathname.slice(5);
  const method = request.method;
  const db = env.DB;
  const q = (sql, ...values) => db.prepare(sql).bind(...values);
  if (method === 'GET' && path === 'health') {
    await q('SELECT 1 FROM account_names LIMIT 1').first();
    return json({ ok: true, version: '0.3.0' });
  }
  const getRoutes = ['me', 'connections', 'messages', 'message-search', 'read-times', 'push', 'search', 'photo', 'audio',
    'admin-users', 'admin-conversations', 'admin-messages', 'admin-photo', 'admin-audio'];
  const postRoutes = ['register', 'login', 'rename', 'display-name', 'logout', 'request', 'respond',
    'cancel', 'remove', 'block', 'unblock', 'messages', 'receipt', 'push', 'typing', 'mute', 'photo', 'audio', 'admin-login', 'admin-logout', 'delete-message'];
  if (![...getRoutes, ...postRoutes].includes(path)) return error('not_found', 404);
  if (!(method === 'GET' && getRoutes.includes(path) || method === 'POST' && postRoutes.includes(path))) {
    return error('method', 405);
  }
  if (method === 'POST' && request.headers.get('Origin') !== url.origin) return error('origin', 403);
  if (method === 'POST' && !['photo','audio'].includes(path) && !/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) {
    return error('invalid', 415);
  }
  let body = {};
  if (method === 'POST' && !['photo','audio'].includes(path)) {
    try { body = await bodyOf(request); } catch { return error('invalid', 400); }
  }
  const onMessage = message => {
    if (configurePush(env)) ctx.waitUntil(drainPush(q,env,{ message,origin:url.origin })
      .catch(exception => console.error('Push delivery failed', exception.name)));
  };
  const photoContext = { q, db, env, request, url, peerAccess, json, error, onMessage };
  if (path === 'admin-photo' || path === 'admin-audio') {
    if (!env.ADMIN_PASSWORD || !await isAdmin(q, hash, request, env.ADMIN_PASSWORD)) return error('admin_auth', 401);
    return photoRoute({ ...photoContext, admin:true, audio:path === 'admin-audio' });
  }
  if (path.startsWith('admin-')) return adminRoute({ q, hash, equalHash, limited, json, error, request, env, path, body, url });
  if (path === 'login' || path === 'register') return authenticate(q,db,path,body,request,ctx);
  const token = userToken(request);
  if (!token) return error('auth', 401);
  const me = await q(`SELECT u.user_id AS id,u.username,d.id AS device,d.last_seen,profile.display_name AS displayName
    FROM devices d JOIN account_names u ON u.user_id=d.user_id
    LEFT JOIN account_display_names profile ON profile.user_id=u.user_id
    WHERE d.token_hash=? AND d.revoked_at IS NULL AND d.created_at>datetime('now','-30 days')`, await hash(token)).first();
  if (!me) return error('auth', 401);
  if (path === 'logout') {
    await q('UPDATE devices SET revoked_at=CURRENT_TIMESTAMP WHERE id=?', me.device).run();
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
  }
  if (method === 'POST' && await limited(q, 'write:' + me.id, 60, 45)) return error('rate', 429);
  if (['me','connections','messages'].includes(path) &&
      (!me.last_seen || Date.now() - Date.parse(me.last_seen.replace(' ','T') + 'Z') > 30000)) {
    await q('UPDATE devices SET last_seen=CURRENT_TIMESTAMP WHERE id=?', me.device).run();
  }
  if (path === 'me') return json({ id:me.id, username:me.username, displayName:me.displayName });
  if (path === 'connections') return connections(q, db, me.id);
  if (path === 'messages') return messages(q, db, url, method, body, me.id, onMessage);
  if (path === 'message-search') {
    if (await limited(q, 'message-search:' + me.id, 60, 30)) return error('rate',429);
    return searchMessages(q,url,me.id);
  }
  if (path === 'read-times') {
    const conversation = url.searchParams.get('conversation');
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    if (!validConversation(conversation) || !/^[0-9]{1,15}$/.test(from || '') ||
        !/^[0-9]{1,15}$/.test(to || '') || Number(from)>Number(to)) return error('invalid', 400);
    const { results } = await q(`WITH peer AS (${peerAccess})
      SELECT event.through_cursor AS through, event.after_cursor AS after, event.read_at AS readAt
      FROM peer LEFT JOIN chat_read_events event ON event.conversation_id=? AND event.user_id=peer.user_id
        AND event.through_cursor>=? AND event.after_cursor<?
      ORDER BY event.through_cursor`, conversation, me.id, conversation, Number(from), Number(to)).all();
    if (!results.length) return error('not_found', 404);
    return json({ ranges:results.filter(row => row.readAt) });
  }
  if (path === 'delete-message') {
    const { id, conversation, mode } = body;
    if (typeof id !== 'string' || !identifier.test(id) || !validConversation(conversation) ||
        !['self','everyone'].includes(mode)) return error('invalid',400);
    const access = `SELECT m.id FROM messages m WHERE m.id=? AND m.conversation_id=? AND EXISTS(${peerAccess})`;
    const parameters = [id,conversation,conversation,me.id];
    if (mode === 'everyone') {
      const owned = await q(`${access} AND m.sender_id=?`,...parameters,me.id).first();
      if (!owned) return error('not_found',404);
      await q(`INSERT OR IGNORE INTO deleted_messages(message_id) ${access} AND m.sender_id=?`,
        ...parameters,me.id).run();
    } else {
      if (!await q(access,...parameters).first()) return error('not_found',404);
      await q(`INSERT OR IGNORE INTO hidden_messages(message_id,user_id) SELECT item.id,? FROM (${access}) item`,
        me.id,...parameters).run();
    }
    return json({ok:true});
  }
  if (path === 'receipt') {
    const { conversation, cursor, read } = body;
    if (!validConversation(conversation) || !Number.isSafeInteger(cursor) || cursor < 1 || typeof read !== 'boolean') {
      return error('invalid', 400);
    }
    const saved = await q(`INSERT INTO chat_receipts(conversation_id,user_id,delivered,read_cursor)
      SELECT ?,?,m.rowid,CASE WHEN ? THEN m.rowid ELSE 0 END FROM messages m
      JOIN (${peerAccess}) peer ON peer.user_id=m.sender_id
      WHERE m.conversation_id=? AND m.rowid=? AND ${visibleMessage}
      ON CONFLICT(conversation_id,user_id) DO UPDATE SET delivered=max(delivered,excluded.delivered),
        read_cursor=max(read_cursor,excluded.read_cursor) RETURNING delivered`,
      conversation, me.id, Number(read), conversation, me.id, conversation, cursor, me.id).first();
    return saved ? json({ ok:true }) : error('not_found', 404);
  }
  if (path === 'photo' || path === 'audio') return photoRoute({ ...photoContext, me:me.id, audio:path === 'audio' });
  if (path === 'search') {
    if (await limited(q,'user-search:' + me.id,60,30)) return error('rate',429);
    const term = username(url.searchParams.get('q'));
    if (term.length < 2 || !/^[a-zA-Z0-9_.-]{2,32}$/.test(term)) return error('name_format', 400);
    const { results } = await q(`SELECT username FROM account_names p WHERE user_id<>?
      AND username LIKE ? ESCAPE '!' AND NOT EXISTS (SELECT 1 FROM blocked_users b
      WHERE (b.user_id=? AND b.blocked_user_id=p.user_id) OR (b.user_id=p.user_id AND b.blocked_user_id=?))
      ORDER BY username LIMIT 20`, me.id, term.replaceAll('_','!_') + '%', me.id, me.id).all();
    return json({ users:results });
  }
  if (path === 'typing' || path === 'mute') {
    const { conversation } = body;
    if (!validConversation(conversation) || (path === 'typing' && typeof body.active !== 'boolean') ||
      (path === 'mute' && !['off','public','private'].includes(body.mode))) return error('invalid', 400);
    const saved = path === 'mute'
      ? await q(`INSERT INTO chat_preferences(conversation_id,user_id,mute)
          SELECT ?,?,? WHERE EXISTS(${peerAccess})
          ON CONFLICT(conversation_id,user_id) DO UPDATE SET mute=excluded.mute RETURNING mute`,
        conversation, me.id, body.mode, conversation, me.id).first()
      : await q(`INSERT INTO chat_preferences(conversation_id,user_id,typing_until)
          SELECT ?,?,CASE WHEN ? THEN unixepoch()+7 ELSE 0 END WHERE EXISTS(${peerAccess})
          ON CONFLICT(conversation_id,user_id) DO UPDATE SET typing_until=excluded.typing_until RETURNING typing_until`,
        conversation, me.id, Number(body.active), conversation, me.id).first();
    return saved ? json({ ok:true }) : error('not_found', 404);
  }
  if (path === 'display-name') {
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : null;
    if (displayName === null || displayName.length>80 || /[\u0000-\u001f\u007f]/.test(displayName)) return error('invalid',400);
    await q(`INSERT INTO account_display_names(user_id,display_name) VALUES (?,?)
      ON CONFLICT(user_id) DO UPDATE SET display_name=excluded.display_name`,me.id,displayName).run();
    return json({displayName});
  }
  if (path === 'rename') {
    const name = username(body.username);
    if (!usernamePattern.test(name)) return error('name_format', 400);
    const renamed = await q('UPDATE OR IGNORE account_names SET username=? WHERE user_id=? RETURNING username', name, me.id).first();
    return renamed ? json(renamed) : error('name_taken', 409);
  }
  if (path === 'push') {
    const publicKey = configurePush(env);
    if (method === 'GET') {
      const row = await q('SELECT 1 FROM push_subscriptions WHERE device_id=? AND enabled=1', me.device).first();
      const delivery = await q(`SELECT state,provider_status AS providerStatus,attempts FROM push_outbox
        WHERE device_id=? AND recipient_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1`,me.device,me.id).first();
      return json({ publicKey, enabled:Boolean(row), delivery });
    }
    if (body.test === true) {
      if (!publicKey) return error('push_config',503);
      if (await limited(q,'push-test:' + me.device,60,2)) return error('rate',429);
      const test = crypto.randomUUID();
      if (!await queuePushTest(q,test,me.device,me.id,url.origin)) return error('push_unavailable',409);
      ctx.waitUntil(new Promise(resolve => setTimeout(resolve,6000))
        .then(() => drainPush(q,env,{ test }))
        .catch(failure => console.error('Push test failed',failure.name)));
      return json({ ok:true },202);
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
    if (body.restore === true) {
      const restored = await q(`UPDATE push_subscriptions SET device_id=? WHERE endpoint=?
        AND p256dh=? AND auth=? AND enabled=1 AND device_id IN
          (SELECT id FROM devices WHERE user_id=? AND (id=? OR revoked_at IS NOT NULL OR created_at<=datetime('now','-30 days')))
        RETURNING id`, me.device, endpoint, keys.p256dh, keys.auth, me.id, me.device).first();
      return json({ ok:true, restored:Boolean(restored) });
    }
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
  async scheduled(_event, env) {
    await maintainPush((sql,...values) => env.DB.prepare(sql).bind(...values),env);
  },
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
