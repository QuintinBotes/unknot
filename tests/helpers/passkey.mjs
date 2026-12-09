// A software authenticator for tests: it makes the assertions a browser would after a person's
// Touch ID or PIN, with any field overridable to model an attack.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { b64u, batchChallenge, challengeFor, encodeAssertion } from '../../runtime/core/webauthn.mjs';

const sha256 = (b) => createHash('sha256').update(b).digest();

export function makePasskey({ type = 'ec' } = {}) {
  const { privateKey, publicKey } = type === 'ed25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const passkey = { credential_id: b64u(Buffer.from('cred-1')), public_key: b64u(publicKey.export({ type: 'spki', format: 'der' })), alg: type === 'ed25519' ? -8 : -7 };
  /**
   * The stored signature an assertion over `text` gives (an array: one confirmation over all of
   * them); `o` overrides fields to model an attack, `o.listed` the statements the signature lists.
   */
  const assert = (text, o = {}) => {
    const batch = Array.isArray(text) ? text : null;
    const flags = o.flags ?? 0x05; // UP | UV
    const authData = Buffer.concat([sha256(Buffer.from(o.rpId ?? 'localhost')), Buffer.from([flags]), Buffer.from([0, 0, 0, 1])]);
    const client = Buffer.from(JSON.stringify({ type: o.type ?? 'webauthn.get', challenge: o.challenge ?? (batch ? batchChallenge(batch) : challengeFor(text)), origin: o.origin ?? 'http://localhost:43123', crossOrigin: false }));
    const data = Buffer.concat([authData, sha256(client)]);
    const signature = type === 'ed25519' ? sign(null, data, privateKey) : sign('sha256', data, privateKey);
    return encodeAssertion({ authenticatorData: b64u(authData), clientDataJSON: b64u(client), signature: b64u(signature) }, o.listed ?? batch ?? undefined);
  };
  return { passkey, assert, fields: (text, o) => JSON.parse(Buffer.from(assert(text, o).slice('webauthn:'.length), 'base64url').toString()) };
}
