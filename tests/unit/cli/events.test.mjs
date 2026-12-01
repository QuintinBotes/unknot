import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import * as K from '../../helpers/kernel.mjs';
import { validateArtifact } from '../../../runtime/core/schema.mjs';

after(K.cleanup);
const root = join(K.REPO_ROOT, 'tests/fixtures/dotnet-events');
const files = Object.fromEntries(readdirSync(root).map((name) => [`src/${name}`, readFileSync(join(root, name), 'utf8')]));
const builtin = 'version: 1\nmode: plan\nmap: { staged: true }\n';
const config = builtin + 'events:\n  handler_interfaces: [Acme.IAcmeHandler, IDomainEventHandler]\n  publisher_methods: [IAcmeBus.Broadcast]\n';

function cli(project, ...args) {
  const result = spawnSync(process.execPath, [join(K.REPO_ROOT, 'bin/unknot'), ...args, '--cwd', project.dir, '--json'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout);
}

const row = (name, publishers, handlers) => ({
  id: `event:${name}`, event: name,
  publishers: publishers.map((path) => `src/${path}.cs`), handlers: handlers.map((path) => `src/${path}.cs`),
});

test('map and graph show C# notification, request, consumer, custom bus and outbox evidence', () => {
  const project = K.makeProject({ files, config });
  const result = cli(project, 'map');
  assert.equal(result.failure_count, 0);
  assert.deepEqual(cli(project, 'graph', 'nodes', 'event').nodes.map((node) => node.id), [
    'AllowanceCalculationOutbox', 'ChargePosted', 'CustomerJoined', 'DeclaredOnly', 'InventoryHeld', 'InvoiceOutbox', 'InvoicePosted', 'OrderPlaced', 'PaymentFailed', 'RepriceOrder',
    'ReservationCancelledEvent', 'ReservationsOutbox', 'StockMoved',
  ].map((name) => `event:${name}`));
  const order = cli(project, 'graph', 'node', 'event:OrderPlaced');
  assert.deepEqual(order.in.filter((edge) => edge.type === 'CONSUMES').map((edge) => edge.src).sort(),
    ['module:src/AuditHandler.cs', 'module:src/EmailHandler.cs']);
  const stock = cli(project, 'graph', 'node', 'event:StockMoved');
  assert.deepEqual(stock.in.filter((edge) => edge.type === 'CONSUMES').map((edge) => edge.src), ['module:src/Consumers.cs']);
  const outbox = cli(project, 'graph', 'edges', 'PUBLISHES', '--from', 'module:src/Outbox.cs', '--evidence');
  assert.deepEqual(outbox.map((edge) => [edge.dst, edge.evidence.map((e) => e.source_ref).sort()]), [
    ['event:InvoiceOutbox', ['src/Outbox.cs:10']],
    ['event:InvoicePosted', ['src/Outbox.cs:13']],
    ['event:OrderPlaced', ['src/Outbox.cs:7']],
    ['event:StockMoved', ['src/Outbox.cs:8', 'src/Outbox.cs:9']],
  ]);

  // Publish on a domain outbox: the built event when the arguments name one, else the outbox; payload shapes never become events.
  const domain = cli(project, 'graph', 'edges', 'PUBLISHES', '--from', 'module:src/DomainOutbox.cs', '--evidence');
  assert.deepEqual(domain.map((edge) => [edge.dst, edge.evidence.map((e) => e.source_ref).sort()]), [
    ['event:AllowanceCalculationOutbox', ['src/DomainOutbox.cs:21']],
    ['event:ChargePosted', ['src/DomainOutbox.cs:11']],
    ['event:ReservationCancelledEvent', ['src/DomainOutbox.cs:9']],
    ['event:ReservationsOutbox', ['src/DomainOutbox.cs:10']],
  ]);

  const catalogue = cli(project, 'architecture');
  assert.deepEqual(catalogue.events.rows, [
    row('AllowanceCalculationOutbox', ['DomainOutbox'], []),
    row('ChargePosted', ['DomainOutbox'], []),
    row('CustomerJoined', [], ['Consumers']),
    row('DeclaredOnly', [], []),
    row('InventoryHeld', [], ['Consumers']),
    row('InvoiceOutbox', ['Outbox'], []),
    row('InvoicePosted', ['Outbox'], ['Consumers']),
    row('OrderPlaced', ['Dispatch', 'Outbox'], ['AuditHandler', 'EmailHandler']),
    row('PaymentFailed', ['Dispatch'], ['Consumers']),
    row('RepriceOrder', ['Dispatch'], ['AuditHandler']),
    row('ReservationCancelledEvent', ['DomainOutbox'], []),
    row('ReservationsOutbox', ['DomainOutbox'], []),
    row('StockMoved', ['Dispatch', 'Outbox'], ['Consumers']),
  ]);
  const path = '.unknot/docs/architecture/unknot-events.md';
  assert.ok(catalogue.written.includes(path));
  const page = readFileSync(join(project.dir, path), 'utf8');
  assert.match(page, /\| OrderPlaced \| src\/Dispatch\.cs, src\/Outbox\.cs \| src\/AuditHandler\.cs, src\/EmailHandler\.cs \|/);
  assert.match(page, /\| PaymentFailed \| src\/Dispatch\.cs \| src\/Consumers\.cs \|/);
  assert.match(page, /\| StockMoved \| src\/Dispatch\.cs, src\/Outbox\.cs \| src\/Consumers\.cs \|/);
  assert.match(page, /\| InvoiceOutbox \| src\/Outbox\.cs \| — \|/);
  const payment = cli(project, 'graph', 'edges', 'CONSUMES', '--to', 'event:PaymentFailed', '--evidence');
  assert.deepEqual(payment[0].evidence.map((e) => e.source_ref).sort(), ['src/Consumers.cs:7', 'src/Consumers.cs:9']);
  assert.deepEqual(cli(project, 'architecture', 'src/EmailHandler.cs').events.rows, [row('OrderPlaced', [], ['EmailHandler'])]);
});

test('changing event configuration invalidates extraction for unchanged C# files', () => {
  const project = K.makeProject({ files, config: builtin });
  cli(project, 'map');
  assert.deepEqual(cli(project, 'graph', 'edges', 'PUBLISHES', '--to', 'event:PaymentFailed'), []);
  const path = join(project.ctx.paths.base, 'config.yaml');
  writeFileSync(path, config);
  K.configMod.recordAcceptedConfig(project.ctx, config, 'human:test');
  cli(project, 'map');
  assert.deepEqual(cli(project, 'graph', 'edges', 'PUBLISHES', '--to', 'event:PaymentFailed').map((e) => e.src), ['module:src/Dispatch.cs']);
  writeFileSync(path, builtin);
  K.configMod.recordAcceptedConfig(project.ctx, builtin, 'human:test');
  cli(project, 'map');
  assert.deepEqual(cli(project, 'graph', 'edges', 'PUBLISHES', '--to', 'event:PaymentFailed'), []);
});

test('the event config schema accepts named extensions and rejects malformed ones', () => {
  const validate = (events) => validateArtifact('config', { version: 1, events }).valid;
  assert.equal(validate({ handler_interfaces: ['Acme.IAcmeHandler'], publisher_methods: ['IAcmeBus.Broadcast', 'Raise'] }), true);
  assert.equal(validate({ handler_interfaces: 'IAcmeHandler' }), false);
  assert.equal(validate({ publisher_methods: ['Publish.*'] }), false);
  assert.equal(validate({ publisher_methods: ['Publish', 'Publish'] }), false);
  assert.equal(validate({ handlers: ['IAcmeHandler'] }), false);
});
