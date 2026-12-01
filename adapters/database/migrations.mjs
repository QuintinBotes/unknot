// Migration framework detection, ordering and statement recovery (spec §14.3, §14.7).
//
// Frameworks with raw SQL files are parsed directly. Frameworks that express changes in a
// DSL (Rails, Django, Alembic, Liquibase, Knex, Sequelize, TypeORM) are read with small
// regex readers and each recognised operation is rewritten as equivalent SQL, so one
// parser and one forecast model cover every framework. These readers are heuristic: they
// say what the file visibly does, and anything dynamic (loops, helper methods) is
// invisible. Callers mark such facts `confidence: medium`.

import { parseSql } from './sql/parser.mjs';
import { forecast, normalizeEngine, sqlDialect } from './forecast.mjs';

const posix = (p) => String(p).replace(/\\/g, '/');
const baseName = (p) => posix(p).split('/').pop();
const dirName = (p) => posix(p).split('/').slice(0, -1).join('/');

// ---------------------------------------------------------------- detection

/** Zero-pad each numeric segment so string comparison matches version comparison. */
export function padVersion(v) {
  return String(v).split(/[._-]/).map((s) => (/^\d+$/.test(s) ? s.padStart(12, '0') : s)).join('.');
}

/**
 * Identify a migration file from its path (and, where the path is ambiguous, its text).
 * @returns {{framework: string, version: string|null, order_key: string, description: string, direction?: string, kind?: string}|null}
 */
export function detectFramework(path, text = '') {
  const p = posix(path);
  const name = baseName(p);
  let m;

  if ((m = /(?:^|\/)migrations\/([^/]+)\/migration\.sql$/.exec(p)) && (/(?:^|\/)prisma\//.test(p) || /^\d{14}_/.test(m[1]))) {
    return { framework: 'prisma', version: m[1].split('_')[0], order_key: m[1], description: m[1].replace(/^\d+_/, '') };
  }
  if ((m = /^(\d+)_(.+)\.(up|down)\.sql$/i.exec(name))) {
    return { framework: 'golang-migrate', version: m[1], order_key: padVersion(m[1]), description: m[2], direction: m[3].toLowerCase() };
  }
  if ((m = /^([VUR])(\d+(?:[._]\d+)*)?__(.+)\.sql$/i.exec(name)) && (m[1].toUpperCase() === 'R' ? m[2] === undefined : m[2] !== undefined)) {
    const kind = m[1].toUpperCase();
    const version = m[2] ? m[2].replace(/_/g, '.') : null;
    return {
      framework: 'flyway', version, kind,
      order_key: kind === 'R' ? `~repeatable.${m[3]}` : padVersion(version),
      description: m[3].replace(/_/g, ' '),
      direction: kind === 'U' ? 'down' : 'up',
    };
  }
  if ((m = /(?:^|\/)db\/migrate\/(\d+)_(.+)\.rb$/.exec(p))) {
    return { framework: 'rails', version: m[1], order_key: m[1], description: m[2] };
  }
  if (/(?:^|\/)versions\/[^/]+\.py$/.test(p) && !name.startsWith('__')) {
    return { framework: 'alembic', version: null, order_key: name, description: name.replace(/\.py$/, '') };
  }
  if ((m = /(?:^|\/)migrations\/(\d{4})_(.+)\.py$/.exec(p))) {
    return { framework: 'django', version: m[1], order_key: m[1], description: m[2] };
  }
  if (/\.(xml|ya?ml|json)$/i.test(name) && /databaseChangeLog/.test(text.slice(0, 4000))) {
    return { framework: 'liquibase', version: null, order_key: name, description: name };
  }
  if (/\.sql$/i.test(name) && /^--\s*liquibase formatted sql/i.test(text.slice(0, 200))) {
    return { framework: 'liquibase', version: null, order_key: name, description: name, kind: 'formatted-sql' };
  }
  if ((m = /^(\d{4}_\d{2}_\d{2}_\d{6})_(.+)\.php$/.exec(name)) && (/(?:^|\/)migrations?\//.test(p) || /Schema::/.test(text))) {
    return { framework: 'laravel', version: m[1], order_key: m[1], description: m[2] };
  }
  if ((m = /^(\d{14})_(.+)\.cs$/.exec(name)) && /(?:^|\/)migrations\//i.test(p) && (text === '' || /MigrationBuilder/.test(text))) {
    return { framework: 'efcore', version: m[1], order_key: m[1], description: m[2] };
  }
  if (/(?:^|\/)migrations?\/[^/]+\.(?:[cm]?js|ts)$/.test(p)) {
    const key = (/^(\d+)/.exec(name) ?? [])[1] ?? name;
    const desc = name.replace(/^\d+[-_]?/, '').replace(/\.\w+$/, '');
    if (/MigrationInterface/.test(text)) return { framework: 'typeorm', version: key, order_key: padVersion(key), description: desc };
    if (/queryInterface|QueryInterface/.test(text)) return { framework: 'sequelize', version: key, order_key: padVersion(key), description: desc };
    if (/exports\.up|export\s+(?:async\s+)?function\s+up\b|knex\.schema|\(knex\b/.test(text)) return { framework: 'knex', version: key, order_key: padVersion(key), description: desc };
    return null;
  }
  if (/\.sql$/i.test(name) && /(?:^|\/)(?:migrations?|migrate|db\/changes)\//.test(p)) {
    return { framework: 'sql', version: null, order_key: name, description: name.replace(/\.sql$/, '') };
  }
  return null;
}

/** Sort migrations into apply order. Alembic needs `alembicOrder` first. */
export function orderMigrations(list) {
  // Plain code-unit comparison: localeCompare would ignore the punctuation that sorts repeatables last.
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...list].sort((a, b) => (cmp(dirName(a.path), dirName(b.path)) || cmp(a.framework, b.framework) || cmp(String(a.order_key), String(b.order_key)) || cmp(a.path, b.path)));
}

/** Topologically order an Alembic revision chain: revision -> position (0 = first). */
export function alembicOrder(entries) {
  const byRev = new Map(entries.map((e) => [e.revision, e]));
  const depth = new Map();
  const walk = (rev, seen = new Set()) => {
    if (depth.has(rev)) return depth.get(rev);
    const e = byRev.get(rev);
    if (!e || seen.has(rev)) return 0;
    seen.add(rev);
    const downs = [].concat(e.down_revision ?? []).filter((d) => byRev.has(d));
    const d = downs.length ? 1 + Math.max(...downs.map((x) => walk(x, seen))) : 0;
    depth.set(rev, d);
    return d;
  };
  for (const e of entries) walk(e.revision);
  return depth;
}

// ---------------------------------------------------------------- small readers

/** Content between the parens opening at text[open] (which must be '('). Quote aware. */
function balanced(text, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) return { body: text.slice(open + 1, i), end: i + 1 }; }
  }
  return { body: text.slice(open + 1), end: text.length };
}

