// Exercise the published JSON and Markdown through the corpus harness with a local Git repository.
import '../../helpers/git-env.mjs';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkTmp } from '../../helpers/tmp.mjs';
import { document, ROLE, sym, writeIndex } from '../../helpers/scip.mjs';

test('accuracy reports partial semantic coverage and inventories findings outside the sample', () => {
  const dir = mkTmp(join(tmpdir(), 'uk-accuracy-coverage-'));
  const src = join(dir, 'repo');
  mkdirSync(src);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: src, encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(src, 'Shop.csproj'), '<Project Sdk="Microsoft.NET.Sdk"/>');
  for (const name of ['One', 'Two']) {
    const statements = Array.from({ length: 110 }, (_, i) => '        n += ' + i + ';').join('\n');
    writeFileSync(join(src, name + '.cs'), `namespace Shop;\npublic class ${name}\n{\n    public int Sum${name}(int n)\n    {\n${statements}\n        return n;\n    }\n}\n`);
  }
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const sha = git('rev-parse', 'HEAD');
  const corpus = join(dir, 'corpus.json');
  writeFileSync(corpus, JSON.stringify({ repositories: [{ name: 'shop', language: 'csharp', url: src, sha }] }));
  const out = join(dir, 'out');
  const script = fileURLToPath(new URL('../../../scripts/accuracy.mjs', import.meta.url));
  const run = () => execFileSync(process.execPath, [script, '--corpus', corpus, '--work', join(dir, 'work'), '--out', out, '--sample', '1', '--no-recall']);
  run();
  const readRepo = () => JSON.parse(readFileSync(join(out, 'accuracy.json'), 'utf8')).repositories[0];
  assert.equal(readRepo().coverage.find((c) => c.language === 'csharp').quality, 'lexical');
  const checkout = join(dir, 'work', 'shop@' + sha.slice(0, 12), 'src');
  writeIndex(join(checkout, 'index.scip'), { documents: [document({ path: 'One.cs', occurrences: [
    { range: [1, 13, 16], symbol: sym('Shop', 'One'), roles: ROLE.Definition },
  ] })] });
  run();
  const repo = readRepo();
  const cs = repo.coverage.find((c) => c.language === 'csharp');
  assert.deepEqual(cs.qualities, { lexical: 1, semantic: 1 });
  assert.equal(repo.scip_coverage.csharp.quality, 'semantic');
  assert.equal(repo.finding_inventory.length, repo.findings);
  assert.equal(repo.sample, 1);
  assert.ok(repo.finding_inventory.length > repo.sample);
  assert.match(readFileSync(join(out, 'accuracy.md'), 'utf8'), /shop \| csharp \| 2 \| 1 \| lexical \(1\), semantic \(1\)/);
});
