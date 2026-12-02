import assert from 'node:assert/strict';
import { test } from 'node:test';
import { removedLines, removedPublic } from '../../../runtime/verify/public-lines.mjs';

const CS = [
  'namespace Shop;',                                   // 1
  '',                                                  // 2
  'public interface IConfig',                          // 3
  '{',                                                 // 4
  '    IMailer Mailer { get; }',                       // 5  interface member: public
  '    ICache Cache { get; }',                         // 6
  '}',                                                 // 7
  '',                                                  // 8
  'public class Config : IConfig',                     // 9
  '{',                                                 // 10
  '    public IMailer Mailer { get; }',                // 11
  '    public ICache Cache { get; }',                  // 12
  '    private int _count;',                           // 13
  '    public Config(',                                // 14
  '        IMailer mailer,',                           // 15 public constructor parameter
  '        ICache cache',                              // 16
  '    )',                                             // 17
  '    {',                                             // 18
  '        Mailer = mailer;',                          // 19 body: not API
  '        Cache = cache;',                            // 20
  '    }',                                             // 21
  '    private void Tick() { _count++; }',             // 22
  '}',                                                // 23
].join('\n');

test('C#: interface members, public members and public signature parameters are public; bodies and private members are not (#500)', () => {
  const pub = (lines) => removedPublic('csharp', CS, lines).map((p) => p.line);
  assert.deepEqual(pub([5]), [5], 'interface member');
  assert.deepEqual(pub([12]), [12], 'public property');
  assert.deepEqual(pub([16]), [16], 'constructor parameter');
  assert.deepEqual(pub([13, 19, 20, 22]), [], 'private field, constructor body, private method');
  assert.deepEqual(pub([6, 12, 16, 20]), [6, 12, 16]);
});

test('Java and Go read their own visibility rules; an unknown language is unjudged (#500)', () => {
  const java = 'public interface Repo {\n    Item find(long id);\n}\nclass Impl implements Repo {\n    public Item find(long id) { return null; }\n    void helper() {}\n}\n';
  assert.deepEqual(removedPublic('java', java, [2, 5, 6]).map((p) => p.line), [2, 5]);
  const go = 'package shop\n\nfunc Exported() {}\nfunc unexported() {}\ntype Item struct{}\n';
  assert.deepEqual(removedPublic('go', go, [3, 4, 5]).map((p) => p.line), [3, 5]);
  assert.equal(removedPublic('haskell', 'x = 1\n', [1]), null);
});

test('removedLines reads old-side line numbers per file from a unified diff (#500)', () => {
  const patch = [
    'diff --git a/src/Config.cs b/src/Config.cs',
    'index 1..2 100644',
    '--- a/src/Config.cs',
    '+++ b/src/Config.cs',
    '@@ -5,3 +5,2 @@ public interface IConfig',
    '     IMailer Mailer { get; }',
    '-    ICache Cache { get; }',
    ' }',
    '@@ -14,4 +13,3 @@ public class Config',
    '     public Config(',
    '         IMailer mailer,',
    '-        ICache cache',
    '+        IMailer other',
    '     )',
    'diff --git a/README.md b/README.md',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');
  const r = removedLines(patch);
  assert.deepEqual(r.get('src/Config.cs'), [6, 16]);
  assert.deepEqual(r.get('README.md'), [1]);
});

test('the api check asks a person when a C# public declaration is removed, and never reports it preserved (#500)', async () => {
  await import('../../helpers/git-env.mjs');
  const K = await import('../../helpers/kernel.mjs');
  const { CHECKS } = await import('../../../runtime/verify/checks.mjs');
  const { git } = await import('../../../runtime/apply/git.mjs');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const p = K.makeProject({ files: { 'src/Config.cs': CS } });
  const base = K.git(p.dir, 'rev-parse', 'HEAD').trim();
  const pair = { before: { node: () => null }, after: { node: () => null } };
  const run = async (text) => {
    writeFileSync(join(p.dir, 'src/Config.cs'), text);
    git(p.dir, ['add', '--', 'src']);
    const patch = git(p.dir, ['diff', '--cached', '--no-ext-diff', '--no-textconv', base, '--', 'src']).stdout;
    return CHECKS.api({ pair, changes: [{ status: 'M', path: 'src/Config.cs' }], patch, slice: { worktree: p.dir, baseline_commit: base } });
  };
  const gone = await run(CS.split('\n').filter((l) => !/ICache Cache|ICache cache/.test(l)).join('\n').replace('IMailer mailer,', 'IMailer mailer'));
  assert.equal(gone.verdict, 'inconclusive');
  assert.equal(gone.needsHuman, true);
  assert.match(gone.detail, /csharp, whose public surface Unknot does not model/);
  assert.match(gone.detail, /src\/Config\.cs:6 ICache Cache \{ get; \}/);
  const body = await run(CS.replace('Cache = cache;', 'Cache = cache ?? throw new System.ArgumentNullException();'));
  assert.equal(body.verdict, 'pass');
  assert.match(body.detail, /csharp: public surface not modelled, and no public declaration was removed or changed/);
  K.cleanup();
});
