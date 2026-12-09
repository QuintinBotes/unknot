// Passkey signatures (#647): only an assertion the registered passkey made, with the person present
// and verified, over exactly this statement, on Unknot's local page, signs it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertionProblems, encodeAssertion, passkeyFingerprint, verifyApprover, verifyAssertion } from '../../../runtime/core/webauthn.mjs';
import { makePasskey } from '../../helpers/passkey.mjs';

const TEXT = 'unknot approval v1\nslice UK-0001 stage plan';

test('an ES256 or Ed25519 assertion over the statement verifies', () => {
  for (const type of ['ec', 'ed25519']) {
    const pk = makePasskey({ type });
    assert.deepEqual(assertionProblems(pk.passkey, TEXT, pk.assert(TEXT)), [], type);
  }
});

test('what an agent could produce does not verify', () => {
  const pk = makePasskey();
  const other = makePasskey(); // a virtual authenticator: a different key
  const cases = {
    'another key (virtual authenticator)': other.assert(TEXT),
    'another statement (replay)': pk.assert('unknot approval v1\nslice UK-0002 stage plan'),
    'a wrong challenge': pk.assert(TEXT, { challenge: 'AAAA' }),
    'no user verification': pk.assert(TEXT, { flags: 0x01 }),
    'no user presence': pk.assert(TEXT, { flags: 0x04 }),
    'a registration, not an assertion': pk.assert(TEXT, { type: 'webauthn.create' }),
    'another relying party': pk.assert(TEXT, { rpId: 'evil.example' }),
    'another origin': pk.assert(TEXT, { origin: 'https://evil.example' }),
    'garbage': 'webauthn:bm90IGpzb24',
  };
  for (const [what, sig] of Object.entries(cases)) assert.equal(verifyAssertion(pk.passkey, TEXT, sig), false, what);
  // A tampered field breaks the signature even when the rest checks out.
  const f = pk.fields(TEXT);
  const flipped = Buffer.from(f.a, 'base64url');
  flipped[flipped.length - 1] ^= 1;
  assert.match(assertionProblems(pk.passkey, TEXT, encodeAssertion({ authenticatorData: flipped.toString('base64url'), clientDataJSON: f.c, signature: f.s })).join(), /does not verify/);
});

test('an exact origin, when given, must match', () => {
  const pk = makePasskey();
  const sig = pk.assert(TEXT, { origin: 'http://localhost:5000' });
  assert.equal(verifyAssertion(pk.passkey, TEXT, sig, { origin: 'http://localhost:5000' }), true);
  assert.equal(verifyAssertion(pk.passkey, TEXT, sig, { origin: 'http://localhost:5001' }), false);
});

test('verifyApprover takes a passkey signature only against the passkey, an Ed25519 one only against the key', () => {
  const pk = makePasskey();
  assert.equal(verifyApprover({ roles: ['code-owner'], passkey: pk.passkey }, TEXT, pk.assert(TEXT)), true);
  assert.equal(verifyApprover({ roles: ['code-owner'], public_key: 'x' }, TEXT, pk.assert(TEXT)), false, 'no passkey registered');
  assert.equal(verifyApprover({ roles: ['code-owner'], passkey: pk.passkey }, TEXT, 'c2lnbmF0dXJl'), false, 'not an Ed25519 key');
  assert.match(passkeyFingerprint(pk.passkey), /^sha256:[0-9a-f]{32}$/);
});
