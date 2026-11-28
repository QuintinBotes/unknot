// Compare Git trees to name differing paths, including binary files, modes and deletions.
import { git } from '../apply/git.mjs';
import { transformPatch } from '../apply/transform.mjs';
import { nowISO } from '../core/clock.mjs';
import { digest } from '../core/canonical.mjs';

export async function verifyTransform({ ctx, config, slice, run }) {
  const baseline = slice.baseline_commit;
  const transformDigest = digest(slice.body.transform);
  const finished = ctx.store.get("SELECT payload FROM events WHERE type='apply.finished' AND slice_id=? AND json_extract(payload,'$.diff_hash')=? ORDER BY seq DESC LIMIT 1", slice.id, slice.diff_hash);
  const source = JSON.parse(finished?.payload ?? '{}');
  const original = ctx.store.get("SELECT record FROM evidence WHERE id=? AND slice_id=? AND verdict='pass'", source.execution ?? '', slice.id);
  const first = JSON.parse(original?.record ?? '{}');
  if (first.kind !== 'transform' || first.baseline !== baseline || first.transform_digest !== transformDigest || first.diff_hash !== source.transform_diff_hash) {
    return { verdict: 'fail', detail: 'The initial transform execution does not match this plan and base.', data: {} };
  }
  const replay = await transformPatch(ctx, { config, slice, base: baseline, run, verify: true });
  ctx.store.insert('evidence', { id: replay.record.id, obligation_id: null, slice_id: slice.id, run_id: run.id,
    record: { ...replay.record, kind: 'transform-replay', baseline, transform_digest: transformDigest, diff_hash: replay.diff_hash },
    verdict: replay.record.verdict, diff_hash: replay.diff_hash, at: nowISO() });
  const actual = git(slice.worktree, ['write-tree']).stdout.trim();
  const different = (a, b) => git(ctx.root, ['diff', '--no-renames', '--name-only', '-z', a, b, '--']).stdout.split('\0').filter(Boolean);
  const paths = new Set(different(replay.treeId, actual));
  if (first.diff_hash !== replay.rawHash && /^[0-9a-f]{40,64}$/.test(first.result_tree)) {
    for (const path of different(first.result_tree, replay.rawTree)) paths.add(path);
  }
  const ok = source.produced_by === 'transform' && first.diff_hash === replay.rawHash && replay.diff_hash === slice.diff_hash && !paths.size;
  const differing = [...paths].sort();
  return { verdict: ok ? 'pass' : 'fail', detail: ok ? 'Independent replay produced the staged patch.' : 'Transform output differs from the staged or initial patch: ' + differing.join(', '),
    data: { baseline, transform_digest: transformDigest, original_diff_hash: first.diff_hash, replayed_raw_hash: replay.rawHash,
      replayed_diff_hash: replay.diff_hash, staged_diff_hash: slice.diff_hash, differing_paths: differing, execution: replay.record.id } };
}