/** Split call arguments at top-level commas. */
function splitArgs(s) {
  const out = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      cur += c;
      if (c === '\\') { cur += s[++i] ?? ''; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; cur += c; continue; }
    if ('([{'.includes(c)) depth++;
    if (')]}'.includes(c)) depth--;
    if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Positional and keyword args of a Python/Ruby/JS-ish call. */
function parseArgs(s) {
  const positional = [];
  const named = {};
  for (const a of splitArgs(s)) {
    const m = /^(?::?([A-Za-z_]\w*)\s*(?:=(?!=)|:(?!:))\s*|([A-Za-z_]\w*)\s*=>\s*)([\s\S]+)$/.exec(a);
    const m2 = /^:?([A-Za-z_]\w*)\s*=>\s*([\s\S]+)$/.exec(a); // ruby hash rocket
    if (m2) named[m2[1]] = m2[2].trim();
    else if (m && !/^['"]/.test(a)) named[m[1] ?? m[2]] = m[3].trim();
    else positional.push(a);
  }
  return { positional, named };
}

const unq = (s) => String(s ?? '').trim().replace(/^[:'"`]|['"`]$/g, '').replace(/^:/, '');
const listOf = (s) => splitArgs(String(s ?? '').trim().replace(/^%[wi]?[[({]|^[[({]/, '').replace(/[\])}]$/, '')).flatMap((x) => (/\s/.test(x) && !/['"]/.test(x) ? x.split(/\s+/) : [x])).map(unq).filter(Boolean);
const lineOf = (text, idx) => text.slice(0, idx).split('\n').length;

const SQL_TYPES = {
  string: 'varchar(255)', text: 'text', integer: 'integer', int: 'integer', bigint: 'bigint', float: 'double precision', decimal: 'numeric',
  boolean: 'boolean', bool: 'boolean', date: 'date', datetime: 'timestamp', timestamp: 'timestamp', time: 'time', json: 'json', jsonb: 'jsonb',
  uuid: 'uuid', binary: 'bytea', references: 'bigint', belongs_to: 'bigint', smallint: 'smallint', primary_key: 'bigserial',
};

function rubyDefault(v) {
  if (v === undefined) return '';
  const lam = /^->\s*\{\s*([\s\S]*?)\s*\}$/.exec(v.trim()) ?? /^lambda\s*\{\s*([\s\S]*?)\s*\}$/.exec(v.trim());
  if (lam) return ` DEFAULT ${unq(lam[1])}`;
  if (/^(true|false|nil)$/.test(v)) return v === 'nil' ? '' : ` DEFAULT ${v}`;
  if (/^-?\d+(\.\d+)?$/.test(v)) return ` DEFAULT ${v}`;
  return ` DEFAULT '${unq(v).replace(/'/g, "''")}'`;
}

/** Parse SQL snippets and stamp every resulting statement with the DSL line. */
function synth(sql, line, dialect, src, out) {
  for (const st of parseSql(sql, { dialect })) {
    st.line = line;
    st.origin = src;
    out.push(st);
  }
}

/** Replace everything except newlines with spaces, so line numbers survive. */
const blankOut = (s) => s.replace(/[^\n]/g, ' ');

/**
 * Rollback sections per migration DSL, as data. A drop inside one is the undo of the forward
 * change, never a forward-destructive operation, so the readers below never read these ranges.
 *   ruby:  `def down` / `def self.down` / `dir.down do ... end`, closed by the `end` at the opening indent.
 *   brace: a method or function head, closed by its matching brace (PHP, C#).
 */
const ROLLBACK_SECTIONS = {
  ruby: [/^([ \t]*)def\s+(?:self\.)?down\b/, /^([ \t]*)[\w.]*\bdown\s+do\b/],
  php: [/\bfunction\s+down\s*\(/],
  csharp: [/\bvoid\s+Down\s*\(/],
};

/** Blank the rollback sections of `text` for a family of syntaxes in ROLLBACK_SECTIONS. */
function withoutRollback(text, family) {
  if (family === 'ruby') {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const head = ROLLBACK_SECTIONS.ruby.map((re) => re.exec(lines[i])).find(Boolean);
      if (!head) continue;
      const closeRe = new RegExp(`^${head[1]}end\\b`);
      let j = i + 1;
      for (; j < lines.length && !closeRe.test(lines[j]); j++);
      for (let k = i; k <= Math.min(j, lines.length - 1); k++) lines[k] = blankOut(lines[k]);
      i = j;
    }
    return lines.join('\n');
  }
  let out = text;
  for (const re of ROLLBACK_SECTIONS[family] ?? []) {
    const m = re.exec(out);
    if (!m) continue;
    const brace = out.indexOf('{', m.index);
    if (brace < 0) continue;
    const { end } = balanced(out, brace);
    out = out.slice(0, m.index) + blankOut(out.slice(m.index, end)) + out.slice(end);
  }
  return out;
}

const IRREGULAR_PLURALS = { person: 'people', child: 'children', man: 'men', woman: 'women' };
/** Conventional table name for a singular model or association name (user -> users). */
function pluralize(w) {
  const s = String(w).toLowerCase();
  if (IRREGULAR_PLURALS[s]) return IRREGULAR_PLURALS[s];
  if (/(?:s|x|z|ch|sh)$/.test(s)) return `${s}es`;
  if (/[^aeiou]y$/.test(s)) return `${s.slice(0, -1)}ies`;
  return `${s}s`;
}
const snake = (s) => String(s).replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-\s]+/g, '_').toLowerCase();

/** Spellings of a referential action across frameworks -> SQL (null = the default). */
const ON_DELETE_SQL = { cascade: 'CASCADE', cascadeondelete: 'CASCADE', setnull: 'SET NULL', nullify: 'SET NULL', nullondelete: 'SET NULL', restrict: 'RESTRICT', restrictondelete: 'RESTRICT', protect: 'RESTRICT', setdefault: 'SET DEFAULT' };
const onDeleteSql = (v) => {
  const k = String(v ?? '').replace(/^.*[.:]/, '').toLowerCase().replace(/[^a-z]/g, '');
  return ON_DELETE_SQL[k] ? ` ON DELETE ${ON_DELETE_SQL[k]}` : '';
};

/** One foreign key as the same SQL a DDL `REFERENCES` produces, so it yields the same facts. */
// An unnamed referenced column (Django's `to_field` left out) is the primary key, `id`.
const fkClause = (cols, refTable, refCols, onDelete) => {
  const ref = [].concat(refCols ?? []).filter(Boolean);
  return `FOREIGN KEY (${[].concat(cols).join(', ')}) REFERENCES ${refTable} (${(ref.length ? ref : ['id']).join(', ')})${onDeleteSql(onDelete)}`;
};
const fkAlter = (table, cols, refTable, refCols, onDelete) => `ALTER TABLE ${table} ADD ${fkClause(cols, refTable, refCols, onDelete)};`;

// ---------------------------------------------------------------- Rails

/** `t.<type>` calls inside create_table that declare no column. */
const RAILS_NON_COLUMNS = new Set(['index', 'foreign_key', 'check_constraint', 'exclusion_constraint', 'unique_constraint', 'remove', 'remove_references', 'remove_belongs_to', 'timestamps', 'rename', 'change']);

/** The foreign key a Rails reference option asks for: `foreign_key: true` or `foreign_key: { to_table: :users }`. */
function railsForeignKey(name, named) {
  const v = named.foreign_key;
  if (v === undefined || v === 'false' || v === 'nil') return null;
  const o = /^\{/.test(v) ? parseArgs(v.replace(/^\{|\}$/g, '')).named : {};
  return { table: unq(o.to_table) || pluralize(name), primary_key: unq(o.primary_key) || 'id', on_delete: o.on_delete };
}

function readRails(fullText, dialect) {
  const out = [];
  const notes = {};
  const text = withoutRollback(fullText, 'ruby');
  notes.no_transaction = /disable_ddl_transaction!/.test(text);
  const hasDown = /def\s+(self\.)?down\b/.test(fullText) && !/def\s+(self\.)?down\b[\s\S]{0,200}raise\s+ActiveRecord::IrreversibleMigration/.test(fullText);
  const hasChange = /def\s+(self\.)?change\b/.test(fullText);
  const execOutsideReversible = /\bexecute\b/.test(fullText.replace(/reversible\s+do[\s\S]*?\n\s*end\s*\n\s*end/g, '')) && !/reversible\s+do/.test(fullText);
  const irreversibleChange = hasChange && (execOutsideReversible || /\b(remove_column\s*:\w+\s*,\s*:\w+\s*\)|drop_table\s*:\w+\s*\)|change_column\b)/.test(fullText));
  notes.has_down = hasDown || (hasChange && !irreversibleChange);

  const call = /^[ \t]*(add_column|remove_column|remove_columns|change_column|change_column_null|change_column_default|rename_column|rename_table|add_index|remove_index|add_foreign_key|remove_foreign_key|drop_table|create_table|add_check_constraint|add_reference|add_belongs_to|add_timestamps|execute)\b[ (]*/gm;
  let m;
  while ((m = call.exec(text))) {
    const line = lineOf(text, m.index);
    const verb = m[1];
    const startArgs = m.index + m[0].length;
    // Args run to end of statement: the line, or for create_table up to its `do`.
    const lineEnd = text.indexOf('\n', startArgs);
    let argText = text.slice(startArgs, lineEnd < 0 ? text.length : lineEnd).replace(/\)\s*$/, '');
    if (verb === 'execute') {
      const hd = /^<<[~-]?['"]?(\w+)['"]?/.exec(argText.trim());
      let sql;
      if (hd) {
        const endRe = new RegExp(`\\n[ \\t]*${hd[1]}\\b`);
        const rest = text.slice(lineEnd + 1);
        const e = endRe.exec(`\n${rest}`);
        sql = e ? rest.slice(0, Math.max(0, e.index - 1)) : rest;
      } else sql = unq(argText.trim().replace(/^%q?\{|\}$/g, ''));
      synth(sql, line, dialect, 'execute', out);
      continue;
    }
    const { positional: pa, named } = parseArgs(argText.replace(/\s+do\s*(\|.*\|)?\s*$/, ''));
    const t = unq(pa[0]);
    switch (verb) {
      case 'add_column': {
        const type = SQL_TYPES[unq(pa[2])] ?? unq(pa[2]);
        const typ = named.limit && type === 'varchar(255)' ? `varchar(${named.limit})` : type;
        synth(`ALTER TABLE ${t} ADD COLUMN ${unq(pa[1])} ${typ}${rubyDefault(named.default)}${named.null === 'false' ? ' NOT NULL' : ''};`, line, dialect, verb, out);
        break;
      }
      case 'add_reference': case 'add_belongs_to': {
        const col = `${unq(pa[1])}_id`;
        synth(`ALTER TABLE ${t} ADD COLUMN ${col} bigint;`, line, dialect, verb, out);
        const fk = railsForeignKey(unq(pa[1]), named);
        if (fk) synth(fkAlter(t, col, fk.table, [fk.primary_key], fk.on_delete), line, dialect, verb, out);
        break;
      }
      case 'add_timestamps': for (const c of ['created_at', 'updated_at']) synth(`ALTER TABLE ${t} ADD COLUMN ${c} timestamp;`, line, dialect, verb, out); break;
      case 'remove_column': case 'remove_columns':
        for (const c of pa.slice(1).filter((x) => /^:/.test(x))) synth(`ALTER TABLE ${t} DROP COLUMN ${unq(c)};`, line, dialect, verb, out);
        break;
      case 'change_column': synth(`ALTER TABLE ${t} ALTER COLUMN ${unq(pa[1])} TYPE ${SQL_TYPES[unq(pa[2])] ?? unq(pa[2])};`, line, dialect, verb, out); break;
      case 'change_column_null': synth(`ALTER TABLE ${t} ALTER COLUMN ${unq(pa[1])} ${pa[2] === 'false' ? 'SET' : 'DROP'} NOT NULL;`, line, dialect, verb, out); break;
      case 'change_column_default': synth(`ALTER TABLE ${t} ALTER COLUMN ${unq(pa[1])} SET DEFAULT ${unq(pa[2]) || 'NULL'};`, line, dialect, verb, out); break;
      case 'rename_column': synth(`ALTER TABLE ${t} RENAME COLUMN ${unq(pa[1])} TO ${unq(pa[2])};`, line, dialect, verb, out); break;
      case 'rename_table': synth(`ALTER TABLE ${t} RENAME TO ${unq(pa[1])};`, line, dialect, verb, out); break;
      case 'drop_table': synth(`DROP TABLE ${t};`, line, dialect, verb, out); break;
      case 'add_index': {
        const cols = /^\[/.test(pa[1] ?? '') ? listOf(pa[1]) : [unq(pa[1])];
        const conc = /concurrently/.test(named.algorithm ?? '');
        const name = unq(named.name) || `index_${t}_on_${cols.join('_and_')}`;
        synth(`CREATE ${named.unique === 'true' ? 'UNIQUE ' : ''}INDEX ${conc ? 'CONCURRENTLY ' : ''}${name} ON ${t} (${cols.join(', ')});`, line, dialect, verb, out);
        break;
      }
      case 'remove_index': synth(`DROP INDEX ${/concurrently/.test(named.algorithm ?? '') ? 'CONCURRENTLY ' : ''}${unq(named.name) || `index_${t}_on_${unq(named.column ?? pa[1])}`};`, line, dialect, verb, out); break;
      case 'add_foreign_key': {
        const to = unq(pa[1]);
        const col = unq(named.column) || `${to.replace(/s$/, '')}_id`;
        synth(`ALTER TABLE ${t} ADD FOREIGN KEY (${col}) REFERENCES ${to} (${unq(named.primary_key) || 'id'})${onDeleteSql(named.on_delete)}${named.validate === 'false' ? ' NOT VALID' : ''};`, line, dialect, verb, out);
        break;
      }
      case 'remove_foreign_key': synth(`ALTER TABLE ${t} DROP CONSTRAINT fk_rails_${unq(pa[1])};`, line, dialect, verb, out); break;
      case 'add_check_constraint': synth(`ALTER TABLE ${t} ADD CONSTRAINT ${unq(named.name) || 'chk'} CHECK (${unq(pa[1])})${named.validate === 'false' ? ' NOT VALID' : ''};`, line, dialect, verb, out); break;
      case 'create_table': {
        const bodyStart = text.indexOf('\n', m.index);
        const endIdx = text.indexOf('\n  end', bodyStart);
        const body = text.slice(bodyStart, endIdx < 0 ? text.length : endIdx);
        const cols = [];
        const fks = [];
        let cm;
        // A column is `t.<type> :name` or `t.<type> "name"`; anything else after the type is an option.
        const colRe = /^\s*t\.(\w+)\s+((?::\w+|["']\w+["'])(?:\s*,\s*(?::\w+|["']\w+["']))*)([^\n]*)/gm;
        while ((cm = colRe.exec(body))) {
          if (RAILS_NON_COLUMNS.has(cm[1])) continue;
          const names = splitArgs(cm[2]).map(unq);
          const o = parseArgs(cm[3].replace(/^\s*,/, ''));
          const notNull = o.named.null === 'false' ? ' NOT NULL' : '';
          if (cm[1] === 'references' || cm[1] === 'belongs_to') {
            for (const n of names) {
              cols.push(`${n}_id ${SQL_TYPES[unq(o.named.type)] ?? 'bigint'}${notNull}`);
              if (o.named.polymorphic && o.named.polymorphic !== 'false') { cols.push(`${n}_type varchar(255)${notNull}`); continue; }
              const fk = railsForeignKey(n, o.named);
              if (fk) fks.push(fkClause(`${n}_id`, fk.table, [fk.primary_key], fk.on_delete));
            }
            continue;
          }
          if (cm[1] === 'column') { cols.push(`${names[0]} ${SQL_TYPES[unq(names[1])] ?? unq(names[1])}${notNull}`); continue; }
          for (const n of names) cols.push(`${n} ${SQL_TYPES[cm[1]] ?? cm[1]}${rubyDefault(o.named.default)}${notNull}`);
        }
        for (const fm of body.matchAll(/^\s*t\.foreign_key\s+:?["']?(\w+)["']?([^\n]*)/gm)) {
          const o = parseArgs(fm[2].replace(/^\s*,/, ''));
          fks.push(fkClause(unq(o.named.column) || `${fm[1].replace(/s$/, '')}_id`, fm[1], [unq(o.named.primary_key) || 'id'], o.named.on_delete));
        }
        if (/t\.timestamps\b/.test(body)) cols.push('created_at timestamp NOT NULL', 'updated_at timestamp NOT NULL');
        if (named.id !== 'false') cols.unshift('id bigserial PRIMARY KEY');
        cols.push(...fks);
        synth(`CREATE TABLE ${t} (${cols.join(', ')});`, line, dialect, verb, out);
        for (const ix of body.matchAll(/^\s*t\.index\s+(\[[^\]]*\]|"[^"]+"|:\w+)([^\n]*)/gm)) {
          const o = parseArgs(ix[2].replace(/^\s*,/, ''));
          const icols = /^\[/.test(ix[1]) ? listOf(ix[1]) : [unq(ix[1])];
          synth(`CREATE ${o.named.unique === 'true' ? 'UNIQUE ' : ''}INDEX ${unq(o.named.name) || `index_${t}_on_${icols.join('_and_')}`} ON ${t} (${icols.join(', ')});`, line, dialect, 'index', out);
        }
        break;
      }
      default: break;
    }
  }
  return { statements: out, ...notes };
}

// ---------------------------------------------------------------- Django

const DJ_TYPES = {
  CharField: (a) => `varchar(${a.named.max_length ?? a.positional[0] ?? 255})`, TextField: () => 'text', IntegerField: () => 'integer',
  BigIntegerField: () => 'bigint', SmallIntegerField: () => 'smallint', PositiveIntegerField: () => 'integer', BooleanField: () => 'boolean',
  DateTimeField: () => 'timestamp with time zone', DateField: () => 'date', TimeField: () => 'time', UUIDField: () => 'uuid', JSONField: () => 'jsonb',
  FloatField: () => 'double precision', DecimalField: (a) => `numeric(${a.named.max_digits ?? 10},${a.named.decimal_places ?? 2})`,
  EmailField: () => 'varchar(254)', SlugField: () => 'varchar(50)', URLField: () => 'varchar(200)', BinaryField: () => 'bytea',
  AutoField: () => 'serial', BigAutoField: () => 'bigserial', ForeignKey: () => 'bigint', OneToOneField: () => 'bigint', FileField: () => 'varchar(100)',
};

function djangoField(src) {
  const m = /(?:\w+\.)*(\w+)\s*\(/.exec(src);
  if (!m) return { type: 'text', nullable: true, name_suffix: '', default: '', raw: src };
  const open = src.indexOf('(', m.index);
  const args = parseArgs(balanced(src, open).body);
  const fn = DJ_TYPES[m[1]] ?? (() => 'text');
  const dflt = args.named.default;
  let def = '';
  if (dflt !== undefined && !/^None$/.test(dflt)) {
    if (/^(True|False)$/.test(dflt)) def = ` DEFAULT ${dflt.toLowerCase()}`;
    else if (/^-?\d+(\.\d+)?$/.test(dflt)) def = ` DEFAULT ${dflt}`;
    else if (/^['"]/.test(dflt)) def = ` DEFAULT ${dflt.replace(/^"|"$/g, "'")}`;
    else def = " DEFAULT 'callable'"; // callables are evaluated once by Django's schema editor
  }
  const fk = m[1] === 'ForeignKey' || m[1] === 'OneToOneField';
  return { type: fn(args), nullable: args.named.null === 'True', name_suffix: fk ? '_id' : '', default: def, unique: args.named.unique === 'True' || m[1] === 'OneToOneField', fk: fk && args.named.db_constraint !== 'False' ? unq(args.positional[0] ?? args.named.to) : null, on_delete: args.named.on_delete, to_field: unq(args.named.to_field), kind: m[1] };
}

function readDjango(path, text, dialect) {
  const out = [];
  const app = (/(?:^|\/)([^/]+)\/migrations\//.exec(posix(path)) ?? [])[1] ?? 'app';
  const tbl = (model) => `${app}_${String(unq(model)).toLowerCase()}`;
  // 'app.Model' names that app's table, a bare 'Model' this app's. settings.AUTH_USER_MODEL names
  // no table here (projects often swap in their own user model), so it gives no foreign key.
  // shortcut: the swapped model is in settings, which this reader never sees; resolve it in link if needed.
  const target = (ref, self) => {
    const r = String(ref);
    if (r === 'self') return self;
    if (/AUTH_USER_MODEL/.test(r)) return null;
    const [a, mdl] = r.includes('.') ? r.split('.') : [app, r];
    return `${a}_${mdl.toLowerCase()}`;
  };
  let reversible = true;
  const re = /\b(?:migrations|operations|postgres_ops|pg_ops)\.(\w+)\s*\(/g;
  let m;
  while ((m = re.exec(text))) {
    const op = m[1];
    const open = m.index + m[0].length - 1;
    const { body, end } = balanced(text, open);
    const line = lineOf(text, m.index);
    const a = parseArgs(body);
    const get = (k, i) => a.named[k] ?? a.positional[i];
    switch (op) {
      case 'CreateModel': {
        const fieldsSrc = a.named.fields ?? a.positional[1] ?? '';
        const cols = [];
        const self = tbl(get('name', 0));
        for (const item of splitArgs(fieldsSrc.replace(/^\[|\]$/g, ''))) {
          const inner = item.replace(/^\(|\)$/g, '');
          const parts = splitArgs(inner);
          if (parts.length < 2) continue;
          const f = djangoField(parts.slice(1).join(','));
          cols.push(`${unq(parts[0])}${f.name_suffix} ${f.type}${f.nullable ? '' : ' NOT NULL'}${f.kind === 'AutoField' || f.kind === 'BigAutoField' ? ' PRIMARY KEY' : ''}`);
          const to = f.fk && target(f.fk, self);
          if (to) cols.push(fkClause(`${unq(parts[0])}${f.name_suffix}`, to, [f.to_field], f.on_delete));
        }
        synth(`CREATE TABLE ${tbl(get('name', 0))} (${cols.join(', ')});`, line, dialect, op, out);
        break;
      }
      case 'DeleteModel': synth(`DROP TABLE ${tbl(get('name', 0))};`, line, dialect, op, out); break;
      case 'RenameModel': synth(`ALTER TABLE ${tbl(get('old_name', 0))} RENAME TO ${tbl(get('new_name', 1))};`, line, dialect, op, out); break;
      case 'AddField': {
        const f = djangoField(get('field', 2));
        const col = `${unq(get('name', 1))}${f.name_suffix}`;
        synth(`ALTER TABLE ${tbl(get('model_name', 0))} ADD COLUMN ${col} ${f.type}${f.default}${f.nullable ? '' : ' NOT NULL'};`, line, dialect, op, out);
        const to = f.fk && target(f.fk, tbl(get('model_name', 0)));
        if (to) synth(fkAlter(tbl(get('model_name', 0)), col, to, [f.to_field], f.on_delete), line, dialect, op, out);
        break;
      }
      case 'RemoveField': synth(`ALTER TABLE ${tbl(get('model_name', 0))} DROP COLUMN ${unq(get('name', 1))};`, line, dialect, op, out); break;
      case 'RenameField': synth(`ALTER TABLE ${tbl(get('model_name', 0))} RENAME COLUMN ${unq(get('old_name', 1))} TO ${unq(get('new_name', 2))};`, line, dialect, op, out); break;
      case 'AlterField': {
        const f = djangoField(get('field', 2));
        const col = `${unq(get('name', 1))}${f.name_suffix}`;
        const t = tbl(get('model_name', 0));
        synth(`ALTER TABLE ${t} ALTER COLUMN ${col} TYPE ${f.type}, ALTER COLUMN ${col} ${f.nullable ? 'DROP' : 'SET'} NOT NULL;`, line, dialect, op, out);
        break;
      }
      case 'AddIndex': case 'AddIndexConcurrently': {
        const idx = get('index', 1) ?? '';
        const fields = /fields\s*=\s*(\[[^\]]*\])/.exec(idx);
        const name = /name\s*=\s*['"]([^'"]+)['"]/.exec(idx);
        synth(`CREATE INDEX ${op === 'AddIndexConcurrently' ? 'CONCURRENTLY ' : ''}${name ? name[1] : 'idx'} ON ${tbl(get('model_name', 0))} (${fields ? listOf(fields[1]).join(', ') : 'id'});`, line, dialect, op, out);
        break;
      }
      case 'RemoveIndex': case 'RemoveIndexConcurrently': synth(`DROP INDEX ${op.endsWith('Concurrently') ? 'CONCURRENTLY ' : ''}${unq(get('name', 1))};`, line, dialect, op, out); break;
      case 'AddConstraint': {
        const c = get('constraint', 1) ?? '';
        const chk = /check\s*=\s*([\s\S]*?),\s*name\s*=\s*['"]([^'"]+)['"]/.exec(c);
        if (chk) synth(`ALTER TABLE ${tbl(get('model_name', 0))} ADD CONSTRAINT ${chk[2]} CHECK (${chk[1].replace(/\s+/g, ' ')});`, line, dialect, op, out);
        break;
      }
      case 'RunSQL': {
        const sql = get('sql', 0) ?? '';
        const rev = get('reverse_sql', 1);
        if (!rev || rev === 'None') reversible = false;
        const lit = /^[rR]?(?:'''([\s\S]*?)'''|"""([\s\S]*?)"""|'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/.exec(sql.trim());
        if (lit) synth(lit[1] ?? lit[2] ?? lit[3] ?? lit[4], line, dialect, op, out);
        break;
      }
      case 'RunPython': {
        const rev = get('reverse_code', 1);
        if (!rev || rev === 'None') reversible = false;
        out.push({ kind: 'run_python', line, text: `RunPython(${String(get('code', 0)).slice(0, 80)})`, origin: op });
        break;
      }
      default: break;
    }
    re.lastIndex = op === 'SeparateDatabaseAndState' ? re.lastIndex : Math.max(re.lastIndex, end);
  }
  const deps = [...text.matchAll(/\(\s*['"]([\w.]+)['"]\s*,\s*['"](\d{4}_[\w]+)['"]\s*\)/g)].map((d) => `${d[1]}:${d[2]}`);
  return { statements: out, has_down: reversible, dependencies: deps };
}

// ---------------------------------------------------------------- Alembic

const SA_TYPES = {
  String: (a) => `varchar(${a[0] ?? 255})`, Text: () => 'text', Integer: () => 'integer', BigInteger: () => 'bigint', SmallInteger: () => 'smallint',
  Boolean: () => 'boolean', DateTime: () => 'timestamp', Date: () => 'date', Time: () => 'time', Float: () => 'double precision',
  Numeric: (a) => (a.length ? `numeric(${a.join(',')})` : 'numeric'), UUID: () => 'uuid', JSON: () => 'json', JSONB: () => 'jsonb', LargeBinary: () => 'bytea',
  Enum: () => 'text', TIMESTAMP: () => 'timestamp',
};

function saType(src) {
  const m = /(?:\w+\.)*(\w+)\s*(?:\(([^)]*)\))?/.exec(String(src ?? ''));
  if (!m) return 'text';
  const args = m[2] ? splitArgs(m[2]).filter((x) => /^\d+$/.test(x)) : [];
  return (SA_TYPES[m[1]] ?? (() => m[1].toLowerCase()))(args);
}

/** `'schema.table.column'` or `'table.column'` -> table and column. */
function saRef(s) {
  const parts = unq(s).split('.');
  return parts.length < 2 ? null : { table: parts.slice(0, -1).join('.'), column: parts.at(-1) };
}

function saColumn(src, line) {
  const open = src.indexOf('(');
  const { positional: p, named } = parseArgs(balanced(src, open).body);
  const name = unq(p[0]);
  let def = '';
  const sd = named.server_default;
  if (sd !== undefined) {
    const t = /text\(\s*(['"])([\s\S]*?)\1\s*\)/.exec(sd);
    def = t ? ` DEFAULT ${t[2]}` : /^['"]/.test(sd) ? ` DEFAULT '${unq(sd)}'` : '';
  }
  void line;
  const pk = named.primary_key === 'True' ? ' PRIMARY KEY' : '';
  let ref = '';
  for (const arg of p.slice(1)) {
    const fk = /(?:^|\.)ForeignKey\s*\(/.exec(arg);
    if (!fk) continue;
    const fa = parseArgs(balanced(arg, arg.indexOf('(', fk.index)).body);
    const r = saRef(fa.positional[0]);
    if (r) ref = ` REFERENCES ${r.table} (${r.column})${onDeleteSql(fa.named.ondelete)}`;
  }
  return `${name} ${saType(p[1])}${def}${named.nullable === 'False' ? ' NOT NULL' : ''}${pk}${ref}`;
}

function readAlembic(text, dialect) {
  const out = [];
  const rev = /^revision\s*(?::[^=]+)?=\s*['"]([^'"]+)['"]/m.exec(text)?.[1] ?? null;
  const downRaw = /^down_revision\s*(?::[^=]+)?=\s*(.+)$/m.exec(text)?.[1]?.trim();
  const down_revision = !downRaw || downRaw === 'None' ? null : (downRaw.startsWith('(') ? [...downRaw.matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]) : unq(downRaw.replace(/#.*$/, '').trim()));
  // Only the upgrade body describes forward changes.
  const upIdx = text.search(/def\s+upgrade\s*\(/);
  const dgIdx = text.search(/def\s+downgrade\s*\(/);
  const upStart = upIdx < 0 ? 0 : text.indexOf(':', text.indexOf(')', upIdx)) + 1;
  // The forward body ends at the next top-level definition, which is usually downgrade().
  const nextDef = upIdx >= 0 ? text.slice(upStart).search(/^def\s/m) : -1;
  const upEnd = nextDef >= 0 ? upStart + nextDef : (dgIdx > upIdx && upIdx >= 0 ? dgIdx : text.length);
  const upBody = text.slice(upStart, upEnd);
  const upOffset = upStart;
  const dg = /def\s+downgrade\s*\([^)]*\)\s*(?:->\s*\w+)?\s*:([\s\S]*)$/.exec(text);
  const dgStatements = dg ? dg[1].split('\n').map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean) : [];
  const has_down = dgStatements.length > 0 && !dgStatements.every((l) => /^(pass|raise NotImplementedError.*|\.\.\.)$/.test(l));
  const re = /\b(?:op|batch_op)\.(\w+)\s*\(/g;
  let m;
  while ((m = re.exec(upBody))) {
    const verb = m[1];
    const open = m.index + m[0].length - 1;
    const { body, end } = balanced(upBody, open);
    const line = lineOf(text, upOffset + m.index);
    const a = parseArgs(body);
    const t = unq(a.positional[0]);
    switch (verb) {
      case 'add_column': synth(`ALTER TABLE ${t} ADD COLUMN ${saColumn(a.positional[1], line)};`, line, dialect, verb, out); break;
      case 'drop_column': synth(`ALTER TABLE ${t} DROP COLUMN ${unq(a.positional[1])};`, line, dialect, verb, out); break;
      case 'alter_column': {
        const col = unq(a.positional[1]);
        const parts = [];
        if (a.named.type_) parts.push(`ALTER COLUMN ${col} TYPE ${saType(a.named.type_)}${a.named.postgresql_using ? ` USING ${unq(a.named.postgresql_using)}` : ''}`);
        if (a.named.nullable !== undefined) parts.push(`ALTER COLUMN ${col} ${a.named.nullable === 'False' ? 'SET' : 'DROP'} NOT NULL`);
        if (a.named.new_column_name) parts.push(`RENAME COLUMN ${col} TO ${unq(a.named.new_column_name)}`);
        if (a.named.server_default !== undefined) parts.push(`ALTER COLUMN ${col} ${a.named.server_default === 'None' ? 'DROP DEFAULT' : 'SET DEFAULT 0'}`);
        for (const p of parts) synth(`ALTER TABLE ${t} ${p};`, line, dialect, verb, out);
        break;
      }
      case 'create_index': {
        const [name, table, cols] = a.positional;
        synth(`CREATE ${a.named.unique === 'True' ? 'UNIQUE ' : ''}INDEX ${a.named.postgresql_concurrently === 'True' ? 'CONCURRENTLY ' : ''}${unq(name)} ON ${unq(table)} (${listOf(cols).join(', ')});`, line, dialect, verb, out);
        break;
      }
      case 'drop_index': synth(`DROP INDEX ${a.named.postgresql_concurrently === 'True' ? 'CONCURRENTLY ' : ''}${unq(a.positional[0])};`, line, dialect, verb, out); break;
      case 'create_table': {
        const cols = a.positional.slice(1).filter((x) => /Column\(/.test(x)).map((x) => saColumn(x.slice(x.indexOf('Column(') + 6), line));
        for (const x of a.positional.slice(1)) {
          const k = /(?:^|\.)(ForeignKeyConstraint|PrimaryKeyConstraint)\s*\(/.exec(x);
          if (!k) continue;
          const ka = parseArgs(balanced(x, x.indexOf('(', k.index)).body);
          if (k[1] === 'PrimaryKeyConstraint') { cols.push(`PRIMARY KEY (${ka.positional.map(unq).join(', ')})`); continue; }
          const refs = listOf(ka.positional[1]).map(saRef).filter(Boolean);
          if (refs.length) cols.push(fkClause(listOf(ka.positional[0]), refs[0].table, refs.map((r) => r.column), ka.named.ondelete));
        }
        synth(`CREATE TABLE ${t} (${cols.join(', ')});`, line, dialect, verb, out);
        break;
      }
      case 'drop_table': synth(`DROP TABLE ${t};`, line, dialect, verb, out); break;
      case 'rename_table': synth(`ALTER TABLE ${t} RENAME TO ${unq(a.positional[1])};`, line, dialect, verb, out); break;
      case 'create_foreign_key': {
        const [name, src, ref, lc, rc] = a.positional;
        synth(`ALTER TABLE ${unq(src)} ADD CONSTRAINT ${unq(name)} FOREIGN KEY (${listOf(lc).join(', ')}) REFERENCES ${unq(ref)} (${listOf(rc).join(', ')})${onDeleteSql(a.named.ondelete)};`, line, dialect, verb, out);
        break;
      }
      case 'create_unique_constraint': synth(`ALTER TABLE ${unq(a.positional[1])} ADD CONSTRAINT ${unq(a.positional[0])} UNIQUE (${listOf(a.positional[2]).join(', ')});`, line, dialect, verb, out); break;
      case 'create_check_constraint': synth(`ALTER TABLE ${unq(a.positional[1])} ADD CONSTRAINT ${unq(a.positional[0])} CHECK (${unq(a.positional[2])});`, line, dialect, verb, out); break;
      case 'drop_constraint': synth(`ALTER TABLE ${unq(a.positional[1])} DROP CONSTRAINT ${unq(a.positional[0])};`, line, dialect, verb, out); break;
      case 'execute': {
        const lit = /^[rRfF]?(?:'''([\s\S]*?)'''|"""([\s\S]*?)"""|'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/.exec(a.positional[0].replace(/^(?:sa\.)?text\(\s*/, '').trim());
        if (lit) synth(lit[1] ?? lit[2] ?? lit[3] ?? lit[4], line, dialect, verb, out);
        break;
      }
      default: break;
    }
    re.lastIndex = Math.max(re.lastIndex, end);
  }
  return { statements: out, has_down, revision: rev, down_revision };
}

// ---------------------------------------------------------------- JS frameworks

/** Raw SQL strings passed to .raw( / .query( / .execute( calls. */
function rawSqlCalls(text) {
  const out = [];
  const re = /\.(?:raw|query|execute|sql)\s*\(\s*(`(?:[^`\\]|\\.)*`|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/g;
  let m;
  while ((m = re.exec(text))) out.push({ sql: m[1].slice(1, -1).replace(/\\n/g, '\n').replace(/\$\{[^}]*\}/g, 'x'), line: lineOf(text, m.index) });
  return out;
}

const JS_TYPES = { STRING: 'varchar(255)', TEXT: 'text', INTEGER: 'integer', BIGINT: 'bigint', BOOLEAN: 'boolean', DATE: 'timestamp', DECIMAL: 'numeric', FLOAT: 'double precision', JSON: 'json', JSONB: 'jsonb', UUID: 'uuid' };

function readJs(framework, fullText, dialect) {
  const out = [];
  // Only the forward (up) body describes the change; blank out the down body, keeping line numbers.
  const upIdx = fullText.search(/\bup\b\s*[:=(]|exports\.up|function\s+up\b/);
  const downIdx = fullText.search(/exports\.down|\bdown\b\s*[:=(]|function\s+down\b/);
  const text = downIdx > upIdx && upIdx >= 0 ? fullText.slice(0, downIdx) + fullText.slice(downIdx).replace(/[^\n]/g, ' ') : fullText;
  for (const { sql, line } of rawSqlCalls(text)) synth(sql, line, dialect, 'raw', out);
  // Sequelize queryInterface DSL.
  const qi = /\bqueryInterface\.(addColumn|removeColumn|renameColumn|changeColumn|addIndex|removeIndex|createTable|dropTable|renameTable)\s*\(/g;
  let m;
  while ((m = qi.exec(text))) {
    const { body } = balanced(text, m.index + m[0].length - 1);
    const a = parseArgs(body);
    const line = lineOf(text, m.index);
    const t = unq(a.positional[0]);
    // `references: { model: 'users', key: 'id' }` on a column attribute object.
    const seqRef = (table, col, src, ln) => {
      const r = /\breferences\s*:\s*\{([^{}]*)\}/.exec(src);
      const model = r && /\b(?:model|table)\s*:\s*['"`]([\w.]+)['"`]/.exec(r[1]);
      if (!model) return;
      synth(fkAlter(table, col, model[1], [/\b(?:key|field)\s*:\s*['"`](\w+)['"`]/.exec(r[1])?.[1] ?? 'id'], /onDelete\s*:\s*['"`]([\w ]+)['"`]/.exec(src)?.[1]), ln, dialect, 'references', out);
    };
    const typeOf = (s) => { const mm = /(?:Sequelize|DataTypes)\.(\w+)(?:\((\d+)\))?/.exec(s ?? ''); return mm ? (mm[1] === 'STRING' && mm[2] ? `varchar(${mm[2]})` : JS_TYPES[mm[1]] ?? 'text') : 'text'; };
    switch (m[1]) {
      case 'addColumn':
        synth(`ALTER TABLE ${t} ADD COLUMN ${unq(a.positional[1])} ${typeOf(a.positional[2])}${/allowNull:\s*false/.test(a.positional[2] ?? '') ? ' NOT NULL' : ''}${/defaultValue:\s*[^,}]+/.test(a.positional[2] ?? '') ? ' DEFAULT 0' : ''};`, line, dialect, m[1], out);
        seqRef(t, unq(a.positional[1]), a.positional[2] ?? '', line);
        break;
      case 'removeColumn': synth(`ALTER TABLE ${t} DROP COLUMN ${unq(a.positional[1])};`, line, dialect, m[1], out); break;
      case 'renameColumn': synth(`ALTER TABLE ${t} RENAME COLUMN ${unq(a.positional[1])} TO ${unq(a.positional[2])};`, line, dialect, m[1], out); break;
      case 'changeColumn': synth(`ALTER TABLE ${t} ALTER COLUMN ${unq(a.positional[1])} TYPE ${typeOf(a.positional[2])};`, line, dialect, m[1], out); break;
      case 'addIndex': synth(`CREATE ${/unique:\s*true/.test(a.positional[2] ?? '') ? 'UNIQUE ' : ''}INDEX ${/concurrently:\s*true/.test(a.positional[2] ?? '') ? 'CONCURRENTLY ' : ''}idx_${t} ON ${t} (${listOf(a.positional[1]).join(', ')});`, line, dialect, m[1], out); break;
      case 'removeIndex': synth(`DROP INDEX ${unq(a.positional[1])};`, line, dialect, m[1], out); break;
      case 'createTable': {
        synth(`CREATE TABLE ${t} (id integer);`, line, dialect, m[1], out);
        for (const f of (a.positional[1] ?? '').matchAll(/(\w+)\s*:\s*\{[^{}]*\breferences\s*:\s*\{[^{}]*\}/g)) seqRef(t, f[1], f[0], line);
        break;
      }
      case 'dropTable': synth(`DROP TABLE ${t};`, line, dialect, m[1], out); break;
      case 'renameTable': synth(`ALTER TABLE ${t} RENAME TO ${unq(a.positional[1])};`, line, dialect, m[1], out); break;
      default: break;
    }
  }
  // Knex schema builder and TypeORM QueryRunner DSL (table-name calls only).
  // `t.integer('user_id').references('id').inTable('users')` and `t.foreign('user_id').references('users.id')`.
  const knexForeignKeys = (table, body, ln) => {
    for (const st of body.split(/[;{}]/)) {
      const base = /^\s*\w+\.(\w+)\s*\(\s*(\[[^\]]*\]|['"`]\w+['"`])/.exec(st);
      const ref = /\.references\s*\(\s*(\[[^\]]*\]|['"`][\w.]+['"`])\s*\)/.exec(st);
      if (!base || !ref) continue;
      const refCols = listOf(ref[1]);
      const inTable = /\.inTable\s*\(\s*['"`]([\w.]+)['"`]/.exec(st)?.[1];
      const dotted = !inTable && refCols.length === 1 ? refCols[0].split('.') : null;
      const target = inTable ?? (dotted?.length > 1 ? dotted.slice(0, -1).join('.') : null);
      if (!target) continue;
      const rc = dotted ? [dotted.at(-1)] : refCols;
      synth(fkAlter(table, listOf(base[2]), target, rc, /\.onDelete\s*\(\s*['"`]([\w ]+)['"`]/.exec(st)?.[1]), ln, dialect, 'references', out);
    }
  };
  const kx = /\.(createTable|createTableIfNotExists|dropTable|dropTableIfExists|alterTable|table)\s*\(\s*['"`]([\w.]+)['"`]/g;
  let current = null;
  while ((m = kx.exec(text))) {
    const line = lineOf(text, m.index);
    if (m[1].startsWith('dropTable')) synth(`DROP TABLE ${m[2]};`, line, dialect, m[1], out);
    else if (m[1].startsWith('createTable')) {
      const body = balanced(text, text.indexOf('(', m.index)).body;
      synth(`CREATE TABLE ${m[2]} (id integer${/\.(?:timestamps|timestampsTz)\s*\(/.test(body) ? ', created_at timestamp, updated_at timestamp' : ''});`, line, dialect, m[1], out);
      knexForeignKeys(m[2], body, line);
    } else current = { table: m[2], at: m.index, line };
    if (current && (m[1] === 'alterTable' || m[1] === 'table')) {
      const { body } = balanced(text, text.indexOf('(', m.index));
      knexForeignKeys(m[2], body, line);
      if (/\.(?:timestamps|timestampsTz)\s*\(/.test(body)) for (const c of ['created_at', 'updated_at']) synth(`ALTER TABLE ${m[2]} ADD COLUMN ${c} timestamp;`, line, dialect, 'timestamps', out);
      for (const d of body.matchAll(/\.\s*(dropColumn|renameColumn)\s*\(\s*['"`](\w+)['"`](?:\s*,\s*['"`](\w+)['"`])?/g)) {
        synth(d[1] === 'dropColumn' ? `ALTER TABLE ${m[2]} DROP COLUMN ${d[2]};` : `ALTER TABLE ${m[2]} RENAME COLUMN ${d[2]} TO ${d[3]};`, line, dialect, d[1], out);
      }
      for (const d of body.matchAll(/\b\w+\.(string|text|integer|bigInteger|boolean|timestamp|decimal|float|json|jsonb|uuid)\s*\(\s*['"`](\w+)['"`][^)]*\)([^\n;]*)/g)) {
        const alter = /\.alter\(\)/.test(d[3]);
        const sql = `ALTER TABLE ${m[2]} ${alter ? 'ALTER COLUMN' : 'ADD COLUMN'} ${d[2]} ${alter ? 'TYPE ' : ''}${d[1] === 'string' ? 'varchar(255)' : d[1] === 'bigInteger' ? 'bigint' : d[1]}${!alter && /\.notNullable\(\)/.test(d[3]) && !/\.defaultTo/.test(d[3]) ? ' NOT NULL' : ''}${!alter && /\.defaultTo\(/.test(d[3]) ? ' DEFAULT 0' : ''};`;
        synth(sql, line, dialect, d[1], out);
      }
    }
  }
  // TypeORM: `createForeignKey('t', new TableForeignKey({...}))` and `foreignKeys: [{...}]` of `new Table({ name })`.
  const tormFk = (table, obj, ln) => {
    const cols = /columnNames\s*:\s*(\[[^\]]*\])/.exec(obj)?.[1];
    const target = /referencedTableName\s*:\s*['"`]([\w.]+)['"`]/.exec(obj)?.[1];
    if (!cols || !target) return;
    synth(fkAlter(table, listOf(cols), target, listOf(/referencedColumnNames\s*:\s*(\[[^\]]*\])/.exec(obj)?.[1] ?? '[id]'), /onDelete\s*:\s*['"`]([\w ]+)['"`]/.exec(obj)?.[1]), ln, dialect, 'references', out);
  };
  for (const cf of text.matchAll(/\.createForeignKey\s*\(\s*['"`]([\w.]+)['"`]\s*,\s*new\s+TableForeignKey\s*\(/g)) {
    tormFk(cf[1], balanced(text, cf.index + cf[0].length - 1).body, lineOf(text, cf.index));
  }
  for (const nt of text.matchAll(/\bnew\s+Table\s*\(/g)) {
    const body = balanced(text, nt.index + nt[0].length - 1).body;
    const name = /\bname\s*:\s*['"`]([\w.]+)['"`]/.exec(body)?.[1];
    if (!name) continue;
    synth(`CREATE TABLE ${name} (id integer);`, lineOf(text, nt.index), dialect, 'createTable', out);
    for (const fk of body.matchAll(/\{[^{}]*columnNames[^{}]*\}/g)) tormFk(name, fk[0], lineOf(text, nt.index));
  }
  const qr = /\bqueryRunner\.(dropColumn|dropTable|renameColumn)\s*\(\s*['"`]([\w.]+)['"`](?:\s*,\s*['"`](\w+)['"`])?(?:\s*,\s*['"`](\w+)['"`])?/g;
  while ((m = qr.exec(text))) {
    const line = lineOf(text, m.index);
    if (m[1] === 'dropTable') synth(`DROP TABLE ${m[2]};`, line, dialect, m[1], out);
    else if (m[1] === 'dropColumn') synth(`ALTER TABLE ${m[2]} DROP COLUMN ${m[3]};`, line, dialect, m[1], out);
    else synth(`ALTER TABLE ${m[2]} RENAME COLUMN ${m[3]} TO ${m[4]};`, line, dialect, m[1], out);
  }
  out.sort((x, y) => (x.line ?? 0) - (y.line ?? 0));
  let has_down;
  if (framework === 'typeorm') has_down = /async\s+down\s*\([^)]*\)[^{]*\{\s*[^}\s]/.test(fullText);
  else if (framework === 'sequelize') has_down = /\bdown\s*[:(]|async\s+down\b/.test(fullText) && !/down\s*[:(][^{]*\{\s*\}/.test(fullText);
  else has_down = /exports\.down\s*=|function\s+down\b|export\s+(?:async\s+)?function\s+down/.test(fullText);
  return { statements: out, has_down };
}

// ---------------------------------------------------------------- Laravel

const LARAVEL_TYPES = {
  string: 'varchar(255)', char: 'char(255)', text: 'text', tinyText: 'text', mediumText: 'text', longText: 'text', integer: 'integer', unsignedInteger: 'integer',
  tinyInteger: 'smallint', unsignedTinyInteger: 'smallint', smallInteger: 'smallint', unsignedSmallInteger: 'smallint', mediumInteger: 'integer', bigInteger: 'bigint',
  unsignedBigInteger: 'bigint', boolean: 'boolean', date: 'date', dateTime: 'timestamp', dateTimeTz: 'timestamp', timestamp: 'timestamp', timestampTz: 'timestamp',
  time: 'time', year: 'integer', float: 'double precision', double: 'double precision', decimal: 'numeric', json: 'json', jsonb: 'jsonb', uuid: 'uuid', ulid: 'char(26)',
  binary: 'bytea', enum: 'varchar(255)', ipAddress: 'varchar(45)', macAddress: 'varchar(17)',
};
/** Blueprint methods that add fixed columns whatever their arguments. */
const LARAVEL_FIXED = {
  timestamps: ['created_at timestamp', 'updated_at timestamp'], timestampsTz: ['created_at timestamp', 'updated_at timestamp'], nullableTimestamps: ['created_at timestamp', 'updated_at timestamp'],
  softDeletes: ['deleted_at timestamp'], softDeletesTz: ['deleted_at timestamp'], rememberToken: ['remember_token varchar(100)'],
};

/** Calls of a fluent chain: `$table->foreignId('x')->constrained('y')` -> [{name, args}, ...]. */
function fluentChain(stmt) {
  const calls = [];
  const re = /(?:->|\.)\s*(\w+)\s*\(/g;
  let m;
  while ((m = re.exec(stmt))) {
    const { body, end } = balanced(stmt, m.index + m[0].length - 1);
    calls.push({ name: m[1], args: parseArgs(body), raw: body });
    re.lastIndex = end;
  }
  return calls;
}

function readLaravel(fullText, dialect) {
  const out = [];
  const text = withoutRollback(fullText, 'php');
  const re = /Schema::(create|table|drop|dropIfExists|dropColumns|rename)\s*\(/g;
  let m;
  while ((m = re.exec(text))) {
    const line = lineOf(text, m.index);
    const { body, end } = balanced(text, m.index + m[0].length - 1);
    const a = parseArgs(body.split(/,\s*(?:static\s+)?function\b|,\s*fn\b/)[0]);
    const t = unq(a.positional[0]);
    re.lastIndex = end;
    if (m[1] === 'drop' || m[1] === 'dropIfExists') { synth(`DROP TABLE ${t};`, line, dialect, m[1], out); continue; }
    if (m[1] === 'rename') { synth(`ALTER TABLE ${t} RENAME TO ${unq(a.positional[1])};`, line, dialect, m[1], out); continue; }
    if (m[1] === 'dropColumns') { for (const c of listOf(a.positional[1])) synth(`ALTER TABLE ${t} DROP COLUMN ${c};`, line, dialect, m[1], out); continue; }
    const closure = body.slice(body.search(/\{/) + 1);
    const cols = [];
    const constraints = [];
    const after = [];
    const addCol = (c) => cols.push(c);
    const colByName = (n) => cols.find((c) => c.split(' ')[0] === n);
    for (const stmt of closure.split(';')) {
      const head = /^\s*\$\w+->(\w+)\s*\(/.exec(stmt);
      if (!head) continue;
      const chain = fluentChain(stmt);
      const base = chain[0];
      const mods = chain.slice(1);
      const has = (n) => mods.some((c) => c.name === n);
      const firstName = unq(base.args.positional[0]);
      const nullable = has('nullable') ? '' : ' NOT NULL';
      const sqlDefault = mods.find((c) => c.name === 'default') ? ` DEFAULT ${unq(mods.find((c) => c.name === 'default').args.positional[0])}`.replace(/ DEFAULT (?!-?\d|true|false|null)(.+)/i, " DEFAULT '$1'") : '';
      const onDelete = mods.find((c) => /^(onDelete|cascadeOnDelete|nullOnDelete|restrictOnDelete)$/.test(c.name));
      const onDeleteVal = onDelete ? (onDelete.name === 'onDelete' ? onDelete.args.positional[0] : onDelete.name) : undefined;
      let fk = null;
      switch (base.name) {
        case 'id': case 'bigIncrements': addCol(`${firstName || 'id'} bigserial PRIMARY KEY`); break;
        case 'increments': case 'integerIncrements': addCol(`${firstName || 'id'} serial PRIMARY KEY`); break;
        case 'foreignId': case 'foreignUuid': case 'foreignUlid': {
          addCol(`${firstName} ${base.name === 'foreignId' ? 'bigint' : base.name === 'foreignUuid' ? 'uuid' : 'char(26)'}${nullable}`);
          const c = mods.find((x) => x.name === 'constrained');
          if (c) fk = { cols: [firstName], table: unq(c.args.positional[0] ?? c.args.named.table) || pluralize(firstName.replace(/_id$/, '')), refCols: [unq(c.args.positional[1] ?? c.args.named.column) || 'id'] };
          break;
        }
        case 'foreignIdFor': {
          const model = /(\w+)::class|(\w+)/.exec(base.raw)?.slice(1).find(Boolean) ?? '';
          const col = unq(base.args.positional[1] ?? base.args.named.column) || `${snake(model)}_id`;
          addCol(`${col} bigint${nullable}`);
          if (mods.some((x) => x.name === 'constrained')) fk = { cols: [col], table: pluralize(snake(model)), refCols: ['id'] };
          break;
        }
        case 'morphs': case 'nullableMorphs': case 'uuidMorphs': case 'ulidMorphs': {
          const n = base.name === 'nullableMorphs' || has('nullable') ? '' : ' NOT NULL';
          addCol(`${firstName}_type varchar(255)${n}`);
          addCol(`${firstName}_id ${/uuid/i.test(base.name) ? 'uuid' : /ulid/i.test(base.name) ? 'char(26)' : 'bigint'}${n}`);
          break;
        }
        case 'foreign': {
          const r = mods.find((x) => x.name === 'references');
          const on = mods.find((x) => x.name === 'on');
          if (r && on) fk = { cols: listOf(base.args.positional[0]), table: unq(on.args.positional[0]), refCols: listOf(r.args.positional[0]) };
          break;
        }
        case 'index': case 'unique': case 'fullText': {
          const ic = listOf(base.args.positional[0]);
          const nm = unq(base.args.positional[1]) || `${t}_${ic.join('_')}_${base.name === 'unique' ? 'unique' : 'index'}`;
          after.push(`CREATE ${base.name === 'unique' ? 'UNIQUE ' : ''}INDEX ${nm} ON ${t} (${ic.join(', ')});`);
          break;
        }
        case 'primary': constraints.push(`PRIMARY KEY (${listOf(base.args.positional[0]).join(', ')})`); break;
        case 'dropColumn': for (const c of base.args.positional.flatMap(listOf)) after.push(`ALTER TABLE ${t} DROP COLUMN ${c};`); break;
        case 'renameColumn': after.push(`ALTER TABLE ${t} RENAME COLUMN ${unq(base.args.positional[0])} TO ${unq(base.args.positional[1])};`); break;
        default:
          if (LARAVEL_FIXED[base.name]) for (const c of LARAVEL_FIXED[base.name]) addCol(c);
          else if (LARAVEL_TYPES[base.name] && firstName) {
            const len = /^\d+$/.test(base.args.positional[1] ?? '') && /^(string|char)$/.test(base.name) ? `${base.name === 'string' ? 'varchar' : 'char'}(${base.args.positional[1]})` : LARAVEL_TYPES[base.name];
            addCol(`${firstName} ${len}${sqlDefault}${nullable}`);
            const r = mods.find((x) => x.name === 'references');
            const on = mods.find((x) => x.name === 'on');
            if (r && on) fk = { cols: [firstName], table: unq(on.args.positional[0]), refCols: listOf(r.args.positional[0]) };
          }
          break;
      }
      if (fk) constraints.push(fkClause(fk.cols, fk.table, fk.refCols, onDeleteVal));
    }
    void colByName;
    if (m[1] === 'create') {
      synth(`CREATE TABLE ${t} (${[...cols, ...constraints].join(', ')});`, line, dialect, m[1], out);
    } else {
      for (const c of cols) synth(`ALTER TABLE ${t} ADD COLUMN ${c};`, line, dialect, m[1], out);
      for (const c of constraints) synth(`ALTER TABLE ${t} ADD ${c};`, line, dialect, m[1], out);
    }
    for (const sql of after) synth(sql, line, dialect, m[1], out);
  }
  return { statements: out, has_down: /\bfunction\s+down\s*\([^)]*\)[^{]*\{\s*[^}\s]/.test(fullText) };
}

// ---------------------------------------------------------------- EF Core

const CS_TYPES = { int: 'integer', long: 'bigint', short: 'smallint', byte: 'smallint', bool: 'boolean', string: 'varchar(255)', decimal: 'numeric', double: 'double precision', float: 'real', DateTime: 'timestamp', DateTimeOffset: 'timestamp with time zone', DateOnly: 'date', TimeOnly: 'time', Guid: 'uuid', 'byte[]': 'bytea' };

/** Identifiers a column selector names: `x => x.A` or `x => new { x.A, x.B }` or `"A"` / `new[] { "A", "B" }`. */
function efColumns(v) {
  if (v === undefined) return [];
  if (/=>/.test(v)) return [...v.matchAll(/\b\w+\.(\w+)/g)].map((x) => x[1]).filter((n) => n !== 'new');
  return [...v.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

function readEfCore(fullText, dialect) {
  const out = [];
  const text = withoutRollback(fullText, 'csharp');
  const str = (v) => (v === undefined ? undefined : /^"([\s\S]*)"$|^@"([\s\S]*)"$/.exec(v.trim())?.slice(1).find((x) => x !== undefined) ?? unq(v));
  const re = /\bmigrationBuilder\s*\.\s*(\w+)(?:<[^>]*>)?\s*\(/g;
  let m;
  while ((m = re.exec(text))) {
    const verb = m[1];
    const { body, end } = balanced(text, m.index + m[0].length - 1);
    re.lastIndex = end;
    const line = lineOf(text, m.index);
    const a = parseArgs(body);
    const g = (k, i) => a.named[k] ?? a.positional[i];
    const name = str(g('name', 0));
    const table = str(g('table', 1));
    switch (verb) {
      case 'CreateTable': {
        const cols = [];
        const colsSrc = a.named.columns ?? '';
        const open = colsSrc.indexOf('{');
        const inner = open < 0 ? '' : balanced(colsSrc, open).body;
        for (const item of splitArgs(inner)) {
          const cm = /^(\w+)\s*=\s*table\.Column<([^>]+)>\s*\(/.exec(item.trim());
          if (!cm) continue;
          const ca = parseArgs(balanced(item, item.indexOf('(', cm[0].length - 1)).body);
          const type = str(ca.named.type);
          cols.push(`${str(ca.named.name) ?? cm[1]} ${type ?? CS_TYPES[cm[2].replace(/\?$/, '')] ?? 'text'}${ca.named.nullable === 'true' || /\?$/.test(cm[2]) ? '' : ' NOT NULL'}`);
        }
        const consSrc = a.named.constraints ?? '';
        for (const c of consSrc.matchAll(/table\.(PrimaryKey|ForeignKey|UniqueConstraint)\s*\(/g)) {
          const ca = parseArgs(balanced(consSrc, c.index + c[0].length - 1).body);
          if (c[1] === 'PrimaryKey') { const pc = efColumns(ca.positional[1] ?? ca.named.columns); if (pc.length) cols.push(`PRIMARY KEY (${pc.join(', ')})`); continue; }
          if (c[1] === 'UniqueConstraint') { const uc = efColumns(ca.positional[1] ?? ca.named.columns); if (uc.length) cols.push(`UNIQUE (${uc.join(', ')})`); continue; }
          const fc = efColumns(ca.named.column ?? ca.named.columns);
          const target = str(ca.named.principalTable);
          if (fc.length && target) cols.push(fkClause(fc, target, efColumns(ca.named.principalColumn ?? ca.named.principalColumns), ca.named.onDelete));
        }
        synth(`CREATE TABLE ${name} (${cols.join(', ')});`, line, dialect, verb, out);
        break;
      }
      case 'DropTable': synth(`DROP TABLE ${name};`, line, dialect, verb, out); break;
      case 'RenameTable': synth(`ALTER TABLE ${name} RENAME TO ${str(a.named.newName)};`, line, dialect, verb, out); break;
      case 'AddColumn': synth(`ALTER TABLE ${table} ADD COLUMN ${name} ${str(a.named.type) ?? CS_TYPES[(/<([^>]+)>/.exec(m[0])?.[1] ?? '').replace(/\?$/, '')] ?? 'text'}${a.named.nullable === 'true' ? '' : ' NOT NULL'}${a.named.defaultValue !== undefined || a.named.defaultValueSql !== undefined ? ' DEFAULT 0' : ''};`, line, dialect, verb, out); break;
      case 'DropColumn': synth(`ALTER TABLE ${table} DROP COLUMN ${name};`, line, dialect, verb, out); break;
      case 'RenameColumn': synth(`ALTER TABLE ${table} RENAME COLUMN ${name} TO ${str(a.named.newName)};`, line, dialect, verb, out); break;
      case 'AlterColumn': {
        const type = str(a.named.type) ?? CS_TYPES[(/<([^>]+)>/.exec(m[0])?.[1] ?? '').replace(/\?$/, '')];
        if (type) synth(`ALTER TABLE ${table} ALTER COLUMN ${name} TYPE ${type};`, line, dialect, verb, out);
        if (a.named.nullable !== undefined) synth(`ALTER TABLE ${table} ALTER COLUMN ${name} ${a.named.nullable === 'true' ? 'DROP' : 'SET'} NOT NULL;`, line, dialect, verb, out);
        break;
      }
      case 'CreateIndex': {
        const ic = efColumns(a.named.column ?? a.named.columns);
        if (ic.length) synth(`CREATE ${a.named.unique === 'true' ? 'UNIQUE ' : ''}INDEX ${name} ON ${table} (${ic.join(', ')});`, line, dialect, verb, out);
        break;
      }
      case 'DropIndex': synth(`DROP INDEX ${name};`, line, dialect, verb, out); break;
      case 'AddForeignKey': {
        const fc = efColumns(a.named.column ?? a.named.columns);
        const target = str(a.named.principalTable);
        if (fc.length && target) synth(`ALTER TABLE ${table} ADD CONSTRAINT ${name} ${fkClause(fc, target, efColumns(a.named.principalColumn ?? a.named.principalColumns), a.named.onDelete)};`, line, dialect, verb, out);
        break;
      }
      case 'DropForeignKey': synth(`ALTER TABLE ${table} DROP CONSTRAINT ${name};`, line, dialect, verb, out); break;
      case 'AddPrimaryKey': { const pc = efColumns(a.named.column ?? a.named.columns); if (pc.length) synth(`ALTER TABLE ${table} ADD PRIMARY KEY (${pc.join(', ')});`, line, dialect, verb, out); break; }
      case 'Sql': { const sql = str(a.positional[0]); if (sql) synth(sql, line, dialect, verb, out); break; }
      default: break;
    }
  }
  return { statements: out, has_down: /\bvoid\s+Down\s*\([^)]*\)\s*\{\s*[^}\s]/.test(fullText) };
}

// ---------------------------------------------------------------- Liquibase

/** Tiny YAML reader: maps, lists, scalars, flow lists and block scalars; enough for changelogs. */
export function parseMiniYaml(text) {
  const lines = text.split('\n').map((l, i) => ({ raw: l.replace(/\s+#.*$/, '').replace(/\r$/, ''), i })).filter((l) => l.raw.trim() && !l.raw.trim().startsWith('#') && l.raw.trim() !== '---');
  const scalar = (s) => {
    s = s.trim();
    if (s === '' ) return null;
    if (/^\[.*\]$/.test(s)) return splitArgs(s.slice(1, -1)).map(scalar);
    if (/^(['"]).*\1$/.test(s)) return s.slice(1, -1);
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    return s;
  };
  let pos = 0;
  const indentOf = (l) => /^ */.exec(l.raw)[0].length;
  function block(indent) {
    if (pos >= lines.length) return null;
    if (lines[pos].raw.trim().startsWith('- ')) return list(indent);
    return map(indent);
  }
  function list(indent) {
    const arr = [];
    while (pos < lines.length && indentOf(lines[pos]) === indent && lines[pos].raw.trim().startsWith('-')) {
      const rest = lines[pos].raw.trim().slice(1).trim();
      if (rest === '') { pos++; arr.push(pos < lines.length && indentOf(lines[pos]) > indent ? block(indentOf(lines[pos])) : null); continue; }
      if (/^[\w.-]+\s*:(\s|$)/.test(rest)) {
        // "- key: value" starts a map whose keys align at indent + 2
        lines[pos] = { ...lines[pos], raw: `${' '.repeat(indent + 2)}${rest}` };
        arr.push(map(indent + 2));
      } else { pos++; arr.push(scalar(rest)); }
    }
    return arr;
  }
  function map(indent) {
    const obj = {};
    while (pos < lines.length && indentOf(lines[pos]) === indent && !lines[pos].raw.trim().startsWith('- ')) {
      const m = /^\s*([\w.\-"']+)\s*:\s*(.*)$/.exec(lines[pos].raw);
      if (!m) { pos++; continue; }
      const key = m[1].replace(/["']/g, '');
      const val = m[2];
      pos++;
      if (val === '|' || val === '>' || val === '|-') {
        const parts = [];
        while (pos < lines.length && indentOf(lines[pos]) > indent) parts.push(lines[pos++].raw.trim());
        obj[key] = parts.join('\n');
      } else if (val === '' ) {
        obj[key] = pos < lines.length && (indentOf(lines[pos]) > indent || (indentOf(lines[pos]) === indent && lines[pos].raw.trim().startsWith('- '))) ? block(indentOf(lines[pos])) : null;
      } else obj[key] = scalar(val);
    }
    return obj;
  }
  return lines.length ? block(indentOf(lines[0])) : null;
}

const LB_REVERSIBLE = new Set(['createTable', 'addColumn', 'createIndex', 'addForeignKeyConstraint', 'renameColumn', 'renameTable', 'addNotNullConstraint', 'addPrimaryKey', 'addUniqueConstraint', 'createView', 'createSequence', 'addDefaultValue', 'addAutoIncrement']);

function lbAttr(attrs, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(attrs);
  return m ? m[1] : undefined;
}

/** Normalised Liquibase changeSets from XML, YAML or JSON text. */
export function readLiquibase(path, text) {
  const ext = baseName(path).split('.').pop().toLowerCase();
  const sets = [];
  if (ext === 'xml') {
    const re = /<changeSet\b([^>]*)>([\s\S]*?)<\/changeSet>/g;
    let m;
    while ((m = re.exec(text))) {
      const body = m[2];
      const changes = [];
      const rollback = /<rollback\b/.test(body);
      const cre = /<(createTable|dropTable|addColumn|dropColumn|renameColumn|renameTable|modifyDataType|addNotNullConstraint|dropNotNullConstraint|createIndex|dropIndex|addForeignKeyConstraint|dropForeignKeyConstraint|addPrimaryKey|addUniqueConstraint|addDefaultValue|dropDefaultValue|createView|dropView|createSequence|dropSequence|sql|sqlFile|insert|update|delete|loadData|addAutoIncrement)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1>)/g;
      const bodyNoRb = body.replace(/<rollback\b[\s\S]*?<\/rollback>/g, '');
      let c;
      while ((c = cre.exec(bodyNoRb))) {
        const inner = c[4] ?? '';
        const columns = [...inner.matchAll(/<column\b([^>]*?)(\/>|>([\s\S]*?)<\/column>)/g)].map((cm) => ({
          name: lbAttr(cm[1], 'name'), type: lbAttr(cm[1], 'type'), defaultValue: lbAttr(cm[1], 'defaultValue'), defaultValueComputed: lbAttr(cm[1], 'defaultValueComputed'),
          nullable: /nullable="false"/.test(cm[3] ?? '') ? false : true, primaryKey: /primaryKey="true"/.test(cm[3] ?? ''),
        }));
        const attrs = {};
        for (const a of c[2].matchAll(/(\w+)="([^"]*)"/g)) attrs[a[1]] = a[2];
        const sql = c[1] === 'sql' ? inner.replace(/<!\[CDATA\[|\]\]>/g, '').trim() : null;
        changes.push({ type: c[1], attrs, columns, sql });
      }
      sets.push({ id: lbAttr(m[1], 'id'), author: lbAttr(m[1], 'author'), changes, rollback, line: lineOf(text, m.index) });
    }
    return sets;
  }
  if (ext === 'sql') {
    // Liquibase "formatted SQL": --changeset author:id  followed by statements, optional --rollback.
    const parts = text.split(/^--\s*changeset\s+/im);
    for (let i = 1; i < parts.length; i++) {
      const head = /^([^:\s]+):(\S+)/.exec(parts[i]);
      const body = parts[i].replace(/^.*\n?/, '');
      sets.push({ id: head?.[2], author: head?.[1], changes: [{ type: 'sql', attrs: {}, columns: [], sql: body.split('\n').filter((l) => !/^--\s*rollback/i.test(l)).join('\n') }], rollback: /^--\s*rollback/im.test(body), line: 1 });
    }
    return sets;
  }
  let doc = null;
  try { doc = ext === 'json' ? JSON.parse(text) : parseMiniYaml(text); } catch { return sets; }
  const log = doc?.databaseChangeLog ?? [];
  for (const item of Array.isArray(log) ? log : []) {
    const cs = item?.changeSet;
    if (!cs) continue;
    const changes = [];
    for (const ch of cs.changes ?? []) {
      const [type, body] = Object.entries(ch ?? {})[0] ?? [];
      if (!type) continue;
      const cols = (body?.columns ?? []).map((c) => c.column ?? c);
      changes.push({
        type, attrs: Object.fromEntries(Object.entries(body ?? {}).filter(([, v]) => typeof v !== 'object' || v === null)),
        columns: cols.map((c) => ({ name: c.name, type: c.type, defaultValue: c.defaultValue, nullable: c.constraints?.nullable !== false, primaryKey: c.constraints?.primaryKey === true })),
        sql: type === 'sql' ? (body?.sql ?? (typeof body === 'string' ? body : null)) : null,
      });
    }
    sets.push({ id: String(cs.id), author: cs.author, changes, rollback: Boolean(cs.rollback), line: 1 });
  }
  return sets;
}

const lbTrue = (v) => v === true || String(v).toLowerCase() === 'true';

/** `include`, `includeAll` and `sqlFile` references of a changelog, in file order. */
export function readLiquibaseIncludes(path, text) {
  const ext = baseName(path).split('.').pop().toLowerCase();
  const out = [];
  const add = (kind, p, rel) => { if (typeof p === 'string' && p) out.push({ kind, path: p, relative: lbTrue(rel) }); };
  if (ext === 'xml') {
    for (const m of text.matchAll(/<(include|includeAll|sqlFile)\b([^>]*?)\/?>/g)) add(m[1], lbAttr(m[2], m[1] === 'includeAll' ? 'path' : m[1] === 'include' ? 'file' : 'path'), lbAttr(m[2], 'relativeToChangelogFile'));
    return out;
  }
  let doc = null;
  try { doc = ext === 'json' ? JSON.parse(text) : parseMiniYaml(text); } catch { return out; }
  const log = doc?.databaseChangeLog;
  for (const item of Array.isArray(log) ? log : []) {
    if (item?.include) add('include', item.include.file, item.include.relativeToChangelogFile);
    if (item?.includeAll) add('includeAll', item.includeAll.path, item.includeAll.relativeToChangelogFile);
    for (const ch of item?.changeSet?.changes ?? []) if (ch?.sqlFile) add('sqlFile', ch.sqlFile.path, ch.sqlFile.relativeToChangelogFile);
  }
  return out;
}

function liquibaseToSql(set, dialect, out) {
  for (const ch of set.changes) {
    const a = ch.attrs;
    const t = a.tableName;
    const line = set.line;
    const col = ch.columns[0];
    const colSql = (c) => `${c.name} ${c.type ?? 'text'}${c.nullable === false || c.primaryKey ? ' NOT NULL' : ''}${c.primaryKey ? ' PRIMARY KEY' : ''}${c.defaultValue !== undefined ? ` DEFAULT '${c.defaultValue}'` : ''}${c.defaultValueComputed ? ` DEFAULT ${c.defaultValueComputed}` : ''}`;
    switch (ch.type) {
      case 'createTable': synth(`CREATE TABLE ${t} (${ch.columns.map(colSql).join(', ')});`, line, dialect, ch.type, out); break;
      case 'dropTable': synth(`DROP TABLE ${t};`, line, dialect, ch.type, out); break;
      case 'addColumn': for (const c of ch.columns) synth(`ALTER TABLE ${t} ADD COLUMN ${colSql(c)};`, line, dialect, ch.type, out); break;
      case 'dropColumn': synth(`ALTER TABLE ${t} DROP COLUMN ${a.columnName ?? col?.name};`, line, dialect, ch.type, out); break;
      case 'renameColumn': synth(`ALTER TABLE ${t} RENAME COLUMN ${a.oldColumnName} TO ${a.newColumnName};`, line, dialect, ch.type, out); break;
      case 'renameTable': synth(`ALTER TABLE ${a.oldTableName} RENAME TO ${a.newTableName};`, line, dialect, ch.type, out); break;
      case 'modifyDataType': synth(`ALTER TABLE ${t} ALTER COLUMN ${a.columnName} TYPE ${a.newDataType};`, line, dialect, ch.type, out); break;
      case 'addNotNullConstraint': synth(`ALTER TABLE ${t} ALTER COLUMN ${a.columnName} SET NOT NULL;`, line, dialect, ch.type, out); break;
      case 'dropNotNullConstraint': synth(`ALTER TABLE ${t} ALTER COLUMN ${a.columnName} DROP NOT NULL;`, line, dialect, ch.type, out); break;
      case 'createIndex': synth(`CREATE ${a.unique === 'true' || a.unique === true ? 'UNIQUE ' : ''}INDEX ${a.indexName ?? 'idx'} ON ${t} (${ch.columns.map((c) => c.name).join(', ')});`, line, dialect, ch.type, out); break;
      case 'dropIndex': synth(`DROP INDEX ${a.indexName};`, line, dialect, ch.type, out); break;
      case 'addForeignKeyConstraint': synth(`ALTER TABLE ${a.baseTableName} ADD CONSTRAINT ${a.constraintName ?? 'fk'} FOREIGN KEY (${a.baseColumnNames}) REFERENCES ${a.referencedTableName} (${a.referencedColumnNames})${a.onDelete ? ` ON DELETE ${a.onDelete}` : ''};`, line, dialect, ch.type, out); break;
      case 'dropForeignKeyConstraint': synth(`ALTER TABLE ${a.baseTableName} DROP CONSTRAINT ${a.constraintName};`, line, dialect, ch.type, out); break;
      case 'addPrimaryKey': synth(`ALTER TABLE ${t} ADD PRIMARY KEY (${a.columnNames});`, line, dialect, ch.type, out); break;
      case 'addUniqueConstraint': synth(`ALTER TABLE ${t} ADD CONSTRAINT ${a.constraintName ?? 'uq'} UNIQUE (${a.columnNames});`, line, dialect, ch.type, out); break;
      case 'sql': if (ch.sql) synth(ch.sql, line, dialect, 'sql', out); break;
      case 'insert': out.push({ kind: 'insert', table: { schema: null, name: t }, has_where: false, reads: [], joins: [], ctes: [], line, text: 'liquibase insert', origin: 'insert' }); break;
      case 'update': out.push({ kind: 'update', table: { schema: null, name: t }, has_where: false, reads: [], joins: [], ctes: [], line, text: 'liquibase update', origin: 'update' }); break;
      case 'delete': out.push({ kind: 'delete', table: { schema: null, name: t }, has_where: false, reads: [], joins: [], ctes: [], line, text: 'liquibase delete', origin: 'delete' }); break;
      default: break;
    }
  }
}

// ---------------------------------------------------------------- analysis entry point

/** Guess the SQL dialect from syntax hints when the caller does not say. */
export function inferEngine(sql) {
  // Comments quote names in any style: Prisma's warnings use backticks whatever the database.
  const text = sql.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ').replace(/--.*/g, ' ');
  if (/\[dbo\]|^\s*GO\s*$|\bIDENTITY\s*\(\s*\d+\s*,\s*\d+\s*\)|\b(?:N?VARCHAR\(MAX\)|NVARCHAR|UNIQUEIDENTIFIER|DATETIME2)\b|\bSET\s+NOCOUNT\b|\bsp_rename\b/im.test(text)) return 'mssql';
  if (/`[A-Za-z_]+`|\bENGINE\s*=|\bAUTO_INCREMENT\b|\bALGORITHM\s*=|\bDELIMITER\b/i.test(text)) return 'mysql';
  if (/\bAUTOINCREMENT\b|\bPRAGMA\b/i.test(text)) return 'sqlite';
  if (/\bCONCURRENTLY\b|[)'\w]\s*::\s*(?:text|int|integer|bigint|smallint|varchar|uuid|jsonb?|timestamptz?|date|numeric|boolean|regclass)\b|\$\$|\bUSING\s+(gin|gist|btree|brin|hash)\b|\bNOT VALID\b|\bplpgsql\b|\bserial\b|\bSET\s+LOGGED\b/i.test(text)) return 'postgresql';
  return null;
}

const tableKeyOf = (t, engine) => {
  if (!t) return null;
  const bare = engine === 'mysql' || engine === 'mariadb' || engine === 'sqlite';
  const schema = t.schema ?? (bare ? '' : normalizeEngine(engine) === 'mssql' ? 'dbo' : 'public');
  const key = `${schema}${schema ? '.' : ''}${t.name}`;
  return normalizeEngine(engine) === 'mssql' ? key.toLowerCase() : key;
};

function describe(st) {
  if (st.kind === 'alter_table') return `alter_table.${[...new Set(st.actions.map((a) => a.action))].join('+') || 'options'}`;
  return st.kind;
}

const nm = (x) => String(x?.name ?? x ?? '').toLowerCase();
/** [objectClass, lowercase name] pairs a statement drops or creates, for recreate detection. */
function objectNames(st, mode) {
  const cls = { index: 'index', view: 'view', trigger: 'trigger', function: 'function' };
  const m = /^(drop|create)_(index|view|trigger|function)$/.exec(st.kind ?? '');
  if (!m || m[1] !== mode) return [];
  const list = m[2] === 'index' && mode === 'drop' ? st.indexes : m[2] === 'view' && mode === 'drop' ? st.views : [st.name];
  return (list ?? []).map((x) => `${cls[m[2]]}:${nm(x)}`).filter((k) => !k.endsWith(':'));
}

/**
 * Analyse one migration file.
 * @param {string} path
 * @param {string} text
 * @param {{engine?: string, version?: string, table?: object}} [opts]
 * @returns {null | {framework: string, version: string|null, order_key: string, description: string, has_down: boolean, statements: object[], destructive: boolean, irreversible: boolean, parsed: object[], engine: string|null, no_transaction: boolean, extra: object}}
 */
export function analyzeMigration(path, text, opts = {}) {
  const info = detectFramework(path, text);
  if (!info) return null;
  // Syntax sniffing is only meaningful for files that are themselves SQL.
  const sqlText = ['flyway', 'golang-migrate', 'prisma', 'sql'].includes(info.framework) || info.kind === 'formatted-sql';
  const given = opts.engine ?? (sqlText ? inferEngine(text) : null);
  const engineHint = normalizeEngine(given) === 'mssql' ? 'mssql' : given;
  const dialect = engineHint === 'mssql' ? 'tsql' : engineHint ?? 'postgresql';
  let parsed = [];
  let has_down = false;
  let extra = {};
  let no_transaction = false;

  switch (info.framework) {
    case 'flyway': case 'golang-migrate': case 'prisma': case 'sql': {
      if (info.direction === 'down') return { ...info, has_down: false, statements: [], destructive: false, irreversible: false, parsed: [], engine: engineHint, no_transaction: false, extra: { direction: 'down' } };
      parsed = parseSql(text, { dialect });
      // Flyway runs each migration in a transaction unless it contains non-transactional statements.
      no_transaction = /^\s*--\s*flyway:executeInTransaction=false/im.test(text);
      break;
    }
    case 'rails': {
      const r = readRails(text, dialect);
      parsed = r.statements; has_down = r.has_down; no_transaction = r.no_transaction;
      break;
    }
    case 'django': { const r = readDjango(path, text, dialect); parsed = r.statements; has_down = r.has_down; extra = { dependencies: r.dependencies }; break; }
    case 'alembic': {
      const r = readAlembic(text, dialect);
      parsed = r.statements; has_down = r.has_down;
      extra = { revision: r.revision, down_revision: r.down_revision };
      info.version = r.revision;
      break;
    }
    case 'liquibase': {
      const sets = readLiquibase(path, text);
      for (const s of sets) liquibaseToSql(s, dialect, parsed);
      has_down = sets.length > 0 && sets.every((s) => s.rollback || s.changes.every((c) => LB_REVERSIBLE.has(c.type)));
      const includes = readLiquibaseIncludes(path, text);
      extra = { change_sets: sets.map((s) => ({ id: s.id, author: s.author, types: s.changes.map((c) => c.type), rollback: s.rollback })), ...(includes.length ? { includes } : {}) };
      break;
    }
    case 'laravel': { const r = readLaravel(text, dialect); parsed = r.statements; has_down = r.has_down; break; }
    case 'efcore': { const r = readEfCore(text, dialect); parsed = r.statements; has_down = r.has_down; break; }
    case 'knex': case 'typeorm': case 'sequelize': {
      const r = readJs(info.framework, text, dialect);
      parsed = r.statements; has_down = r.has_down;
      break;
    }
    default: break;
  }

  const engine = engineHint;
  const statements = [];
  let destructive = false;
  // A DROP of a function, trigger, view, procedure or index that the same file re-creates is a
  // replacement, not a loss of data.
  const created = new Set(parsed.flatMap((st) => objectNames(st, 'create')));
  for (const st of parsed) {
    if (['transaction', 'set', 'comment', 'unknown'].includes(st.kind) && st.kind !== 'unknown') continue;
    const table = st.table ? tableKeyOf(st.table, engine)
      : st.tables?.[0] ? tableKeyOf(st.tables[0], engine) : st.kind === 'create_index' || st.kind === 'create_trigger' ? tableKeyOf(st.table, engine) : null;
    let fc = null;
    if (st.kind !== 'run_python') fc = forecast(st, { engine: engine ?? opts.engine, version: opts.version, table: opts.table });
    const names = objectNames(st, 'drop');
    const recreated = names.length > 0 && names.every((k) => created.has(k));
    const isDestructive = (!recreated && Boolean(fc?.destructive)) || (st.kind === 'delete' && !st.has_where);
    if (isDestructive) destructive = true;
    statements.push({
      kind: st.kind === 'run_python' ? 'run_python' : describe(st),
      table,
      line: st.line ?? null,
      ...(recreated ? { recreated: true } : {}),
      forecast: fc ? { lock_mode: fc.lock_mode, rewrite: fc.rewrite, scan: fc.scan, transactional: fc.transactional, safer_alternative: fc.safer_alternative, rule_id: fc.rule_id, confidence: fc.confidence } : null,
    });
  }
  if (info.framework === 'django' && parsed.some((p) => p.kind === 'run_python')) has_down = has_down && true;
  return {
    ...info,
    has_down,
    statements,
    destructive,
    irreversible: destructive || !has_down,
    parsed,
    engine,
    no_transaction,
    extra,
  };
}

/** Statements recovered from db/schema.rb (same DSL reader as migrations). */
export function readSchemaRb(text, dialect = 'postgresql') {
  return readRails(text, dialect).statements;
}
