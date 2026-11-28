import assert from 'node:assert/strict';
import { test } from 'node:test';

const base = process.env.SILENCER_TEST_URL;
if (!base || !['localhost', '127.0.0.1'].includes(new URL(base).hostname)) {
  throw new Error('SILENCER_TEST_URL must point to an isolated local Wrangler server.');
}
const origin = new URL(base).origin;
const password = 'Reusable in isolated tests only 5';
const name = () => 'test-' + crypto.randomUUID().slice(0, 12);
const conversationURL = (conversation, query = '') => 'messages?conversation=' + encodeURIComponent(conversation) + query;

function client() {
  let cookie = '';
  return async (path, data, expected = 200, customOrigin = origin) => {
    const response = await fetch(new URL('/api/' + path, base), {
      headers: {
        ...(cookie && { Cookie:cookie }),
        ...(data !== undefined && { Origin:customOrigin, 'Content-Type':'application/json' })
      },
      ...(data !== undefined && { method:'POST', body:JSON.stringify(data) })
    });
    const body = await response.json();
    assert.equal(response.status, expected, path + ' ' + JSON.stringify(body));
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    if (response.headers.has('Set-Cookie')) {
      const setCookie = response.headers.get('Set-Cookie');
      assert.match(setCookie, /^__Host-calc_session=([a-f\d]{64})?; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
      cookie = setCookie.split(';')[0];
    }
    return body;
  };
}

test('D1 sessions, approval, bidirectional messages, pagination and access revocation', async () => {
  const alice = client(), bob = client(), outsider = client();
  const aliceName = name(), bobName = name();
  assert.equal((await alice('health')).version, '0.2.0');
  await alice('connections', undefined, 401);
  await alice('register', { username:aliceName, password }, 403, 'https://another-origin.example');
  await alice('register', { username:aliceName, password:'short' }, 400);
  const a = await alice('register', { username:aliceName, password });
  const b = await bob('register', { username:bobName, password });
  await outsider('register', { username:aliceName.toUpperCase(), password }, 409);
  await outsider('register', { username:name(), password });
  await bob('rename', { username:aliceName }, 409);
  const renamed = name();
  assert.equal((await bob('rename', { username:renamed })).username, renamed);
  await bob('logout', {});
  await bob('me', undefined, 401);
  await bob('login', { username:renamed, password:'wrong password here' }, 401);
  assert.equal((await bob('login', { username:renamed.toUpperCase(), password })).id, b.id);
  assert.equal((await bob('push')).enabled, false);
  await bob('push', { enabled:false });

  await alice('request', { username:renamed });
  await bob('request', { username:aliceName }, 409);
  const incoming = (await bob('connections')).requests[0];
  const outgoing = (await alice('connections')).requests[0];
  assert.equal(incoming.incoming, 1);
  assert.equal(outgoing.incoming, 0);
  assert.equal(incoming.id, outgoing.id);
  await alice('respond', { id:incoming.id, accept:true }, 404);
  await bob('respond', { id:incoming.id, accept:false });

  const conversation = [a.id, b.id].sort().join(':');
  await alice(conversationURL(conversation), undefined, 404);
  await alice('request', { username:renamed });
  await alice('cancel', { id:(await alice('connections')).requests[0].id });
  assert.deepEqual((await bob('connections')).requests, []);
  await alice('request', { username:renamed });
  const next = (await bob('connections')).requests[0];
  await bob('respond', { id:next.id, accept:true });
  await bob('respond', { id:next.id, accept:true }, 404);
  for (const user of [alice,bob]) assert.equal((await user('connections')).connections[0].conversation, conversation);
  assert.deepEqual((await alice(conversationURL(conversation))).messages, []);
  await outsider(conversationURL(conversation), undefined, 404);
  await outsider('messages', { conversation, id:crypto.randomUUID(), text:'blocked' }, 404);

  const first = { conversation, id:crypto.randomUUID(), text:'Merhaba, Bob 👋' };
  await alice('messages', first, 201);
  await alice('messages', first);
  const received = await bob(conversationURL(conversation));
  assert.equal(received.messages.length, 1);
  assert.equal(received.messages[0].text, first.text);
  const cursor = received.messages[0].cursor;
  const reply = { conversation, id:crypto.randomUUID(), text:'Hello, Alice!' };
  await bob('messages', reply, 201);
  assert.equal((await alice(conversationURL(conversation, '&after=' + cursor))).messages[0].text, reply.text);
  for (let i = 0; i < 50; i++) {
    await (i % 2 ? alice : bob)('messages', { conversation, id:crypto.randomUUID(), text:'page ' + i }, 201);
  }
  const page = await alice(conversationURL(conversation));
  assert.equal(page.messages.length, 50);
  assert.equal(page.more, true);
  const earlier = await alice(conversationURL(conversation, '&before=' + page.messages[0].cursor));
  assert.deepEqual(earlier.messages.map(message => message.id), [first.id,reply.id]);
  assert.equal(earlier.more, false);

  await bob('remove', { id:a.id });
  await alice(conversationURL(conversation), undefined, 404);
  await alice('request', { username:renamed });
  await bob('respond', { id:(await bob('connections')).requests[0].id, accept:true });
  assert.equal((await bob(conversationURL(conversation, '&before=' + page.messages[0].cursor))).messages[0].id, first.id);
  await bob('block', { id:a.id });
  assert.equal((await bob('connections')).blocked[0].id, a.id);
  await alice('request', { username:renamed }, 409);
  await alice('messages', { conversation, id:crypto.randomUUID(), text:'blocked' }, 404);
  await bob('unblock', { id:a.id });
  await alice('request', { username:renamed });
  assert.equal((await bob('connections')).requests[0].peer, a.id);
});

test('bounded login attempts', async () => {
  const attacker = client();
  const username = name();
  for (let i = 0; i < 12; i++) await attacker('login', { username, password }, 401);
  await attacker('login', { username, password }, 429);
});
