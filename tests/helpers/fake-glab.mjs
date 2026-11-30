// A fake `glab` for the GitLab forge tests (#243), never the real API. `installFakeGlab(dir, host)`
// writes a `glab` that answers `glab api` from a routes file (`"<METHOD> <path>": response`;
// `{ seq: [a, b] }` answers a, then b), answers `glab config get <key> --host <host>` from
// `CONFIG <key> <host>` routes (unset: empty), and logs every argv. A call without
// `--hostname <host>` is refused, so a request that could carry the token anywhere else fails the test.

import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const STUB = `
const fs = require('node:fs');
const dir = process.env.FAKE_GLAB_DIR;
const argv = process.argv.slice(2);
fs.appendFileSync(dir + '/glab.log', JSON.stringify(argv) + '\\n');
const routes = JSON.parse(fs.readFileSync(dir + '/routes.json', 'utf8'));
if (argv[0] === 'config' && argv[1] === 'get') {
  process.stdout.write((routes['CONFIG ' + argv[2] + ' ' + argv[argv.indexOf('--host') + 1]] ?? '') + '\\n');
  process.exit(0);
}
if (argv[0] !== 'api') { process.stderr.write('fake glab: unsupported'); process.exit(2); }
let host = null, method = 'GET', path = null;
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--hostname') host = argv[++i];
  else if (a === '--method' || a === '-X') method = argv[++i];
  else if (a === '-H' || a === '-f' || a === '-F') i++;
  else if (!path) path = a;
}
if (host !== process.env.FAKE_GLAB_HOST) { process.stderr.write('fake glab: refused host ' + host); process.exit(3); }
const key = method + ' ' + path;
let r = routes[key];
if (r && Array.isArray(r.seq)) {
  const seqFile = dir + '/seq.json';
  const seq = fs.existsSync(seqFile) ? JSON.parse(fs.readFileSync(seqFile, 'utf8')) : {};
  const n = seq[key] ?? 0;
  seq[key] = n + 1;
  fs.writeFileSync(seqFile, JSON.stringify(seq));
  r = r.seq[Math.min(n, r.seq.length - 1)];
}
if (r === undefined) { process.stderr.write('glab: 404 Not Found'); process.exit(1); }
process.stdout.write(JSON.stringify(r));
`;

export function installFakeGlab(dir, host) {
  writeFileSync(join(dir, 'glab'), `#!${process.execPath}\n${STUB}`);
  chmodSync(join(dir, 'glab'), 0o755);
  writeFileSync(join(dir, 'routes.json'), '{}');
  process.env.FAKE_GLAB_DIR = dir;
  process.env.FAKE_GLAB_HOST = host;
  return {
    bin: join(dir, 'glab'),
    routes(map) {
      writeFileSync(join(dir, 'routes.json'), JSON.stringify(map));
      writeFileSync(join(dir, 'seq.json'), '{}');
    },
    calls: () => (existsSync(join(dir, 'glab.log')) ? readFileSync(join(dir, 'glab.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
  };
}

const API = JSON.parse(readFileSync(new URL('../fixtures/gitlab/api.json', import.meta.url), 'utf8'));

/** A GitLab API response from tests/fixtures/gitlab/api.json, with top-level fields overridden. */
export const glFixture = (name, over = {}) => ({ ...structuredClone(API[name]), ...over });
