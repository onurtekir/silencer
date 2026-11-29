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

export async function notify(q, env, recipient, conversation, sender) {
  const { results } = await q(`SELECT p.id,p.endpoint FROM push_subscriptions p
    JOIN devices d ON d.id=p.device_id WHERE p.enabled=1 AND d.user_id=?
    AND d.revoked_at IS NULL AND d.created_at>datetime('now','-30 days')
    AND EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id=? AND user_id=d.user_id)
    AND EXISTS (SELECT 1 FROM connections WHERE user_id=d.user_id AND connected_user_id=?)
    AND NOT EXISTS (SELECT 1 FROM chat_preferences WHERE conversation_id=? AND user_id=d.user_id AND mute<>'off')
    ORDER BY p.created_at DESC LIMIT 20`, recipient, conversation, sender, conversation).all();
  if (!results.length) return;
  const publicKey = decode(env.VAPID_PUBLIC_KEY);
  const key = await crypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', x: base64url(publicKey.slice(1, 33)),
    y: base64url(publicKey.slice(33)), d: env.VAPID_PRIVATE_KEY
  }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const tokens = new Map();
  async function token(audience) {
    const unsigned = encode({ typ: 'JWT', alg: 'ES256' }) + '.' + encode({
      aud: audience, sub: env.VAPID_SUBJECT, exp: Math.floor(Date.now() / 1000) + 3600
    });
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' },
      key, new TextEncoder().encode(unsigned));
    return unsigned + '.' + base64url(new Uint8Array(signature));
  }
  const deliveries = await Promise.allSettled(results.filter(row => validEndpoint(row.endpoint)).map(async row => {
    const audience = new URL(row.endpoint).origin;
    if (!tokens.has(audience)) tokens.set(audience, token(audience));
    const response = await fetch(row.endpoint, {
      method: 'POST', redirect: 'manual', headers: {
        TTL: '300', Urgency:'high', Authorization: `vapid t=${await tokens.get(audience)}, k=${env.VAPID_PUBLIC_KEY}`
      }
    });
    await response.body?.cancel();
    if ([404, 410].includes(response.status)) await q('DELETE FROM push_subscriptions WHERE id=?', row.id).run();
    else if (!response.ok) console.error('Push provider response', audience, response.status);
  }));
  for (const delivery of deliveries) {
    if (delivery.status === 'rejected') console.error('Push transport failed', delivery.reason?.name);
  }
}
