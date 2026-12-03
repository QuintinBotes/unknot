// A slice that touches an API or event contract proves it stays backward compatible (#535).
// Plan, apply and verify a slice over an OpenAPI document and a protobuf file.

import '../helpers/git-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { mkTmp } from '../helpers/tmp.mjs';

process.env.UNKNOT_HOME = mkTmp(join(tmpdir(), 'uk-home-'));
delete process.env.CLAUDECODE;

// A stand-in for oasdiff: `breaking <base> <head>` fails when the head lost the `owner` property. It
// also fails unless the head comes as ./<path>, so a file name starting with '-' cannot read as an option.
const bin = mkTmp(join(tmpdir(), 'uk-contract-bin-'));
writeFileSync(join(bin, 'fake-oasdiff'), '#!/bin/sh\ncase "$3" in ./*) ;; *) echo "head is not ./<path>" >&2; exit 3;; esac\nif grep -q owner "$2" && ! grep -q owner "$3"; then echo "removed owner" >&2; exit 1; fi\n');
chmodSync(join(bin, 'fake-oasdiff'), 0o755);
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;

const { openProject } = await import('../../runtime/context.mjs');
const { loadConfig, recordAcceptedConfig } = await import('../../runtime/policy/config.mjs');
const { mapRepository } = await import('../../runtime/graph/builder.mjs');
const { createCampaign } = await import('../../runtime/plan/campaign.mjs');
const { generateApproverKey, loadApproverKey } = await import('../../runtime/core/keys.mjs');
const { recordApproval } = await import('../../runtime/policy/approvals.mjs');
const { currentBinding, finishApply, loadSlice, startApply } = await import('../../runtime/apply/apply.mjs');
const { verifySlice } = await import('../../runtime/verify/verify.mjs');
const { startRun } = await import('../../runtime/state/runs.mjs');
const { stringifyYAML } = await import('../../runtime/core/yaml.mjs');
const { head } = await import('../../runtime/apply/git.mjs');

const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
const PASS = 'correct horse battery';
const PUB = generateApproverKey('alice', PASS);

const OPENAPI = `openapi: 3.0.3
info: { title: Pets, version: '1' }
paths:
  /pets: { $ref: './paths/pets.yaml' }
  /pets/{id}:
    get:
      parameters:
        - { name: id, in: path, required: true, schema: { type: string } }
        - { name: tag, in: query, schema: { type: string } }
      responses:
        '200':
          description: one pet
          content:
            application/json:
              schema:
                type: object
                required: [id]
                properties:
                  id: { type: string }
                  owner: { type: string }
`;
const PROTO = `syntax = "proto3";
package pets.v1;
service Pets {
  rpc GetPet(GetPetRequest) returns (Pet) {}
}
message GetPetRequest { string id = 1; }
message Pet {
  string id = 1;
  string owner = 2;
}
`;

async function project(commands = {}) {
  const dir = mkTmp(join(tmpdir(), 'uk-contract-proj-'));
  mkdirSync(join(dir, 'api'), { recursive: true });
  writeFileSync(join(dir, 'api/openapi.yaml'), OPENAPI);
  writeFileSync(join(dir, 'api/pets.proto'), PROTO);
  writeFileSync(join(dir, 'api/notes.md'), '# Notes\n');
  mkdirSync(join(dir, 'api/schemas'));
  writeFileSync(join(dir, 'api/schemas/pet.yaml'), 'type: object\nproperties:\n  owner: { type: string }\n');
  mkdirSync(join(dir, 'api/paths'));
  writeFileSync(join(dir, 'api/paths/pets.yaml'), "get:\n  responses: { '200': { description: all pets } }\npost:\n  responses: { '201': { description: added } }\n");
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
  g(dir, 'init', '-q');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'init');
  const ctx = openProject(dir, { create: true });
  writeFileSync(join(dir, '.unknot/config.yaml'), stringifyYAML({ version: 1, mode: 'assist', protected_paths: [], commands, approvers: { alice: { roles: ['code-owner', 'affected-owner', 'security-owner', 'data-owner'], public_key: PUB } } }));
  g(dir, 'add', '-A');
  g(dir, 'commit', '-qm', 'unknot config');
  recordAcceptedConfig(ctx, readFileSync(join(dir, '.unknot/config.yaml'), 'utf8'), 'human:test');
  return { dir, ctx, cfg: loadConfig(ctx) };
}

