// English sentences in strings are not SQL (#590): UPDATE and DELETE FROM need the statement's
// shape, and test names are never SQL. The same strings go through every language adapter.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, test } from 'node:test';
import generic from '../../../adapters/language/generic/index.mjs';
import { lexicalAnalyze } from '../../../adapters/language/python/lexical.mjs';
import { mapRepository } from '../../../runtime/graph/builder.mjs';
import * as K from '../../helpers/kernel.mjs';
import { extractOne, moduleAttrs } from './javascript/helpers.mjs';
import { EXTRACT_PY, hasPython } from './python/helpers.mjs';

after(() => K.cleanup());

const PROSE = [
  'delete from the context menu',
  'update the list, then set focus',
  'update an unscheduled pod group member, set NodeName',
  'Update the annotations on one or more resources. Then set the value.',
];
const SQL = [
  'update users set name = 1',
  'UPDATE t AS x SET a = 1',
  'UPDATE orders o SET total = 0 WHERE id = 1',
  'DELETE FROM t WHERE id = 1',
  'delete from sessions',
  'DELETE FROM sessions;',
  'DELETE FROM public.sessions s USING users u WHERE s.uid = u.id',
  'DELETE FROM jobs RETURNING id',
];
const ALL = [...PROSE, ...SQL];
const lit = (s) => JSON.stringify(s);

test('JavaScript: prose and test names are not SQL; statements are', () => {
  const src = [
    ...ALL.map((s, i) => `export const q${i} = ${lit(s)};`),
    "describe('delete from the users where', () => {",
    "  it.only('update the user set', () => {});",
    "  test('DELETE FROM t WHERE id = 1', () => {});",
    '});',
  ].join('\n');
  const sql = moduleAttrs(extractOne('src/q.ts', src), 'src/q.ts').sql ?? [];
  assert.deepEqual(sql.map((s) => s.text), SQL);
});

test('generic (Go, Ruby): prose and test names are not SQL; statements are', () => {
  const sqlOf = (path, text) => {
    const facts = generic.extract({ path, size: text.length, language: null, kind: 'source', blob: path }, text, { commit: 't', options: {} });
    return facts.find((f) => f.kind === 'node' && f.type === 'module')?.attrs.sql?.map((s) => s.text) ?? [];
  };
  const go = `package q\n\nvar (\n${ALL.map((s, i) => `\tq${i} = ${lit(s)}`).join('\n')}\n)\n`;
  assert.deepEqual(sqlOf('q.go', go), SQL);
  const rb = "describe 'delete from the users where' do\n  it \"DELETE FROM t WHERE id = 1\" do\n  end\nend\n";
  assert.deepEqual(sqlOf('spec/q_spec.rb', rb), []);
});

const py = `${ALL.map((s, i) => `q${i} = ${lit(s)}`).join('\n')}\n`;

test('Python (lexical reader): prose is not SQL; statements are', () => {
  assert.deepEqual(lexicalAnalyze('q.py', py).sql.map((s) => s.text), SQL);
});

test('Python (extract.py): prose is not SQL; statements are', (t) => {
  if (!hasPython) return t.skip('python3 not available');
  const r = spawnSync('python3', ['-I', '-S', EXTRACT_PY], { input: JSON.stringify([{ path: 'q.py', text: py }]), encoding: 'utf8', shell: false });
  assert.deepEqual(JSON.parse(r.stdout.split('\n')[0]).sql.map((s) => s.text), SQL);
});

test('the issue repository maps no table', async () => {
  const p = K.makeProject({
    files: {
      'package.json': '{ "name": "ui", "private": true }\n',
      'packages/ui/src/__tests__/menu.test.ts': [
        "describe('delete from the context menu', () => {",
        "  it('update the list, then set focus', () => { expect(1).toBe(1); });",
        '});',
        '',
      ].join('\n'),
    },
  });
  await mapRepository(p.ctx, { config: K.cfg({ mode: 'plan' }), configDigest: 'd', history: false });
  assert.deepEqual(p.ctx.store.all("SELECT id FROM nodes WHERE type = 'table'"), []);
});
