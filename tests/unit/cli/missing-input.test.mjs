// A flag, scope, node, campaign or number that does not exist is said, never treated as success (#444, #445).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { parseArgs } from '../../../runtime/cli/util.mjs';

after(() => K.cleanup());
const p = K.makeProject({ files: { 'src/a.js': 'export const a = 1;\n', 'infra/main.tf': 'resource "aws_sqs_queue" "q" {}\n' } });
const unknot = (...args) => {
  const r = spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin', 'unknot'), ...args, '--cwd', p.dir], { encoding: 'utf8', env: { ...process.env, UNKNOT_HOME: p.home } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test('every flag the runtime reads is a known flag, and an unknown one is a usage error', () => {
  const files = readdirSync(join(K.REPO_ROOT, 'runtime'), { recursive: true }).filter((f) => f.endsWith('.mjs'));
  const read = files.flatMap((f) => {
    const text = readFileSync(join(K.REPO_ROOT, 'runtime', f), 'utf8');
    return [...text.matchAll(/\bflags(?:\.|\[')([a-z][a-z_-]*)|(?:intFlag|listFlag)\(flags, '([a-z_]+)'/g)].map((m) => m[1] ?? m[2]);
  });
  for (const flag of new Set(read)) if (flag !== 'length') assert.doesNotThrow(() => parseArgs([`--${flag.replace(/_/g, '-')}=1`]), flag);

  const typo = unknot('diagnose', '--fail-onn', 'new:high');
  assert.equal(typo.code, 2);
  assert.match(typo.err, /UK_USAGE: unknown flag --fail-onn\. Did you mean --fail-on\?/);
  assert.deepEqual(parseArgs(['x', '--', '--nope']).positional, ['x', '--nope'], 'words after -- are not flags');
});

test('a scope that selects nothing is warned about', () => {
  assert.equal(unknot('map').code, 0);
  for (const command of ['diagnose', 'security', 'database', 'architecture']) {
    assert.match(unknot(command, 'nope/').err, /scope "nope\/" matched 0 of \d+ modules/, command);
    assert.doesNotMatch(unknot(command, 'infra/').err, /matched 0/, `${command}: a scope of resources alone matches`);
  }
  assert.match(unknot('map', 'nope/').err, /scope "nope\/" matched no file/);
  assert.match(unknot('map', 'nope/', '--replace').err, /scope "nope\/" matched no file/);
  assert.doesNotMatch(unknot('map', '--replace', 'src').err, /matched no file/);
});

test('a missing node, campaign or id is an error, and --limit takes a number', () => {
  for (const [args, code, message] of [
    [['graph', 'node', 'nope'], 1, /UK_NOT_FOUND: no node nope/],
    [['status', 'CMP-9999'], 1, /UK_NOT_FOUND: unknown campaign CMP-9999/],
    [['next', 'CMP-9999'], 1, /UK_NOT_FOUND: unknown campaign CMP-9999/],
    [['explain'], 2, /usage: unknot explain/],
    [['diagnose', '--limit', 'abc'], 1, /--limit needs a non-negative integer/],
    [['database', '--limit', 'abc'], 1, /--limit needs a non-negative integer/],
  ]) {
    const r = unknot(...args);
    assert.equal(r.code, code, args.join(' '));
    assert.match(r.err, message);
  }
  assert.equal(JSON.parse(unknot('graph', 'node', 'nope', '--json').out).error.code, 'UK_NOT_FOUND');
});

test('an unknown --only, a bad --max-nodes and a missing argument are errors (#460)', () => {
  for (const [args, code, message] of [
    [['diagnose', '--only', 'nope'], 1, /--only nope: no such detector group or finding kind; the groups are .*module/],
    [['diagnose', '--only', 'module.nope'], 1, /no such detector group/],
    [['diagnose', '--only', 'module,'], 1, /no such detector group/],
    [['architecture', '--max-nodes', 'abc'], 1, /--max-nodes needs a whole number of at least 1/],
    [['graph', 'cycles', '--max-cycles', 'abc'], 1, /--max-cycles needs a whole number/],
    [['slice'], 2, /usage: unknot slice/],
    [['rollback'], 2, /usage: unknot rollback/],
    [['exec'], 2, /usage: unknot exec/],
    [['graph', 'node'], 2, /usage: unknot graph node/],
  ]) {
    const r = unknot(...args);
    assert.equal(r.code, code, `${args.join(' ')}: ${r.err}`);
    assert.match(r.err, message);
  }
  assert.equal(unknot('diagnose', '--only', 'module,local').code, 0);
  const only = JSON.parse(unknot('diagnose', '--only', 'code.long-function', '--json').out).findings;
  assert.ok(only.every((f) => f.kind === 'code.long-function'), 'a kind keeps that kind');
});
