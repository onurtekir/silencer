export const groupCode = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{6,64}$/.test(value.trim())
  ? value.trim().toLowerCase() : null;
export const validConversation = value => typeof value === 'string' && /^[a-zA-Z0-9_:-]{3,201}$/.test(value);

export async function groupFor(q, hash, value) {
  const code = groupCode(value);
  if (!code) return null;
  return q('SELECT id,label FROM user_groups WHERE code_hash=?', await hash(code)).first();
}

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
  if (path === 'admin-groups' && request.method === 'GET') {
    const { results } = await q(`WITH group_chats AS (
        SELECT cm.conversation_id,min(p.group_id) AS group_id
        FROM conversation_members cm JOIN group_profiles p ON p.user_id=cm.user_id
        GROUP BY cm.conversation_id
        HAVING count(*)=2 AND min(p.group_id)=max(p.group_id)
      ), activity AS (
        SELECT gc.group_id,count(DISTINCT gc.conversation_id) AS chats,
          count(m.id) AS recent_messages
        FROM group_chats gc LEFT JOIN messages m
          ON m.conversation_id=gc.conversation_id AND m.created_at>=datetime('now','-24 hours')
        GROUP BY gc.group_id
      )
      SELECT g.id,g.label,g.code_hash IS NOT NULL AS active,
        (SELECT count(*) FROM group_profiles WHERE group_id=g.id) AS members,
        coalesce(a.chats,0) AS chats,coalesce(a.recent_messages,0) AS recentMessages
      FROM user_groups g LEFT JOIN activity a ON a.group_id=g.id
      ORDER BY g.created_at DESC,g.id`).all();
    return json({ groups:results });
  }
  if (path === 'admin-groups') {
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    const code = groupCode(body.code);
    if (!code || !label || label.length > 80) return error('group_format', 400);
    const codeHash = await hash(code);
    const group = body.legacy === true
      ? await q(`UPDATE OR IGNORE user_groups SET label=?,code_hash=? WHERE id='legacy' AND code_hash IS NULL RETURNING id`,
        label, codeHash).first()
      : await q('INSERT OR IGNORE INTO user_groups(id,label,code_hash) VALUES(?,?,?) RETURNING id',
        crypto.randomUUID(), label, codeHash).first();
    return group ? json(group, 201) : error('group_taken', 409);
  }
  if (path === 'admin-conversations') {
    const group = url.searchParams.get('group');
    const before = url.searchParams.get('before') || 'z';
    if (!group || group.length > 40 || before.length > 201) return error('invalid', 400);
    const { results } = await q(`SELECT c.id,group_concat(p.username,' · ') AS names,
      (SELECT max(m.created_at) FROM messages m WHERE m.conversation_id=c.id) AS latestAt
      FROM conversations c
      JOIN conversation_members cm ON cm.conversation_id=c.id
      JOIN group_profiles p ON p.user_id=cm.user_id
      WHERE c.id<? GROUP BY c.id HAVING count(*)=2 AND min(p.group_id)=? AND max(p.group_id)=?
      ORDER BY c.id DESC LIMIT 51`, before, group, group).all();
    return json({ conversations:results.slice(0,50), more:results.length>50 });
  }
  const conversation = url.searchParams.get('conversation');
  const before = url.searchParams.get('before') || '999999999999999';
  if (!validConversation(conversation) || !/^[0-9]{1,15}$/.test(before)) return error('invalid', 400);
  if (!await q('SELECT 1 FROM conversations WHERE id=?', conversation).first()) return error('not_found', 404);
  await q('INSERT INTO admin_reads(id,conversation_id) VALUES (?,?)', crypto.randomUUID(), conversation).run();
  const { results } = await q(`SELECT m.rowid AS cursor,m.id,m.ciphertext AS text,m.created_at AS created,
     p.username, EXISTS(SELECT 1 FROM message_photos WHERE message_id=m.id) AS photo
     FROM messages m JOIN group_profiles p ON p.user_id=m.sender_id
     WHERE m.conversation_id=? AND m.rowid<? ORDER BY m.rowid DESC LIMIT 51`, conversation, Number(before)).all();
  return json({ messages:results.slice(0,50).reverse(), more:results.length>50 });
}
