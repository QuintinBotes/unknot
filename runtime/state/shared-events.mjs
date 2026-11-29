// A shared event is immutable. Its filename hashes the complete signed envelope,
// while its signature covers the repository, actor roster and causal predecessors.
import { createPublicKey } from 'node:crypto';
import { canonicalJSON, sha256 } from '../core/canonical.mjs';
import { signText, verifyText } from '../core/keys.mjs';
import { UnknotError } from '../core/errors.mjs';
import { canTransition, STATES } from './machine.mjs';

const HASH = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const reject = (detail) => { throw new UnknotError('UK_INTEGRITY', detail); };
const identifier = (x) => typeof x === 'string' && ID.test(x);
const hash = (x) => typeof x === 'string' && HASH.test(x);
const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === names.length && names.every((k) => Object.hasOwn(value, k));

export function sharedRoster(input) {
  if (!fields(input, ['repository', 'actors']) || !identifier(input.repository)
    || !Array.isArray(input.actors) || !input.actors.length) reject('invalid shared ledger roster');
  const actors = new Map();
  const keys = new Set();
  for (const row of input.actors) {
    if (!fields(row, ['name', 'public_key', 'role']) || !identifier(row.name) || actors.has(row.name)
      || !['writer', 'human-resolver'].includes(row.role) || typeof row.public_key !== 'string' || !row.public_key.startsWith('-----BEGIN PUBLIC KEY-----')) reject('invalid or duplicate shared ledger actor');
    const key = createPublicKey(row.public_key);
    const pem = key.export({ type: 'spki', format: 'pem' });
    if (key.asymmetricKeyType !== 'ed25519' || keys.has(pem)) reject('each actor needs a distinct Ed25519 public key');
    keys.add(pem);
    actors.set(row.name, { ...row, public_key: pem });
  }
  const roster = { repository: input.repository, actors: [...actors.keys()].sort().map((name) => actors.get(name)) };
  return { roster, actors, id: sha256(canonicalJSON(roster)) };
}

function validate(trust, event) {
  const resolving = event?.kind === 'resolve';
  const keys = ['purpose', 'repository', 'roster', 'actor', 'campaign', 'slice', 'parents', 'kind',
    ...(resolving ? ['choice'] : ['from', 'to', 'source'])];
  if (!fields(event, keys) || event.purpose !== 'unknot-shared-ledger-v1' || event.repository !== trust.roster.repository
    || event.roster !== trust.id || !trust.actors.has(event.actor) || !identifier(event.campaign) || !identifier(event.slice)) reject('invalid event or untrusted actor, repository or roster');
  const parents = event.parents;
  if (!Array.isArray(parents) || !parents.every(hash) || parents.some((p, i) => i > 0 && parents[i - 1] >= p)) reject('invalid event predecessors');
  if (resolving) {
    if (parents.length < 2 || !parents.includes(event.choice) || trust.actors.get(event.actor).role !== 'human-resolver') reject('resolution requires a registered human resolver and competing heads');
  } else if (event.kind !== 'transition' || parents.length > 1 || !STATES.includes(event.from) || !canTransition(event.from, event.to)
    || typeof event.source !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(event.source)) reject('invalid slice transition or source ledger event');
}

export function signSharedEvent(trust, data, privateKey) {
  const event = { ...data, purpose: 'unknot-shared-ledger-v1', repository: trust.roster.repository, roster: trust.id };
  validate(trust, event);
  const signature = signText(privateKey, canonicalJSON(event));
  if (!verifyText(trust.actors.get(event.actor).public_key, canonicalJSON(event), signature)) reject('signing key does not match the enrolled actor');
  const text = canonicalJSON({ event, signature });
  return { id: sha256(text), text };
}

export function projectShared(trust, files) {
  const entries = new Map(), children = new Map(), invalid = new Map();
  const results = new Map(), heads = new Map();
  for (const [id, text] of files) {
    try {
      if (!hash(id) || typeof text !== 'string' || sha256(text) !== id) reject('event filename does not match its contents');
      const envelope = JSON.parse(text);
      if (!fields(envelope, ['event', 'signature']) || canonicalJSON(envelope) !== text
        || typeof envelope.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(envelope.signature)
        || Buffer.from(envelope.signature, 'base64').toString('base64') !== envelope.signature) reject('invalid signed envelope');
      const e = envelope.event;
      validate(trust, e);
      if (!verifyText(trust.actors.get(e.actor).public_key, canonicalJSON(e), envelope.signature)) reject('invalid actor signature');
      entries.set(id, e);
      for (const p of e.parents) {
        if (!children.has(p)) children.set(p, []);
        children.get(p).push(id);
      }
    } catch (err) { invalid.set(id, err instanceof SyntaxError ? 'invalid event JSON' : err.message); }
  }
  const pending = new Map([...entries].map(([id, e]) => [id, e.parents.length]));
  let ready = [...entries.keys()].filter((id) => !pending.get(id));
  while (ready.length) {
    const next = [];
    for (const id of ready.sort()) {
      const e = entries.get(id);
      const key = JSON.stringify([e.campaign, e.slice]);
      const parents = e.parents;
      if (parents.some((p) => entries.get(p).campaign !== e.campaign || entries.get(p).slice !== e.slice)) {
        invalid.set(id, 'predecessor belongs to another campaign or slice');
        continue;
      }
      if (e.kind === 'transition' && parents.length && results.get(parents[0]).state !== e.from) {
        invalid.set(id, 'transition does not extend the predecessor state');
        continue;
      }
      if (e.kind === 'resolve') {
        // A single branch cannot manufacture a choice by listing one of its
        // own ancestors as a competing head.
        const seen = new Set(), todo = parents.flatMap((p) => entries.get(p).parents);
        while (todo.length) {
          const p = todo.pop();
          if (!seen.has(p)) { seen.add(p); todo.push(...entries.get(p).parents); }
        }
        if (parents.some((p) => seen.has(p))) { invalid.set(id, 'resolution heads are not independent'); continue; }
      }
      const result = e.kind === 'resolve'
        ? { ...results.get(e.choice), resolution: id }
        : { state: e.to, source: e.source, resolution: results.get(parents[0])?.resolution ?? null };
      results.set(id, result);
      if (!heads.has(key)) heads.set(key, new Set());
      const group = heads.get(key);
      for (const p of parents) group.delete(p);
      group.add(id);
      for (const child of children.get(id) ?? []) {
        pending.set(child, pending.get(child) - 1);
        if (!pending.get(child)) next.push(child);
      }
    }
    ready = next;
  }
  for (const id of entries.keys()) if (!results.has(id) && !invalid.has(id)) invalid.set(id, 'missing, invalid or cyclic predecessor');
  const slices = [...heads.keys()].sort().map((key) => {
    const [campaign, slice] = JSON.parse(key);
    const tips = [...heads.get(key)].sort().map((id) => ({ id, actor: entries.get(id).actor, ...results.get(id) }));
    return { campaign, slice, state: tips.length === 1 ? tips[0].state : 'conflict', heads: tips };
  });
  return { slices, rejected: [...invalid.keys()].sort().map((id) => ({ id, reason: invalid.get(id) })) };
}
