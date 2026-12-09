// Passkey signatures (#647). A person approves by WebAuthn user verification (Touch ID, Windows
// Hello, a security key's PIN) on a page Unknot serves on localhost. The browser signs
// authenticatorData ‖ SHA-256(clientDataJSON), where clientDataJSON carries the challenge: the
// SHA-256 of the statement being approved. An agent cannot produce one: user verification needs the
// person's hardware, and a virtual authenticator holds a different key from the registered one.

import { createHash, createPublicKey, verify } from 'node:crypto';
import { keyFingerprint, verifyText } from './keys.mjs';

export const PASSKEY_PREFIX = 'webauthn:';
export const RP_ID = 'localhost';
const ORIGIN = /^http:\/\/localhost:\d{1,5}$/;
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;

const sha256 = (b) => createHash('sha256').update(b).digest();
export const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s), 'base64url');

/** The WebAuthn challenge for a statement: its SHA-256, base64url as clientDataJSON records it. */
export const challengeFor = (text) => b64u(sha256(Buffer.from(String(text), 'utf8')));

/**
 * The challenge for several statements signed with one tap: the digest of their challenges, one per
 * line. The stored signature lists them, so each statement verifies on its own.
 */
export const batchChallenge = (texts) => challengeFor(texts.map(challengeFor).join('\n'));

/** A stored passkey signature from the browser's assertion fields (each base64url), and the batch it signed. */
export const encodeAssertion = ({ authenticatorData, clientDataJSON, signature }, texts) => `${PASSKEY_PREFIX}${b64u(JSON.stringify({ a: authenticatorData, c: clientDataJSON, s: signature, ...(texts && { b: texts.map(challengeFor) }) }))}`;

/** Whether `sig` is a passkey signature (as opposed to an Ed25519 one). */
export const isPasskeySignature = (sig) => typeof sig === 'string' && sig.startsWith(PASSKEY_PREFIX);

/** The PEM of a registered passkey's public key (SPKI, base64url or PEM as given). */
export function passkeyPem(publicKey) {
  if (/BEGIN PUBLIC KEY/.test(publicKey)) return publicKey;
  return createPublicKey({ key: fromB64u(publicKey), format: 'der', type: 'spki' }).export({ type: 'spki', format: 'pem' });
}

/**
 * Why a passkey signature does not sign `text` for `passkey` ({ public_key, alg }); empty when it does.
 * `origin`, when given, must match exactly; otherwise any http://localhost:<port> origin counts, since
 * the port changes per ceremony and the rp id hash pins the relying party.
 */
export function assertionProblems(passkey, text, sig, { origin } = {}) {
  if (!isPasskeySignature(sig)) return ['not a passkey signature'];
  if (!passkey?.public_key) return ['the approver has no registered passkey'];
  let parts;
  try {
    parts = JSON.parse(fromB64u(sig.slice(PASSKEY_PREFIX.length)).toString('utf8'));
  } catch {
    return ['the passkey signature is malformed'];
  }
  if (typeof parts?.a !== 'string' || typeof parts?.c !== 'string' || typeof parts?.s !== 'string') return ['the passkey signature is malformed'];
  const batch = parts.b;
  if (batch !== undefined && !(Array.isArray(batch) && batch.length && batch.every((x) => typeof x === 'string'))) return ['the passkey signature is malformed'];
  const authData = fromB64u(parts.a);
  const clientJSON = fromB64u(parts.c);
  let client;
  try {
    client = JSON.parse(clientJSON.toString('utf8'));
  } catch {
    return ['clientDataJSON is not JSON'];
  }
  const problems = [];
  if (client.type !== 'webauthn.get') problems.push(`clientData type is ${client.type}, not webauthn.get`);
  const own = challengeFor(text);
  if (batch ? !batch.includes(own) || client.challenge !== challengeFor(batch.join('\n')) : client.challenge !== own) problems.push('the challenge is not this statement');
  if (origin ? client.origin !== origin : !ORIGIN.test(String(client.origin))) problems.push(`origin ${client.origin} is not Unknot's local page`);
  if (client.crossOrigin === true) problems.push('the assertion was made cross-origin');
  if (authData.length < 37) return [...problems, 'authenticatorData is too short'];
  if (!authData.subarray(0, 32).equals(sha256(Buffer.from(RP_ID)))) problems.push(`the relying party is not ${RP_ID}`);
  const flags = authData[32];
  if (!(flags & FLAG_UP)) problems.push('the person was not present (UP flag unset)');
  if (!(flags & FLAG_UV)) problems.push('the person was not verified (UV flag unset: no biometric or PIN)');
  let ok = false;
  try {
    const key = createPublicKey(passkeyPem(passkey.public_key));
    const data = Buffer.concat([authData, sha256(clientJSON)]);
    // ES256 signs SHA-256 with a DER-encoded signature; Ed25519 (-8) signs the data itself.
    ok = key.asymmetricKeyType === 'ed25519' ? verify(null, data, key, fromB64u(parts.s)) : verify('sha256', data, key, fromB64u(parts.s));
  } catch {
    ok = false;
  }
  if (!ok) problems.push('the signature does not verify against the registered passkey');
  return problems;
}

export const verifyAssertion = (passkey, text, sig, opts) => assertionProblems(passkey, text, sig, opts).length === 0;

/** Fingerprint of a passkey's public key, in the form approver key fingerprints take. */
export const passkeyFingerprint = (passkey) => keyFingerprint(passkeyPem(passkey.public_key));

/**
 * Whether `sig` is registered approver `reg`'s signature over `text`: a passkey signature against
 * `reg.passkey`, anything else as Ed25519 against `reg.public_key`.
 */
export function verifyApprover(reg, text, sig) {
  if (!reg || typeof sig !== 'string') return false;
  if (isPasskeySignature(sig)) return Boolean(reg.passkey) && verifyAssertion(reg.passkey, text, sig);
  return Boolean(reg.public_key) && verifyText(reg.public_key, text, sig);
}