/** Plan a slice changing `paths`, let `edit` change its worktree, verify, and return the contract obligation and its result. */
async function verifyContract(paths, edit, { commands, draft = {} } = {}) {
  const { dir, ctx, cfg } = await project(commands);
  const [planned] = createCampaign(ctx, { config: cfg.config, actor: 'model:main', objective: 'Evolve the pets API', proposal: { slices: [{ objective: 'Evolve', scope: { include: ['api/**'], exclude: [] }, changes: paths.map((path) => ({ path, operation: 'modify', description: 'edit' })), invariants: ['Consumers keep working'], ...draft }] } }).slices;
  const obligation = ctx.store.all('SELECT * FROM proof_obligations WHERE slice_id = ?', planned.id).map((o) => JSON.parse(o.body)).find((o) => o.kind === 'contract');
  const s0 = loadSlice(ctx, planned.id);
  const key = loadApproverKey('alice', PASS);
  for (const role of s0.body.approvals) recordApproval(ctx, { config: cfg.config, slice: s0, binding: currentBinding(ctx, s0, 'plan', { cfg, commit: head(dir) }), role, approver: 'alice', privateKey: key });
  await mapRepository(ctx, { config: cfg.config, configDigest: cfg.digest });
  const run = startRun(ctx, { command: 'apply', actor: 'model:main', slice_id: planned.id, config: cfg.config, configDigest: cfg.digest });
  await startApply(ctx, { cfg, run, sliceId: planned.id, actor: 'model:main' });
  edit(loadSlice(ctx, planned.id).worktree);
  await finishApply(ctx, { cfg, run, sliceId: planned.id, actor: 'model:main' });
  const v = await verifySlice(ctx, { cfg, run, sliceId: planned.id, actor: 'model:main' });
  return { obligation, result: v.results.find((r) => r.id === obligation?.id), state: v.state, waiting: v.waiting_for_human };
}

const edit = (path, from, to) => (wt) => writeFileSync(join(wt, path), readFileSync(join(wt, path), 'utf8').replace(from, to));

test('removing an OpenAPI response property fails the obligation and names the property', async () => {
  const { obligation, result, state } = await verifyContract(['api/openapi.yaml'], edit('api/openapi.yaml', /\n {18}owner: \{ type: string \}/, ''));
  assert.equal(obligation.builtin, 'contract-breaking');
  assert.equal(obligation.requires_human, false);
  assert.equal(result.verdict, 'fail');
  assert.match(result.detail, /api\/openapi\.yaml: removed paths\.\/pets\/\{id\}\.get\.responses\.200\.content\.application\/json\.schema\.properties\.owner/);
  assert.equal(state, 'VERIFICATION_FAILED');
});

test('adding an optional OpenAPI property passes; requiring a request parameter fails, requiring a response property does not', async () => {
  const added = await verifyContract(['api/openapi.yaml'], edit('api/openapi.yaml', 'owner: { type: string }', 'owner: { type: string }\n                  name: { type: string }'));
  assert.equal(added.result.verdict, 'pass', added.result.detail);
  assert.equal(added.result.detail, '1 contract file(s) changed compatibly');
  const required = await verifyContract(['api/openapi.yaml'], edit('api/openapi.yaml', 'in: query,', 'in: query, required: true,'));
  assert.equal(required.result.verdict, 'fail');
  assert.match(required.result.detail, /GET \/pets\/\{id\} parameter query\.tag: optional → required/);
  // A response that promises a property every time breaks no client.
  const promised = await verifyContract(['api/openapi.yaml'], edit('api/openapi.yaml', 'required: [id]', 'required: [id, owner]'));
  assert.equal(promised.result.verdict, 'pass', promised.result.detail);
});

