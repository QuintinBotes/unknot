import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyse } from '../../golden/_harness.mjs';
import { compareReadiness } from '../../../runtime/decompose/readiness.mjs';
import { Graph } from '../../../runtime/graph/graph.mjs';

const bin = fileURLToPath(new URL('../../../bin/unknot', import.meta.url));

const project = await analyse('modular-monolith', {
  skipDiagnose: true,
  extra: {
    'django_shop/a_checks/helpers.py': 'def check():\n    return True\n',
    'django_shop/a_checks/rules.py': 'from .helpers import check\n',
    'django_shop/b_checks/helpers.py': 'def check():\n    return True\n',
    'django_shop/b_checks/rules.py': 'from .helpers import check\n',
    'django_shop/orders/models.py': 'def order():\n    return 1\n',
    'django_shop/orders/services.py': 'from .models import order\n',
    'django_shop/orders/views.py': 'from .models import order\n',
    'django_shop/orders/migrations/__init__.py': '',
    'django_shop/orders/migrations/0001_initial.py': 'from django.db import migrations\n\nclass Migration(migrations.Migration):\n    operations = []\n',
    'django_shop/orders/migrations/0002_update.py': 'from django.db import migrations\nfrom . import helpers\n\nclass Migration(migrations.Migration):\n    dependencies = [("orders", "0001_initial")]\n    operations = []\n',
    'django_shop/orders/migrations/helpers.py': 'def update():\n    pass\n',
  },
});

const cli = (...args) => execFileSync(process.execPath, [bin, 'decompose', ...args, '--json'], {
  cwd: project.dir, encoding: 'utf8',
});

test('Django migrations stay mapped and contribute no decomposition members', () => {
  const graph = Graph.fromStore(project.ctx.store);
  const dir = 'django_shop/orders/migrations';
  assert.ok(graph.node(`module:${dir}/helpers.py`));
  assert.ok(graph.node(`migration:${dir}/0001_initial.py`));
  const { details } = JSON.parse(cli('django_shop/orders/**', '--dry-run', '--full'));
  assert.ok(details.length > 0);
  assert.ok(details.every(({ candidate }) => candidate.modules.every((id) => !id.startsWith(`module:${dir}/`))));
  assert.deepEqual(JSON.parse(cli(`${dir}/**`, '--dry-run', '--summary')), []);
});

test('summary and saved list put the larger T0 boundary ahead of equally ready isolated pairs', () => {
  const rows = JSON.parse(cli('django_shop/**', '--summary'));
  assert.deepEqual(rows.map(({ size, treatment }) => [size, treatment]), [[3, 'T0'], [2, 'T0'], [2, 'T0']]);
  assert.ok(rows.every((row) => row.readiness === rows[0].readiness));
  assert.ok(rows[1].id < rows[2].id);
  const saved = JSON.parse(cli('list'));
  assert.deepEqual(saved.map(({ id }) => id), rows.map(({ id }) => id));
});

test('ranking prioritizes non-retain treatments and breaks readiness ties by size, coupling and id', () => {
  const record = (id, treatment, readiness, count, coupling) => ({
    id, treatment, readiness,
    candidate: { modules: Array(count), metrics: { 'boundary.coupling': coupling } },
  });
  const rows = [
    record('DEC-0001', 'T0', 0.917, 2, 0),
    record('DEC-0002', 'T2', 0.8, 3, 0.1),
    record('DEC-0003', 'T2', 0.8, 5, 0.3),
    record('DEC-0004', 'T2', 0.8, 5, 0.2),
    record('DEC-0005', 'T2', 0.8, 5, 0.2),
  ];
  assert.deepEqual(rows.reverse().sort(compareReadiness).map(({ id }) => id),
    ['DEC-0004', 'DEC-0005', 'DEC-0003', 'DEC-0002', 'DEC-0001']);
});
