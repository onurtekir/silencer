const base64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const encode = value => base64url(new TextEncoder().encode(JSON.stringify(value)));
const decode = value => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));

export function validEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash &&
      ((url.hostname === 'fcm.googleapis.com' && url.pathname.startsWith('/fcm/send/')) ||
       (url.hostname.endsWith('.push.apple.com') && url.pathname.length > 1) ||
       (url.hostname === 'updates.push.services.mozilla.com' && url.pathname.startsWith('/wpush/')));
  } catch {
    return false;
  }
}

export function configurePush(env) {
  return /^[A-Za-z0-9_-]{87}$/.test(env.VAPID_PUBLIC_KEY || '') &&
    /^[A-Za-z0-9_-]{43}$/.test(env.VAPID_PRIVATE_KEY || '') &&
    /^(mailto:|https:\/\/).+/.test(env.VAPID_SUBJECT || '') ? env.VAPID_PUBLIC_KEY : null;
}

const encoder = new TextEncoder();
const recentTokens = new Map();

function joinBytes(...parts) {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part,offset);
    offset += part.length;
  }
  return bytes;
}

// RFC 8291 Web Push payload encryption using a fresh ECDH key and salt per device.
export async function encryptPush(subscription, origin) {
  const receiver = decode(subscription.p256dh);
  const receiverKey = await crypto.subtle.importKey('raw', receiver,
    { name:'ECDH', namedCurve:'P-256' }, false, []);
  const ephemeral = await crypto.subtle.generateKey({ name:'ECDH', namedCurve:'P-256' }, true, ['deriveBits']);
  const sender = new Uint8Array(await crypto.subtle.exportKey('raw',ephemeral.publicKey));
  const secret = await crypto.subtle.deriveBits({ name:'ECDH', public:receiverKey },ephemeral.privateKey,256);
  const derive = async (key, salt, info, size) => crypto.subtle.deriveBits({
    name:'HKDF',hash:'SHA-256',salt,info
  }, await crypto.subtle.importKey('raw',key,'HKDF',false,['deriveBits']),size);
  const ikm = await derive(secret,decode(subscription.auth),joinBytes(encoder.encode('WebPush: info\0'),receiver,sender),256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw',await derive(ikm,salt,encoder.encode('Content-Encoding: aes128gcm\0'),128),
    'AES-GCM',false,['encrypt']);
  const iv = await derive(ikm,salt,encoder.encode('Content-Encoding: nonce\0'),96);
  const payload = encoder.encode(JSON.stringify({ web_push:8030,notification:{
    title:'Calc Pro', silent:false, navigate:new URL('/',origin).href
  } }));
  const encrypted = await crypto.subtle.encrypt({ name:'AES-GCM',iv },key,joinBytes(payload,Uint8Array.of(2)));
  const header = new Uint8Array(5);
  new DataView(header.buffer).setUint32(0,4096);
  header[4] = sender.length;
  return joinBytes(salt,header,sender,new Uint8Array(encrypted));
}

async function authorization(env, audience) {
  const cacheKey = [env.VAPID_PUBLIC_KEY,env.VAPID_SUBJECT,audience].join(' ');
  const now = Math.floor(Date.now()/1000);
  const cached = recentTokens.get(cacheKey);
  if (cached && cached.refresh > now) return cached.header;
  const header = (async () => {
    const publicKey = decode(env.VAPID_PUBLIC_KEY);
    const key = await crypto.subtle.importKey('jwk', {
      kty:'EC', crv:'P-256', x:base64url(publicKey.slice(1,33)),
      y:base64url(publicKey.slice(33)), d:env.VAPID_PRIVATE_KEY
    }, { name:'ECDSA', namedCurve:'P-256' }, false, ['sign']);
    const unsigned = encode({ typ:'JWT',alg:'ES256' }) + '.' + encode({
      aud:audience, sub:env.VAPID_SUBJECT, exp:now + 7200
    });
    const signature = await crypto.subtle.sign({ name:'ECDSA',hash:'SHA-256' },key,encoder.encode(unsigned));
    return `vapid t=${unsigned}.${base64url(new Uint8Array(signature))}, k=${env.VAPID_PUBLIC_KEY}`;
  })();
  recentTokens.set(cacheKey,{ refresh:now + 3600,header });
  try { return await header; }
  catch (failure) { recentTokens.delete(cacheKey); throw failure; }
}

async function deliver(q, env, origin, results) {
  const deliveries = await Promise.allSettled(results.filter(row => validEndpoint(row.endpoint)).map(async row => {
    const audience = new URL(row.endpoint).origin;
    const [body, auth] = await Promise.all([encryptPush(row,origin),authorization(env,audience)]);
    const response = await fetch(row.endpoint, {
      method:'POST', redirect:'manual', body, headers:{
        TTL:'3600', Urgency:'high', Authorization:auth, 'Content-Encoding':'aes128gcm',
        'Content-Type':'application/octet-stream'
      }
    });
    await response.body?.cancel();
    if ([404,410].includes(response.status)) await q('DELETE FROM push_subscriptions WHERE id=? AND device_id=?',row.id,row.device_id).run();
    else if (!response.ok) console.error('Push provider response',audience,response.status);
  }));
  for (const delivery of deliveries) {
    if (delivery.status === 'rejected') console.error('Push transport failed',delivery.reason?.name);
  }
}

const enabledDevices = `SELECT p.id,p.device_id,p.endpoint,p.p256dh,p.auth FROM push_subscriptions p
  JOIN devices d ON d.id=p.device_id WHERE p.enabled=1 AND d.revoked_at IS NULL
  AND d.created_at>datetime('now','-30 days')`;

export async function notify(q, env, origin, recipient, conversation, sender) {
  const { results } = await q(`${enabledDevices} AND d.user_id=?
    AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=? AND user_id=d.user_id)
    AND EXISTS (SELECT 1 FROM connections WHERE user_id=d.user_id AND connected_user_id=?)
    AND NOT EXISTS (SELECT 1 FROM chat_preferences WHERE conversation_id=? AND user_id=d.user_id AND mute<>'off')
    ORDER BY p.created_at DESC LIMIT 20`,recipient,conversation,sender,conversation).all();
  await deliver(q,env,origin,results);
}

export async function notifyDevice(q, env, origin, device) {
  const { results } = await q(`${enabledDevices} AND d.id=?`,device).all();
  await deliver(q,env,origin,results);
}
