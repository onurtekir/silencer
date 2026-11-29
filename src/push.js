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
  const header = await (async () => {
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
  return header;
}

async function send(env, origin, subscription) {
  if (!validEndpoint(subscription.endpoint)) return 400;
  const audience = new URL(subscription.endpoint).origin;
  const [body, auth] = await Promise.all([encryptPush(subscription,origin),authorization(env,audience)]);
  const response = await fetch(subscription.endpoint, {
    method:'POST', redirect:'manual', body, headers:{
      TTL:'3600', Urgency:'high', Authorization:auth, 'Content-Encoding':'aes128gcm',
      'Content-Type':'application/octet-stream'
    }, signal:AbortSignal.timeout(12000)
  });
  await response.body?.cancel();
  return response.status;
}

export async function queuePushTest(q, id, device, recipient, origin) {
  const result = await q(`INSERT INTO push_outbox(id,subscription_id,recipient_id,device_id,origin,due_at)
    SELECT ?,id,?,?,?,unixepoch()+6 FROM push_subscriptions WHERE device_id=? AND enabled=1
    ORDER BY created_at DESC LIMIT 1 RETURNING id`,id,recipient,device,origin,device).first();
  return Boolean(result);
}

export async function drainPush(q, env, filter = {}) {
  if (!configurePush(env)) return;
  const selector = filter.message ? 'AND message_id=?' : filter.test ? 'AND id=?' : '';
  const parameters = filter.message ? [filter.message] : filter.test ? [filter.test] : [];
  const { results } = await q(`UPDATE push_outbox SET attempts=attempts+1,due_at=unixepoch()+60 WHERE id IN (
    SELECT id FROM push_outbox WHERE state='pending' AND attempts<5 AND due_at<=unixepoch()
      AND created_at>unixepoch()-3600 ${selector}
    ORDER BY due_at LIMIT 10
  ) RETURNING id,message_id,subscription_id,recipient_id,device_id,origin,attempts`,...parameters).all();

  await Promise.all(results.map(async job => {
    const subscription = await q(`SELECT p.id,p.device_id,p.endpoint,p.p256dh,p.auth
      FROM push_subscriptions p JOIN devices d ON d.id=p.device_id
      LEFT JOIN messages m ON m.id=?
      WHERE p.id=? AND p.enabled=1 AND d.user_id=? AND d.revoked_at IS NULL
      AND d.created_at>datetime('now','-30 days')
      AND ((m.id IS NULL AND ? IS NULL AND d.id=?)
        OR (m.id IS NOT NULL AND EXISTS (
          SELECT 1 FROM connections c WHERE c.user_id=d.user_id AND c.connected_user_id=m.sender_id)
        AND NOT EXISTS (SELECT 1 FROM chat_preferences cp WHERE cp.conversation_id=m.conversation_id
          AND cp.user_id=d.user_id AND cp.mute<>'off')))`,
      job.message_id,job.subscription_id,job.recipient_id,job.message_id,job.device_id).first();
    let status = null;
    if (subscription) {
      try {
        status = await send(env,job.origin || filter.origin || 'https://silencer.onurtekir.workers.dev',subscription);
      } catch (exception) {
        console.error('Push transport failed',exception.name);
      }
    }
    const accepted = status !== null && status >= 200 && status < 300;
    const retryable = subscription && (status === null || [408,429].includes(status) || status >= 500);
    const state = !subscription ? 'skipped' : accepted ? 'accepted' : retryable && job.attempts < 5 ? 'pending' : 'failed';
    await q(`UPDATE push_outbox SET state=?,provider_status=?,due_at=unixepoch()+?
      WHERE id=? AND attempts=?`,state,status,Math.min(600,15*2**job.attempts),job.id,job.attempts).run();
    if ([404,410].includes(status)) await q('DELETE FROM push_subscriptions WHERE id=? AND device_id=?',subscription.id,subscription.device_id).run();
    if (subscription && !accepted) console.error('Push provider did not accept',status,job.attempts);
  }));
}

export async function maintainPush(q, env) {
  await q("UPDATE push_outbox SET state='failed' WHERE state='pending' AND due_at<=unixepoch() AND (attempts>=5 OR created_at<=unixepoch()-3600)").run();
  await drainPush(q,env);
  await q('DELETE FROM push_outbox WHERE created_at<=unixepoch()-86400').run();
}
