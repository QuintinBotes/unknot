// Exercise the published JSON and Markdown through the corpus harness with a local Git repository.
import '../../helpers/git-env.mjs';
import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkTmp } from '../../helpers/tmp.mjs';
import { document, ROLE, sym, writeIndex } from '../../helpers/scip.mjs';

function fixture() {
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
  const work = join(dir, 'work');
  const root = join(work, 'shop@' + sha.slice(0, 12));
  const labels = join(dir, 'labels');
  mkdirSync(labels);
  const args = [script, '--corpus', corpus, '--work', work, '--out', out, '--labels', labels, '--sample', '1'];
  const run = (...flags) => execFileSync(process.execPath, [...args, ...flags], { encoding: 'utf8' });
  const readReport = () => JSON.parse(readFileSync(join(out, 'accuracy.json'), 'utf8'));
  return { dir, out, labels, sha, root, args, run, readReport };
}

function supplyIndex(checkout, paths) {
  writeIndex(join(checkout, 'index.scip'), { documents: paths.map((path) => document({ path, occurrences: [
    { range: [1, 13, 16], symbol: sym('Shop', basename(path, '.cs')), roles: ROLE.Definition },
  ] })) });
}

test('accuracy reports partial semantic coverage and inventories findings outside the sample', () => {
  const { root, run, readReport, out } = fixture();
  run('--no-recall');
  assert.equal(readReport().repositories[0].coverage.find((c) => c.language === 'csharp').quality, 'lexical');
  supplyIndex(join(root, 'src'), ['One.cs']);
  run('--no-recall');
  const repo = readReport().repositories[0];
  const cs = repo.coverage.find((c) => c.language === 'csharp');
  assert.deepEqual(cs.qualities, { lexical: 1, semantic: 1 });
  assert.equal(repo.scip_coverage.csharp.quality, 'semantic');
  assert.equal(repo.finding_inventory.length, repo.findings);
  assert.equal(repo.sample, 1);
  assert.ok(repo.finding_inventory.length > repo.sample);
  assert.match(readFileSync(join(out, 'accuracy.md'), 'utf8'), /shop \| csharp \| 2 \| 1 \| lexical \(1\), semantic \(1\)/);
});

test('offline tiers distinguish missing tooling, unlabelled samples and uncovered seeds from measured results', () => {
  const { args, dir, root, labels, sha, run, readReport, out } = fixture();
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(bin, 'git'));
  const semantic = (...flags) => spawnSync(process.execPath, [...args, '--tier', 'semantic', ...flags], {
    encoding: 'utf8', env: { ...process.env, PATH: bin },
  });
  const skipped = (flags, reason) => {
    const result = semantic(...flags);
    assert.equal(result.status, 1, result.stderr);
    assert.match(readReport().repositories[0].skipped, reason);
    assert.equal(readReport().precision, undefined);
    assert.equal(readReport().recall, undefined);
  };
  skipped(['--no-recall'], /scip-dotnet is not installed.*Prepare the pinned checkout/);
  run('--no-recall');
  skipped(['--no-recall'], /scip-dotnet is not installed on PATH/);
  supplyIndex(join(root, 'src'), ['One.cs']);
  run('--tier', 'lexical', '--no-recall');
  const lexical = readReport();
  assert.equal(lexical.tier, 'lexical');
  assert.equal(lexical.repositories[0].coverage.find((c) => c.language === 'csharp').quality, 'lexical');
  skipped(['--no-recall'], /Label the 1 sampled findings/);
  const sample = JSON.parse(readFileSync(join(out, 'samples', 'shop@' + sha + '.json'), 'utf8'));
  writeFileSync(join(labels, 'shop@' + sha + '.json'), JSON.stringify({ [sample[0].fingerprint]: 'true' }));
  run('--tier', 'lexical', '--prepare-seeds');
  skipped([], /scip-dotnet is not installed on PATH/);
  const seeded = join(root, 'seeded-csharp');
  supplyIndex(seeded, ['One.cs']);
  skipped([], /seeded index does not cover unknot_seed/);
  const seedPaths = readdirSync(join(seeded, 'unknot_seed')).map((name) => 'unknot_seed/' + name);
  supplyIndex(seeded, ['One.cs', ...seedPaths]);
  const result = semantic();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readReport().repositories[0].precision.labelled, 1);
  assert.equal(readReport().repositories[0].recall[0].results.length, 4);
  writeFileSync(join(root, 'src', 'One.cs'), 'class Modified {}');
  skipped(['--no-recall'], /checkout has local changes: One.cs/);
});
