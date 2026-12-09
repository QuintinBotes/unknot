// The passkey page (#647): it shows what is signed, takes back exactly one valid answer, and
// refuses everything else (another host, a forged or replayed assertion, a declined request).
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { request } from 'node:http';
import { test } from 'node:test';
import { passkeyCeremony } from '../../../runtime/approve/passkey-page.mjs';
import { verifyAssertion } from '../../../runtime/core/webauthn.mjs';
import { makePasskey } from '../../helpers/passkey.mjs';

process.env.UNKNOT_NO_BROWSER = '1';
const TEXT = 'unknot approval v1\nUK-0001 plan';

function call(url, { method = 'GET', host, body } = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: u.port, path: u.pathname, method, headers: { host: host ?? `localhost:${u.port}`, ...(body && { 'content-type': 'application/json' }) } }, (res) => {
      let t = '';
      res.on('data', (d) => (t += d));
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

const start = (o) => {
  let url;
  const done = passkeyCeremony({ mode: 'get', title: 'Approve UK-0001', lines: ['Objective: <b>flatten</b>'], timeoutMs: 5000, onUrl: (u) => (url = u), ...o });
  return new Promise((r) => setImmediate(function wait() { url ? r({ url, done }) : setImmediate(wait); }));
};
const answer = (pk, url, o = {}) => {
  const f = pk.fields(TEXT, { origin: `http://localhost:${new URL(url).port}`, ...o });
  return { authenticatorData: f.a, clientDataJSON: f.c, signature: f.s };
};

test('the page shows the statement escaped, and a valid assertion resolves with a signature over it', async () => {
  const pk = makePasskey();
  const { url, done } = await start({ text: TEXT, passkey: pk.passkey });
  const page = await call(url);
  assert.equal(page.status, 200);
  assert.match(page.text, /Objective: &lt;b&gt;flatten&lt;\/b&gt;/);
  assert.equal((await call(url, { method: 'POST', body: answer(pk, url) })).status, 200);
  const { signature } = await done;
  assert.equal(verifyAssertion(pk.passkey, TEXT, signature), true);
});

test('another host, a forged key, a missing UV flag or a replay is refused, and the page stays open', async () => {
  const pk = makePasskey();
  const { url, done } = await start({ text: TEXT, passkey: pk.passkey });
  assert.equal((await call(url, { host: 'evil.example' })).status, 404, 'DNS rebinding: another Host');
  assert.equal((await call(url.replace(/\/[^/]+$/, '/guess'))).status, 404, 'another path');
  assert.equal((await call(url, { method: 'POST', body: answer(makePasskey(), url) })).status, 400, 'a virtual authenticator');
  assert.equal((await call(url, { method: 'POST', body: answer(pk, url, { flags: 0x01 }) })).status, 400, 'no user verification');
  assert.equal((await call(url, { method: 'POST', body: answer(pk, url, { origin: 'http://localhost:1' }) })).status, 400, 'another origin');
  const f = pk.fields('another statement', { origin: `http://localhost:${new URL(url).port}` });
  assert.equal((await call(url, { method: 'POST', body: { authenticatorData: f.a, clientDataJSON: f.c, signature: f.s } })).status, 400, 'replayed');
  assert.equal((await call(url, { method: 'POST', body: answer(pk, url) })).status, 200);
  await done;
  assert.equal((await call(url).catch(() => ({ status: 'closed' }))).status !== 200, true, 'one-shot: closed after the answer');
});

test('declining or timing out records nothing', async () => {
  const pk = makePasskey();
  const a = await start({ text: TEXT, passkey: pk.passkey });
  const declined = assert.rejects(a.done, /declined/);
  await call(a.url, { method: 'POST', body: { decline: true } });
  await declined;
  await assert.rejects(passkeyCeremony({ mode: 'get', title: 'T', text: TEXT, passkey: pk.passkey, timeoutMs: 50 }), /no passkey confirmation/);
});

test('registration takes a well-formed ES256 or Ed25519 credential only', async () => {
  const pk = makePasskey();
  let url;
  const done = passkeyCeremony({ mode: 'create', title: 'Register', user: 'alice', timeoutMs: 5000, onUrl: (u) => (url = u) });
  await new Promise((r) => setImmediate(function w() { url ? r() : setImmediate(w); }));
  assert.equal((await call(url, { method: 'POST', body: { credentialId: 'abc', publicKey: pk.passkey.public_key, alg: -8 } })).status, 400, 'key type does not match alg');
  assert.equal((await call(url, { method: 'POST', body: { credentialId: 'abc', publicKey: pk.passkey.public_key, alg: -257 } })).status, 400, 'RSA');
  assert.equal((await call(url, { method: 'POST', body: { credentialId: 'abc', publicKey: pk.passkey.public_key, alg: -7 } })).status, 200);
  assert.deepEqual(await done, { passkey: { credential_id: 'abc', public_key: pk.passkey.public_key, alg: -7 } });
});

test('registration takes the algorithm from the key when the browser reports none', async () => {
  const pk = makePasskey();
  const spki = (k) => k.export({ type: 'spki', format: 'der' }).toString('base64url');
  const p384 = spki(generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey);
  const ed = spki(generateKeyPairSync('ed25519').publicKey);
  let url;
  const done = passkeyCeremony({ mode: 'create', title: 'Register', user: 'alice', timeoutMs: 5000, onUrl: (u) => (url = u) });
  await new Promise((r) => setImmediate(function w() { url ? r() : setImmediate(w); }));
  const missing = await call(url, { method: 'POST', body: { credentialId: 'abc', publicKey: null, alg: null } });
  assert.equal(missing.status, 400);
  assert.match(missing.text, /did not report a public key.*setup --key/);
  assert.equal((await call(url, { method: 'POST', body: { credentialId: 'abc', publicKey: p384, alg: null } })).status, 400, 'P-384 is not ES256');
  assert.equal((await call(url, { method: 'POST', body: { credentialId: 'abc', publicKey: ed, alg: -7 } })).status, 400, 'a reported alg must match');
  assert.equal((await call(url, { method: 'POST', body: { credentialId: 'abc', publicKey: pk.passkey.public_key, alg: null } })).status, 200);
  assert.deepEqual(await done, { passkey: { credential_id: 'abc', public_key: pk.passkey.public_key, alg: -7 } });
});

// A minimal CBOR encoder for the attestation a browser returns; maps are arrays of [key, value].
const head = (major, n) => (n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]));
const enc = (v) => typeof v === 'number' ? (v >= 0 ? head(0, v) : head(1, -1 - v))
  : typeof v === 'string' ? Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)])
  : Buffer.isBuffer(v) ? Buffer.concat([head(2, v.length), v])
  : Buffer.concat([head(5, v.length), ...v.flatMap(([k, x]) => [enc(k), enc(x)])]);

