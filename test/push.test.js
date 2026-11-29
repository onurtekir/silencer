import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync, randomBytes, verify } from 'node:crypto';
import { test } from 'node:test';
import { encryptPush, drainPush, queuePushTest } from '../src/push.js';

const origin = 'https://calc.example';
function recipient() {
  const key = createECDH('prime256v1');
  const auth = randomBytes(16);
  return {
    key, auth, subscription:{
      id:'subscription', device_id:'device', endpoint:'https://fcm.googleapis.com/fcm/send/test',
      p256dh:key.generateKeys().toString('base64url'), auth:auth.toString('base64url')
    }
  };
}

function decrypt(record, client) {
  const bytes = Buffer.from(record);
  const salt = bytes.subarray(0,16);
  assert.equal(bytes.readUInt32BE(16),4096);
  assert.equal(bytes[20],65);
  const sender = bytes.subarray(21,86);
  const encrypted = bytes.subarray(86);
  const shared = client.key.computeSecret(sender);
  const ikm = hkdfSync('sha256',shared,client.auth,
    Buffer.concat([Buffer.from('WebPush: info\0'),client.key.getPublicKey(),sender]),32);
  const key = hkdfSync('sha256',ikm,salt,'Content-Encoding: aes128gcm\0',16);
  const nonce = hkdfSync('sha256',ikm,salt,'Content-Encoding: nonce\0',12);
  const decipher = createDecipheriv('aes-128-gcm',key,nonce);
  decipher.setAuthTag(encrypted.subarray(-16));
  const clear = Buffer.concat([decipher.update(encrypted.subarray(0,-16)),decipher.final()]);
  assert.equal(clear.at(-1),2);
  return JSON.parse(clear.subarray(0,-1).toString());
}

test('encrypted Web Push decrypts to a generic notification without chat data', async () => {
  const client = recipient();
  const first = await encryptPush(client.subscription,origin);
  const second = await encryptPush(client.subscription,origin);
  assert.notDeepEqual(first,second);
  assert.deepEqual(decrypt(first,client),{
    web_push:8030, notification:{ title:'Calc Pro',silent:false,navigate:origin+'/' }
  });
});

test('background transport signs requests, refreshes expired endpoints and targets the test device', async t => {
  const client = recipient();
  const vapid = generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const jwk = vapid.privateKey.export({format:'jwk'});
  const env = {
    VAPID_PUBLIC_KEY:Buffer.concat([Buffer.of(4),Buffer.from(jwk.x,'base64url'),Buffer.from(jwk.y,'base64url')]).toString('base64url'),
    VAPID_PRIVATE_KEY:jwk.d, VAPID_SUBJECT:origin
  };
  const calls = [];
  const queries = [];
  let attempt = 0;
  const q = (sql,...args) => {
    queries.push({sql,args});
    return {
      all:async () => ({results:[{ id:'job',message_id:'message',subscription_id:'subscription',
        recipient_id:'recipient',device_id:'device',origin,attempts:++attempt }]}),
      first:async () => sql.includes('INSERT INTO push_outbox') ? {id:'test'} : client.subscription,
      run:async () => {}
    };
  };
  t.mock.method(globalThis,'fetch',async (url,request) => {
    calls.push({url,request});
    return new Response(null,{status:[503,201,410][calls.length-1]});
  });
  await drainPush(q,env,{message:'message',origin});
  await drainPush(q,env);
  assert(await queuePushTest(q,'test','device','recipient',origin));
  await drainPush(q,env,{test:'test'});
  assert.equal(calls.length,3);
  assert.equal(calls[0].url,client.subscription.endpoint);
  const {headers,body} = calls[0].request;
  assert.equal(headers['Content-Encoding'],'aes128gcm');
  assert.equal(headers.TTL,'3600');
  assert.equal(decrypt(body,client).notification.title,'Calc Pro');
  const [,jwt] = /^vapid t=([^,]+), k=/.exec(headers.Authorization);
  const [header,payload,signature] = jwt.split('.');
  assert.equal(JSON.parse(Buffer.from(payload,'base64url')).aud,'https://fcm.googleapis.com');
  assert(verify('sha256',Buffer.from(header+'.'+payload),{key:vapid.publicKey,dsaEncoding:'ieee-p1363'},Buffer.from(signature,'base64url')));
  assert.equal(calls[1].request.headers.Authorization,headers.Authorization);
  assert.match(queries[1].sql,/d.revoked_at IS NULL/);
  assert.match(queries[1].sql,/d\.created_at/);
  assert.match(queries[1].sql,/mute<>'off'/);
  assert.deepEqual(queries[0].args,['message']);
  assert.deepEqual(queries[2].args,['pending',503,30,'job',1]);
  assert.deepEqual(queries[3].args,[]);
  assert.deepEqual(queries[5].args,['accepted',201,60,'job',2]);
  assert.deepEqual(queries[6].args,['test','recipient','device',origin,'device']);
  assert.deepEqual(queries[7].args,['test']);
  assert.deepEqual(queries[9].args,['failed',410,120,'job',3]);
  assert.deepEqual(queries[10].args,['subscription','device']);
});
