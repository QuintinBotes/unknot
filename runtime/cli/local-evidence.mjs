import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { UnknotError } from '../core/errors.mjs';
import { isSecretPath, resolveInside, toPosix } from '../core/paths.mjs';

/** The repository-relative path of a file the person named, or a refusal. */
export function inputPath(ctx, file) {
  const { abs, rel } = resolveInside(ctx.root, file);
  const state = toPosix(relative(ctx.root, ctx.paths.base));
  const inState = rel === '.unknot' || rel.startsWith('.unknot/') || (!state.startsWith('..') && !isAbsolute(state) && state !== '' && (rel === state || rel.startsWith(`${state}/`)));
  if (inState) throw new UnknotError('UK_POLICY_DENIED', `${rel} is inside Unknot's own state directory; import a file you exported elsewhere in the repository`);
  if (isSecretPath(rel)) throw new UnknotError('UK_POLICY_DENIED', `${rel} is a credential path`);
  return { abs, rel };
}

export function readManifest(ctx, file, { withDigest = false } = {}) {
  const { abs, rel } = inputPath(ctx, file);
  const stat = statSync(abs);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new UnknotError('UK_SCHEMA_INVALID', 'expected a regular JSON file of at most 16 MiB');
  const bytes = readFileSync(abs);
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    return withDigest ? { value, rel, digest: createHash('sha256').update(bytes).digest('hex') } : value;
  } catch {
    throw new UnknotError('UK_SCHEMA_INVALID', `${rel} contains invalid JSON`);
  }
}
