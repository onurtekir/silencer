import { messageExtras } from './photos.js';
export const validConversation = value => typeof value === 'string' && /^[a-zA-Z0-9_:-]{3,201}$/.test(value);
export const adminCookie = (token, expires) =>
  `__Host-calc_admin=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${expires}`;
const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
export const adminToken = request => request.headers.get('Cookie')?.match(/(?:^|; *)__Host-calc_admin=([a-f0-9]{64})(?:;|$)/)?.[1];
const sessionHash = (hash, token, configured) => hash(token + '$' + configured);
export const isAdmin = async (q, hash, request, configured) => {
  const token = adminToken(request);
  return token && await q('SELECT 1 FROM admin_sessions WHERE token_hash=? AND expires>unixepoch()', await sessionHash(hash, token, configured)).first();
};

export async function adminRoute({ q, hash, equalHash, limited, json, error, request, env, path, body, url }) {
  const configured = env.ADMIN_PASSWORD;
  if (path === 'admin-login') {
    if (typeof configured !== 'string' || configured.length < 10 || configured.length > 256) return error('admin_config', 503);
    const ip = await hash(request.headers.get('CF-Connecting-IP') || 'local');
    if (await limited(q, 'admin-ip:' + ip, 900, 8)) return error('rate', 429);
    if (typeof body.password !== 'string' || body.password.length > 256 ||
        !equalHash(await hash(body.password), await hash(configured))) return error('credentials', 401);
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    const previous = adminToken(request);
    if (previous) await q('DELETE FROM admin_sessions WHERE token_hash=?', await sessionHash(hash, previous, configured)).run();
    await q('DELETE FROM admin_sessions WHERE expires<=unixepoch()').run();
    await q('INSERT INTO admin_sessions(token_hash,expires) VALUES (?,unixepoch()+1800)', await sessionHash(hash, token, configured)).run();
    return json({ ok:true }, 200, { 'Set-Cookie':adminCookie(token, 1800) });
  }
  if (!configured || !await isAdmin(q, hash, request, configured)) return error('admin_auth', 401);
  if (path === 'admin-logout') {
    await q('DELETE FROM admin_sessions WHERE token_hash=?', await sessionHash(hash, adminToken(request), configured)).run();
    return json({ ok:true }, 200, { 'Set-Cookie':adminCookie('', 0) });
  }
  if (path === 'admin-users') {
    const search = (url.searchParams.get('q') || '').trim();
    const after = url.searchParams.get('after') || '';
    if (search.length>32 || after.length>32) return error('invalid',400);
    const { results } = await q(`SELECT user_id AS id,username FROM account_names
      WHERE username COLLATE NOCASE>? AND instr(lower(username),lower(?))>0
      ORDER BY username COLLATE NOCASE LIMIT 51`,after,search).all();
    return json({ users:results.slice(0,50), more:results.length>50 });
  }
  if (path === 'admin-conversations') {
    const user = url.searchParams.get('user');
    const before = url.searchParams.get('before');
    if (!user || user.length>100 || before !== null && !/^[0-9]{1,15}$/.test(before)) return error('invalid',400);
    const { results } = await q(`WITH activity AS (
      SELECT mine.conversation_id AS id,target.username AS target, count(m.id) AS total,
        max(m.rowid) AS cursor,max(m.created_at) AS latestAt,
        count(CASE WHEN m.sender_id=other.user_id AND m.rowid>coalesce(r.read_cursor,0)
          AND NOT EXISTS(SELECT 1 FROM hidden_messages h WHERE h.message_id=m.id AND h.user_id=mine.user_id)
          THEN 1 END) AS unread
      FROM conversation_members mine
      JOIN conversation_members other ON other.conversation_id=mine.conversation_id AND other.user_id<>mine.user_id
      JOIN account_names target ON target.user_id=other.user_id
      JOIN messages m ON m.conversation_id=mine.conversation_id
        AND NOT EXISTS(SELECT 1 FROM deleted_messages d WHERE d.message_id=m.id)
      LEFT JOIN chat_receipts r ON r.conversation_id=mine.conversation_id AND r.user_id=mine.user_id
      WHERE mine.user_id=? GROUP BY mine.conversation_id,other.user_id
    ) SELECT * FROM activity WHERE cursor<? ORDER BY cursor DESC LIMIT 51`,
      user,Number(before ?? '999999999999999')).all();
    return json({ conversations:results.slice(0,50), more:results.length>50 });
  }
  const conversation = url.searchParams.get('conversation');
  const before = url.searchParams.get('before') || '999999999999999';
  if (!validConversation(conversation) || !/^[0-9]{1,15}$/.test(before)) return error('invalid', 400);
  if (!await q('SELECT 1 FROM conversations WHERE id=?', conversation).first()) return error('not_found', 404);
  await q('INSERT INTO admin_reads(id,conversation_id) VALUES (?,?)', crypto.randomUUID(), conversation).run();
  const { results } = await q(`SELECT m.rowid AS cursor,m.id,m.ciphertext AS text,m.created_at AS created,
     p.username, EXISTS(SELECT 1 FROM message_photos WHERE message_id=m.id) AS photo, ${messageExtras}
     FROM messages m JOIN account_names p ON p.user_id=m.sender_id
     WHERE m.conversation_id=? AND m.rowid<?
       AND NOT EXISTS(SELECT 1 FROM deleted_messages d WHERE d.message_id=m.id) ORDER BY m.rowid DESC LIMIT 51`, conversation, Number(before)).all();
  return json({ messages:results.slice(0,50).reverse(), more:results.length>50 });
}
