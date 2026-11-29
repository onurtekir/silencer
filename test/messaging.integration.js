import assert from 'node:assert/strict';
import { test } from 'node:test';

const base = process.env.SILENCER_TEST_URL;
if (!base || !['localhost', '127.0.0.1'].includes(new URL(base).hostname)) {
  throw new Error('SILENCER_TEST_URL must point to an isolated local Wrangler server.');
}
const origin = new URL(base).origin;
const adminPassword = process.env.SILENCER_TEST_ADMIN_PASSWORD;
if (!adminPassword) throw new Error('Set SILENCER_TEST_ADMIN_PASSWORD to the isolated Worker admin password.');
const suiteGroup = name => 'g-' + name;
const password = 'Reusable in isolated tests only 5';
const name = () => 'test-' + crypto.randomUUID().slice(0, 12);
const conversationURL = (conversation, query = '') => 'messages?conversation=' + encodeURIComponent(conversation) + query;

function client() {
  const cookies = new Map();
  return async (path, data, expected = 200, customOrigin = origin) => {
    const response = await fetch(new URL('/api/' + path, base), {
      headers: {
        ...(cookies.size && { Cookie:[...cookies.values()].join('; ') }),
        ...(data !== undefined && { Origin:customOrigin, 'Content-Type':Buffer.isBuffer(data) ? 'image/jpeg' : 'application/json' })
      },
      ...(data !== undefined && { method:'POST', body:Buffer.isBuffer(data) ? data : JSON.stringify(data) })
    });
    const body = response.headers.get('Content-Type') === 'image/jpeg'
      ? Buffer.from(await response.arrayBuffer()) : await response.json();
    assert.equal(response.status, expected, path + ' ' + JSON.stringify(body));
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    if (response.headers.has('Set-Cookie')) {
      const setCookie = response.headers.get('Set-Cookie');
      assert.match(setCookie, /^__Host-calc_(session|admin|group)=[a-z0-9_-]*; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
      const key = setCookie.split('=')[0];
      if (setCookie.endsWith('Max-Age=0')) cookies.delete(key);
      else cookies.set(key, setCookie.split(';')[0]);
    }
    return body;
  };
}

test('D1 sessions, approval, bidirectional messages, pagination and access revocation', async () => {
  const alice = client(), bob = client(), outsider = client();
  const aliceName = name(), bobName = name();
  assert.equal((await alice('health')).version, '0.2.2');
  const admin = client();
  await alice('admin-groups', undefined, 401);
  await admin('admin-login', { password:adminPassword });
  const code = suiteGroup(name());
  const otherCode = suiteGroup(name());
  const group = await admin('admin-groups', { code, label:'North' }, 201);
  const otherGroup = await admin('admin-groups', { code:otherCode, label:'South' }, 201);
  const emptyGroup = (await admin('admin-groups')).groups.find(row => row.id === group.id);
  assert.deepEqual(emptyGroup, { id:group.id, label:'North', active:1, members:0, chats:0, recentMessages:0 });
  await alice('activate', undefined, 403);
  await alice('activate', { code:'not-a-real-code' }, 400);
  await alice('register', { username:aliceName, password }, 403);
  for (const user of [alice,bob,outsider]) await user('activate', { code });
  assert.equal((await alice('activate')).label, 'North');
  await alice('connections', undefined, 401);
  await alice('register', { username:aliceName, password }, 403, 'https://another-origin.example');
  await alice('register', { username:aliceName, password:'' }, 400);
  const a = await alice('register', { username:aliceName, password });
  const shortPassword = '1234';
  const b = await bob('register', { username:bobName, password:shortPassword });
  await outsider('register', { username:aliceName.toUpperCase(), password }, 409);
  await outsider('activate', { code:otherCode });
  const sameName = await outsider('register', { username:aliceName.toUpperCase(), password });
  assert.notEqual(sameName.id, a.id);
  assert.deepEqual((await outsider('search?q=' + bobName)).users, []);
  await outsider('request', { username:bobName }, 409);
  await bob('rename', { username:aliceName }, 409);
  const renamed = name();
  assert.equal((await bob('rename', { username:renamed })).username, renamed);
  await bob('logout', {});
  await bob('me', undefined, 401);
  await bob('login', { username:renamed, password:'wrong password here' }, 401);
  assert.equal((await bob('login', { username:renamed.toUpperCase(), password:shortPassword })).id, b.id);
  assert.equal((await bob('push')).enabled, false);
  await bob('push', { enabled:false });
  await bob('push', { test:true }, 503);

  assert.deepEqual((await alice('search?q=' + renamed)).users, [{ username:renamed }]);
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

  const first = { conversation, id:crypto.randomUUID(), text:'Merhaba, Bob 👋 İSTANBUL ŞEHİR' };
  await alice('messages', first, 201);
  await alice('messages', first);
  const received = await bob(conversationURL(conversation));
  assert.equal(received.messages.length, 1);
  assert.equal(received.messages[0].text, first.text);
  const cursor = received.messages[0].cursor;
  assert.equal((await alice(conversationURL(conversation))).state.delivered, 0);
  await outsider('receipt', { conversation, cursor, read:true }, 404);
  await alice('receipt', { conversation, cursor, read:true }, 404);
  assert.equal((await bob('connections')).connections[0].unread, 1);
  const delivered = (await alice(conversationURL(conversation))).state;
  assert.equal(delivered.delivered, cursor);
  assert.equal(delivered.readCursor, 0);
  const readTimes = 'read-times?conversation=' + encodeURIComponent(conversation) + '&from=' + cursor + '&to=' + cursor;
  assert.deepEqual((await alice(readTimes)).ranges, []);
  await outsider(readTimes, undefined, 404);
  await bob('receipt', { conversation, cursor, read:true });
  const firstRead = (await alice(readTimes)).ranges[0];
  assert.equal(firstRead.through, cursor);
  assert.match(firstRead.readAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  await bob('receipt', { conversation, cursor, read:true });
  assert.deepEqual((await alice(readTimes)).ranges, [firstRead]);
  await bob('receipt', { conversation, cursor, read:false });
  assert.equal((await alice(conversationURL(conversation))).state.readCursor, cursor);
  assert.equal((await bob('connections')).connections[0].unread, 0);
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

  const search = 'message-search?conversation=' + encodeURIComponent(conversation);
  const historical = await bob(search + '&q=' + encodeURIComponent('istanbul şehir'));
  assert.deepEqual(historical.messages.map(message => message.id), [first.id]);
  await outsider(search + '&q=page', undefined, 404);
  await outsider(search + '&around=' + cursor, undefined, 404);
  const matches = await alice(search + '&q=PAGE%20');
  assert.equal(matches.messages.length, 25);
  assert.equal(matches.more, true);
  const nextMatches = await alice(search + '&q=page&before=' + matches.messages.at(-1).cursor);
  assert.equal(nextMatches.messages.length, 25);
  assert.equal(nextMatches.more, false);
  assert(nextMatches.messages.every(message => message.cursor < matches.messages.at(-1).cursor));
  const context = await bob(search + '&around=' + cursor);
  assert.equal(context.messages[0].id, first.id);
  assert.equal(context.messages[1].id, reply.id);
  assert.equal(context.messages.length, 6);
  assert.deepEqual((await bob(search + '&q=%25')).messages, []);


  await alice('typing', { conversation, active:true });
  const typing = (await bob(conversationURL(conversation))).state;
  assert.equal(typing.typing, 1);
  assert.match(typing.lastSeen, /\d{4}-\d{2}-\d{2}/);
  await alice('typing', { conversation, active:false });
  assert.equal((await bob(conversationURL(conversation))).state.typing, 0);
  await alice('mute', { conversation, mode:'public' });
  assert.equal((await bob(conversationURL(conversation))).state.peerMuted, 1);
  await alice('mute', { conversation, mode:'private' });
  assert.equal((await bob(conversationURL(conversation))).state.peerMuted, 0);
  assert.equal((await alice(conversationURL(conversation))).state.mute, 'private');

  const photoId = crypto.randomUUID();
  const photo = 'photo?id=' + photoId;
  const photoUpload = photo + '&conversation=' + encodeURIComponent(conversation);
  const jpeg = Buffer.from([255,216,255,224,0,4,0,0,255,217]);
  await alice(photoUpload, Buffer.from('invalid'), 400);
  await alice(photoUpload, jpeg, 201);
  await alice(photoUpload, jpeg);
  assert.deepEqual(await bob(photo), jpeg);
  await outsider(photo, undefined, 404);
  await alice('admin-photo?id=' + photoId, undefined, 401);
  assert.deepEqual(await admin('admin-photo?id=' + photoId), jpeg);
  assert.equal((await bob(conversationURL(conversation))).messages.at(-1).photo, 1);
  const overview = (await admin('admin-groups')).groups;
  assert.deepEqual(overview.find(row => row.id === group.id),
    { id:group.id, label:'North', active:1, members:2, chats:1, recentMessages:53 });
  assert.deepEqual(overview.find(row => row.id === otherGroup.id),
    { id:otherGroup.id, label:'South', active:1, members:1, chats:0, recentMessages:0 });
  const adminChat = (await admin('admin-conversations?group=' + group.id)).conversations[0];
  assert.equal(adminChat.id, conversation);
  assert.match(adminChat.latestAt, /^\d{4}-\d{2}-\d{2}/);
  const review = await admin('admin-messages?conversation=' + encodeURIComponent(conversation));
  assert.equal(review.messages.at(-1).id, photoId);
  await admin('admin-logout', {});
  await admin('admin-groups', undefined, 401);
  await outsider('activate', { code });
  await outsider('me', undefined, 401);
  assert.equal((await outsider('login', { username:aliceName, password })).id, a.id);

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
  const admin = client();
  await admin('admin-login', { password:adminPassword });
  const code = suiteGroup(name());
  await admin('admin-groups', { code, label:'Rate limit test' }, 201);
  await attacker('activate', { code });
  for (let i = 0; i < 12; i++) await attacker('login', { username, password }, 401);
  await attacker('login', { username, password }, 429);
});
