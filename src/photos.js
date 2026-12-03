const encode = new TextEncoder();
async function photoKey(env) {
  if (!/^[a-zA-Z0-9_-]{43}$/.test(env.PHOTO_KEY || '')) return null;
  const bytes = Uint8Array.from(atob(env.PHOTO_KEY.replaceAll('-','+').replaceAll('_','/')), c => c.charCodeAt(0));
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt','decrypt']);
}

export const messageExtras = `EXISTS(SELECT 1 FROM message_audio WHERE message_id=m.id) AS audio,
  (SELECT latitude FROM message_locations WHERE message_id=m.id) AS latitude,
  (SELECT longitude FROM message_locations WHERE message_id=m.id) AS longitude`;
const audioTypes = ['audio/webm','audio/mp4','audio/ogg'];

async function readMedia(request, mime) {
  const maxBytes = (mime === 'image/jpeg' ? 768 : 1280) * 1024;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const buffer = new Uint8Array(maxBytes);
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (size + value.length > maxBytes) { await reader.cancel(); return null; }
    buffer.set(value, size);
    size += value.length;
  }
  if (mime !== 'image/jpeg') {
    const match = (signature, offset = 0) => size > signature.length + offset &&
      signature.every((byte,index) => buffer[index + offset] === byte);
    const valid = mime === 'audio/webm' ? match([26,69,223,163]) :
      mime === 'audio/mp4' ? match([102,116,121,112],4) : match([79,103,103,83]);
    return valid ? buffer.subarray(0,size) : null;
  }
  return size >= 5 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255 &&
    buffer[size-2] === 255 && buffer[size-1] === 217 ? buffer.subarray(0,size) : null;
}

export async function photoRoute({ q, db, env, request, url, me, peerAccess, json, error, onMessage, admin, audio = false }) {
  const table = audio ? 'message_audio' : 'message_photos';
  const format = audio ? 'audio_format' : 'photo_format';
  const key = await photoKey(env);
  if (!key) return error('photo_config', 503);
  const id = url.searchParams.get('id');
  if (!id || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) return error('invalid', 400);
  if (request.method === 'GET') {
    const filter = admin ? '' : `AND EXISTS(${peerAccess.replace('mine.conversation_id=?','mine.conversation_id=m.conversation_id')}) AND NOT EXISTS(SELECT 1 FROM hidden_messages h WHERE h.message_id=m.id AND h.user_id=?)`;
    const row = await q(`SELECT m.conversation_id,p.iv,p.encrypted${audio ? `,p.mime` : ``} FROM ${table} p
      JOIN messages m ON m.id=p.message_id WHERE p.message_id=? ${filter}`, id, ...(admin ? [] : [me,me])).first();
    if (!row) return error('not_found', 404);
    if (admin) await q('INSERT INTO admin_reads(id,conversation_id) VALUES (?,?)',
      crypto.randomUUID(), row.conversation_id).run();
    const bytes = await crypto.subtle.decrypt({
      name:'AES-GCM', iv:new Uint8Array(row.iv), additionalData:encode.encode(id + '/' + row.conversation_id)
    }, key, new Uint8Array(row.encrypted));
    const headers = { 'Content-Type':audio ? row.mime : 'image/jpeg', 'Cache-Control':'no-store',
      'X-Content-Type-Options':'nosniff', 'Cross-Origin-Resource-Policy':'same-origin' };
    if (audio) {
      headers['Accept-Ranges'] = 'bytes';
      const range = request.headers.get('Range');
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        const size = bytes.byteLength;
        const start = match?.[1] ? Number(match[1]) : Math.max(0,size-Number(match?.[2]));
        const end = match?.[1] && match[2] ? Math.min(size-1,Number(match[2])) : size-1;
        if (!match || !Number.isSafeInteger(start) || start>end) {
          headers['Content-Range'] = `bytes */${size}`;
          return new Response(null,{status:416,headers});
        }
        headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
        return new Response(bytes.slice(start,end+1),{status:206,headers});
      }
    }
    return new Response(bytes,{headers});
  }
  const sender = url.searchParams.get('sender');
  if (sender !== null && sender !== me) return error('auth',403);
  const conversation = url.searchParams.get('conversation');
  const mime = request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (!conversation || !/^[a-zA-Z0-9_:-]{3,201}$/.test(conversation) ||
      (audio ? !audioTypes.includes(mime) : mime !== 'image/jpeg')) return error('invalid', 400);
  const access = await q(peerAccess, conversation, me).first();
  if (!access) return error('not_found', 404);
  const bytes = await readMedia(request,mime);
  if (!bytes) return error(format, 400);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({
    name:'AES-GCM', iv, additionalData:encode.encode(id + '/' + conversation)
  }, key, bytes);
  const [message, photo] = await db.batch([
    q(`INSERT INTO messages(id,conversation_id,sender_id,ciphertext)
      SELECT ?,?,?,''
      WHERE EXISTS(${peerAccess}) ON CONFLICT(id) DO NOTHING`, id, conversation, me, conversation, me),
    q(`INSERT INTO ${table}(message_id,iv,encrypted${audio ? ',mime' : ''})
      SELECT id,?,?${audio ? ',?' : ''} FROM messages WHERE id=? AND conversation_id=? AND sender_id=? AND ciphertext=''
      AND NOT EXISTS(SELECT 1 FROM deleted_messages WHERE message_id=messages.id)
      AND NOT EXISTS(SELECT 1 FROM ${audio ? 'message_photos' : 'message_audio'} WHERE message_id=messages.id)
      AND NOT EXISTS(SELECT 1 FROM message_locations WHERE message_id=messages.id)
      AND EXISTS(${peerAccess}) ON CONFLICT(message_id) DO NOTHING`, iv.buffer, encrypted, ...(audio ? [mime] : []), id, conversation, me, conversation, me)
  ]);
  if (photo.meta.changes) {
    onMessage(id);
    return json({ ok:true }, 201);
  }
  if (!message.meta.changes && await q(`SELECT 1 FROM ${table} p JOIN messages m ON m.id=p.message_id
    WHERE p.message_id=? AND m.conversation_id=? AND m.sender_id=? AND EXISTS(${peerAccess})`,
    id, conversation, me, conversation, me).first()) return json({ ok:true });
  return error('not_found', 404);
}
