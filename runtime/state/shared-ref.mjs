// Only local Git plumbing runs here. Transport fetches into a separate ref;
// incoming history is checked before refs/unknot/ledger is advanced.
import { git } from '../apply/git.mjs';
import { UnknotError } from '../core/errors.mjs';

export const LEDGER_REF = 'refs/unknot/ledger';
export const INCOMING_REF = 'refs/unknot/incoming';
const oid = (value) => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const fail = (msg) => { throw new UnknotError('UK_INTEGRITY', msg); };
const run = (root, args, options) => git(root, args, options).stdout.trimEnd();

export function refTip(root, ref) {
  const r = git(root, ['show-ref', '--verify', '--hash', ref], { check: false });
  if (r.status && git(root, ['show-ref', '--verify', '--quiet', ref], { check: false }).status === 1) return null;
  if (r.status || !oid(r.stdout.trim())) fail('cannot read shared ledger ref');
  return r.stdout.trim();
}

function commit(root, tree, parents) {
  return run(root, ['-c', 'user.name=Unknot Ledger', '-c', 'user.email=ledger@unknot.invalid', '-c', 'commit.gpgsign=false',
    'commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', 'Shared campaign ledger']);
}
export function createAnchor(root) {
  return commit(root, run(root, ['mktree'], { input: '' }), []);
}

function treeAt(root, tip) {
  if (!oid(tip)) fail('invalid shared ledger commit id');
  const entries = new Map();
  for (const line of git(root, ['ls-tree', '-z', tip]).stdout.split('\0').filter(Boolean)) {
    const m = /^100644 blob ([a-f0-9]{40}|[a-f0-9]{64})\t([a-f0-9]{64})$/.exec(line);
    if (!m || entries.has(m[2])) fail('ledger trees must contain regular, hash-named event blobs');
    entries.set(m[2], m[1]);
  }
  return entries;
}

export function readSharedFiles(root, tip) {
  return new Map([...treeAt(root, tip)].map(([id, blob]) => [id, git(root, ['cat-file', 'blob', blob], { maxBuffer: 1024 * 1024 }).stdout]));
}

function parentsOf(root, tip) {
  const header = run(root, ['cat-file', 'commit', tip]).split('\n\n', 1)[0];
  return header.split('\n').filter((line) => line.startsWith('parent ')).map((line) => {
    const p = line.slice(7);
    if (!oid(p)) fail('invalid ledger parent');
    return p;
  });
}

export function verifyAnchor(root, anchor) {
  if (!oid(anchor) || parentsOf(root, anchor).length || treeAt(root, anchor).size) fail('the enrollment checkpoint must be an empty root commit');
}

// Check every parent edge, including the second parent of merges. A delete
// followed by a restore still violates append-only history.
export function verifyExtension(root, tip, checkpoint, anchor) {
  if (![tip, checkpoint, anchor].every(oid)) fail('invalid ledger checkpoint');
  const todo = [tip], seen = new Set();
  let extendsCheckpoint = false;
  while (todo.length) {
    const cur = todo.pop();
    if (cur === checkpoint) { extendsCheckpoint = true; continue; }
    if (cur === anchor || seen.has(cur)) continue;
    seen.add(cur);
    const parents = parentsOf(root, cur);
    if (!parents.length) fail('ledger history does not start at the enrolled checkpoint');
    for (const p of parents) {
      const changes = git(root, ['diff-tree', '--no-commit-id', '--no-renames', '-z', '--raw', '--diff-filter=CDMRTUXB', '-r', p, cur]);
      if (changes.stdout.length) fail('ledger history changes or drops an earlier event');
      todo.push(p);
    }
  }
  if (!extendsCheckpoint) fail('ledger ref rewrote its last accepted checkpoint');
}

export function appendSharedFile(root, current, id, text) {
  const tree = treeAt(root, current);
  if (tree.has(id)) return current;
  tree.set(id, run(root, ['hash-object', '-w', '--stdin'], { input: text }));
  return writeTree(root, tree, [current]);
}

function writeTree(root, entries, parents) {
  const input = [...entries].sort(([a], [b]) => a < b ? -1 : 1)
    .map(([id, blob]) => '100644 blob ' + blob + '\t' + id + '\0').join('');
  return commit(root, run(root, ['mktree', '-z'], { input }), parents);
}

export function mergeSharedTips(root, local, incoming) {
  if (local === incoming) return local;
  if (git(root, ['merge-base', '--is-ancestor', local, incoming], { check: false }).status === 0) return incoming;
  if (git(root, ['merge-base', '--is-ancestor', incoming, local], { check: false }).status === 0) return local;
  const tree = treeAt(root, local);
  for (const [id, blob] of treeAt(root, incoming)) {
    if (tree.has(id) && tree.get(id) !== blob) fail('incompatible contents for the same event');
    tree.set(id, blob);
  }
  return writeTree(root, tree, [local, incoming]);
}

export function advanceRef(root, old, tip) {
  git(root, ['update-ref', '--no-deref', LEDGER_REF, tip, old ?? '0'.repeat(tip.length)]);
}