function attestation(type, { rpId = 'localhost', flags = 0x45, credId = Buffer.from('cred-1') } = {}) {
  const { publicKey } = type === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = type === 'ed25519' ? [[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(jwk.x, 'base64url')]]
    : [[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]];
  const len = Buffer.from([credId.length >> 8, credId.length & 255]);
  const authData = Buffer.concat([createHash('sha256').update(rpId).digest(), Buffer.from([flags, 0, 0, 0, 0]), Buffer.alloc(16), len, credId, enc(cose)]);
  return {
    body: { credentialId: credId.toString('base64url'), publicKey: null, alg: null, attestationObject: enc([['fmt', 'none'], ['attStmt', []], ['authData', authData]]).toString('base64url') },
    spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
  };
}

async function register() {
  let url;
  const done = passkeyCeremony({ mode: 'create', title: 'Register', user: 'alice', timeoutMs: 5000, onUrl: (u) => (url = u) });
  await new Promise((r) => setImmediate(function w() { url ? r() : setImmediate(w); }));
  return { done, post: (body) => call(url, { method: 'POST', body }) };
}

test('registration reads the key from the attestation when the provider cannot report it', async () => {
  const r = await register();
  const refused = async (o, why) => assert.equal((await r.post(attestation('ec', o).body)).status, 400, why);
  await refused({ rpId: 'evil.example' }, 'another site');
  await refused({ flags: 0x41 }, 'no user verification');
  const other = attestation('ec');
  assert.equal((await r.post({ ...other.body, credentialId: 'abc' })).status, 400, 'another credential');
  assert.equal((await r.post({ ...other.body, publicKey: attestation('ec').spki })).status, 400, 'a reported key must match');
  assert.equal((await r.post({ ...other.body, attestationObject: 'oA' })).status, 400, 'no authData');
  assert.equal((await r.post(other.body)).status, 200);
  assert.deepEqual(await r.done, { passkey: { credential_id: other.body.credentialId, public_key: other.spki, alg: -7 } });

  const e = await register();
  const ed = attestation('ed25519');
  assert.equal((await e.post(ed.body)).status, 200);
  assert.deepEqual(await e.done, { passkey: { credential_id: ed.body.credentialId, public_key: ed.spki, alg: -8 } });
});