test('a schema split out of a contract is a contract too: removing its property fails', async () => {
  const { obligation, result } = await verifyContract(['api/schemas/pet.yaml'], edit('api/schemas/pet.yaml', '  owner: { type: string }\n', ''));
  assert.equal(obligation.builtin, 'contract-breaking');
  assert.equal(result.verdict, 'fail');
  assert.match(result.detail, /api\/schemas\/pet\.yaml: removed properties\.owner/);
});

test('a path item $ref\'d into its own file is a contract too: removing its operation fails (#571)', async () => {
  const { obligation, result } = await verifyContract(['api/paths/pets.yaml'], edit('api/paths/pets.yaml', /post:\n.*\n/, ''));
  assert.equal(obligation.builtin, 'contract-breaking');
  assert.equal(result.verdict, 'fail');
  assert.match(result.detail, /api\/paths\/pets\.yaml: removed POST/);
});

test('removing or renaming a proto field fails the obligation and names the field', async () => {
  const removed = await verifyContract(['api/pets.proto'], edit('api/pets.proto', '  string owner = 2;\n', ''));
  assert.equal(removed.result.verdict, 'fail');
  assert.match(removed.result.detail, /api\/pets\.proto: removed field Pet\.owner/);
  const renamed = await verifyContract(['api/pets.proto'], edit('api/pets.proto', 'string owner = 2;', 'string keeper = 2;'));
  assert.equal(renamed.result.verdict, 'fail');
  assert.match(renamed.result.detail, /removed field Pet\.owner/);
  const added = await verifyContract(['api/pets.proto'], edit('api/pets.proto', 'string owner = 2;', 'string owner = 2;\n  string name = 3;'));
  assert.equal(added.result.verdict, 'pass', added.result.detail);
});

test('a slice that touches no contract has no contract obligation', async () => {
  const { obligation, state } = await verifyContract(['api/notes.md'], edit('api/notes.md', '# Notes', '# Notes\n\nMore.'));
  assert.equal(obligation, undefined);
  assert.notEqual(state, 'VERIFICATION_FAILED');
});

test('a patch that changes a contract its plan did not name is sent back to be replanned', async () => {
  await assert.rejects(verifyContract(['api/notes.md'], edit('api/pets.proto', '  string owner = 2;\n', '')), /changes the contract api\/pets\.proto, which the approved plan did not name; replan/);
});

test('a configured contract_breaking_<format> command decides instead of the built-in diff', async () => {
  const commands = { contract_breaking_openapi: ['fake-oasdiff', 'breaking', '{base}', '{head}'] };
  const removed = await verifyContract(['api/openapi.yaml'], edit('api/openapi.yaml', /\n {18}owner: \{ type: string \}/, ''), { commands });
  assert.equal(removed.result.verdict, 'fail');
  assert.match(removed.result.detail, /api\/openapi\.yaml: fake-oasdiff reports a breaking change \(exit 1\)/);
  // The tool is the judge: a change the built-in diff would flag passes when the tool accepts it.
  const required = await verifyContract(['api/openapi.yaml'], edit('api/openapi.yaml', 'in: query,', 'in: query, required: true,'), { commands });
  assert.equal(required.result.verdict, 'pass', required.result.detail);
});

test('a declared versioned break makes the obligation a person\'s to confirm, never a machine pass', async () => {
  const { obligation, result, state, waiting } = await verifyContract(['api/pets.proto'], edit('api/pets.proto', '  string owner = 2;\n', ''), { draft: { contract_break: 'pets.v2' } });
  assert.equal(obligation.requires_human, true);
  assert.equal(obligation.builtin, null);
  assert.match(obligation.description, /versioned contract break \(pets\.v2\)/);
  assert.equal(result, undefined);
  assert.ok(waiting.some((w) => w.id === obligation.id));
  assert.notEqual(state, 'REVIEW_READY');
});
