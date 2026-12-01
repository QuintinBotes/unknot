import { textMatch } from './dictionary-keys.mjs';
import { packEdgeEndpoints, edgeWriteTriggers, unusedGraphName } from './edge-endpoints.mjs';
import { compactEdgeFields, packEdgeEvidence } from './edge-evidence.mjs';
import { MAX_PROFILES, MAX_SOURCE_BYTES } from './fact-source-profiles.mjs';
import { packFactObjects } from './fact-objects.mjs';
import { packSourceRefs, SOURCE_REF_SQL } from './fact-source-refs.mjs';
import { packGraphAttributes } from './graph-attributes.mjs';
import { packCacheFacts, packGraphAttrs, unpackCacheFacts, unpackGraphAttrs } from './cache-payloads.mjs';
import { packEvidence, packLabel, packNodePath, readEvidence, readLabel, readNodePath, registerGraphFields } from './graph-fields.mjs';
import { packFileRows } from './store-keys.mjs';

export const factIdKey = (id) => typeof id === 'string' && id.length === 26 && /^f-[0-9a-f]{24}$/.test(id)
  ? Buffer.from(id.slice(2), 'hex') : id;

const idText = (key) => `'f-'||lower(hex(${key}))`;
const packedId = (id) => `unhex(substr(${id},3))`;
const compactId = (id) => `CASE WHEN length(${id})=26 AND ${id}=${idText(packedId(id))}
  THEN ${packedId(id)} ELSE ${id} END`;
const firstId = (list) => `unhex(substr(${list},5,24))`;
const idList = (key) => `'["f-'||lower(hex(${key}))||'"]'`;
const compactList = (list) => `CASE WHEN length(${list})=30 AND ${list}=${idList(firstId(list))}
  THEN ${firstId(list)} ELSE ${list} END`;

const factRows = (binaryKey = false) => `
  CREATE TABLE fact_rows(
    id_key BLOB,
    id TEXT GENERATED ALWAYS AS (CASE WHEN typeof(id_key)='blob' THEN ${idText('id_key')} ELSE id_key END) VIRTUAL${binaryKey ? '' : ' UNIQUE'},
    generation INTEGER NOT NULL,
    kind_key BLOB NOT NULL,
    kind TEXT GENERATED ALWAYS AS (CASE kind_key WHEN 0 THEN 'node' WHEN 1 THEN 'edge' ELSE kind_key END) VIRTUAL,
    subject_key INTEGER NOT NULL REFERENCES edge_names(n),
    predicate TEXT, object TEXT, object_key INTEGER REFERENCES edge_names(n),
    attrs TEXT, node_attrs INTEGER NOT NULL DEFAULT 0, attr_key INTEGER REFERENCES graph_attr_values(id),
    source_ref TEXT, source_tail TEXT,
    observation_id INTEGER NOT NULL REFERENCES fact_observations(id),
    source_profile INTEGER REFERENCES fact_source_profiles(id), source_inline TEXT,
    scope TEXT, contradicts TEXT, path TEXT, expires_at TEXT, digest TEXT
  );
`;

const factIndexes = `
  CREATE INDEX facts_subject_key ON fact_rows(subject_key);
  CREATE INDEX facts_object ON fact_rows(object) WHERE object IS NOT NULL;
  CREATE INDEX facts_object_key ON fact_rows(object_key) WHERE object_key IS NOT NULL;
  CREATE INDEX facts_observation ON fact_rows(observation_id);
  CREATE TRIGGER fact_attrs_inline AFTER UPDATE OF attrs ON fact_rows
    WHEN NEW.attr_key IS NOT NULL AND NEW.attr_key IS OLD.attr_key BEGIN
    UPDATE fact_rows SET attr_key=NULL WHERE rowid=NEW.rowid;
  END;
`;

function factsView(packed = false, compact = false, migrating = false) {
  const attrs = (value) => compact ? unpackGraphAttrs(value) : packed ? unpackCacheFacts(value) : value;
  const sourceRef = SOURCE_REF_SQL.replaceAll('f.subject', 's.name');
  const source = (field, index) => `coalesce((SELECT ${field} FROM fact_source_profiles WHERE id=f.source_profile),
    json_extract(f.source_inline,'$[${index}]')) AS ${field}`;
  const select = (object, join) => `SELECT ${migrating ? 'f.rowid, f.id_key, f.observation_id, f.subject_key, f.object_key, ' : ''}f.id, f.generation, f.kind, s.name AS subject, f.predicate, ${object} AS object,
    CASE WHEN f.attr_key IS NOT NULL THEN (SELECT attrs FROM graph_attr_values WHERE id=f.attr_key)
      WHEN f.node_attrs=1 THEN (SELECT ${attrs('attrs')} FROM node_rows WHERE name_key=f.subject_key) ELSE ${attrs('f.attrs')} END AS attrs,
    ${source('source_type', 0)},
    ${sourceRef} AS source_ref,
    ${source('extractor', 1)},
    (SELECT observed_at FROM fact_observations WHERE id=f.observation_id) AS observed_at,
    (SELECT commit_sha FROM fact_observations WHERE id=f.observation_id) AS commit_sha,
    ${source('confidence', 2)},
    CASE typeof(f.scope) WHEN 'null' THEN '[]' WHEN 'blob' THEN NULL ELSE f.scope END AS scope,
    CASE typeof(f.contradicts) WHEN 'null' THEN '[]' WHEN 'blob' THEN NULL ELSE f.contradicts END AS contradicts,
    f.path, f.expires_at, f.digest
    FROM fact_rows f JOIN edge_names s ON s.n=f.subject_key ${join}`;
  if (migrating) return select('coalesce(o.name, f.object)', 'LEFT JOIN edge_names o ON o.n=f.object_key WHERE f.rowid>? AND f.rowid<=? ORDER BY f.rowid');
  const direct = select('f.object', 'WHERE f.object_key IS NULL');
  const interned = select('o.name', 'JOIN edge_names o ON o.n=f.object_key');
  // Schema 19's ID lookups returned each arm in text ID order. Keep that
  // order for provenance readers that take the first few matching IDs.
  const ordered = (sql) => packed ? `SELECT * FROM (${sql} ORDER BY f.id)` : sql;
  return `CREATE VIEW facts AS ${ordered(direct)} UNION ALL ${ordered(interned)};`;
}

const nodeRows = `
  CREATE TABLE node_rows(
    name_key INTEGER PRIMARY KEY REFERENCES edge_names(n),
    type TEXT NOT NULL, name TEXT, path TEXT, attrs TEXT NOT NULL,
    label TEXT NOT NULL, fact_ids BLOB NOT NULL
  );
`;

const legacyEvidence = (value) => `CASE WHEN typeof(${value})='blob' THEN ${idList(value)} ELSE ${value} END`;

function nodeViews(packed = false, compact = false, pagedNames = null) {
  const writeAttrs = compact ? packGraphAttrs('NEW.attrs') : packed ? packCacheFacts('NEW.attrs') : 'NEW.attrs';
  const readAttrs = compact ? unpackGraphAttrs('n.attrs') : packed ? unpackCacheFacts('n.attrs') : 'n.attrs';
  const nodeFacts = (row) => (compact ? readEvidence : legacyEvidence)(row + '.fact_ids');
  const writePath = compact ? packNodePath('NEW.path', 'NEW.id') : 'NEW.path';
  const readPath = compact ? readNodePath('n.path', 'k.name') : 'n.path';
  const writeLabel = compact ? packLabel('NEW.label') : 'NEW.label';
  const shownLabel = compact ? readLabel('n.label') : 'n.label';
  const writeEvidence = compact ? packEvidence(legacyEvidence('NEW.fact_ids')) : compactList('NEW.fact_ids');
  const match = (name) => pagedNames ? textMatch('name', name) : `name=${name}`;
  const nameKey = (name) => `(SELECT n FROM edge_names WHERE ${match(name)})`;
  const ensureName = `INSERT INTO edge_names(name) SELECT NEW.id WHERE NOT EXISTS (SELECT 1 FROM edge_names WHERE ${match('NEW.id')});`;
  const pruneName = (id) => `DELETE FROM edge_names WHERE ${match(id)} AND ${pagedNames ?? unusedGraphName};`;
  // Preserve shared attributes before a node changes or is replaced. Looking at
  // the previous node also works on connections with recursive triggers off.
  const firstFact = `json_extract(CASE WHEN json_valid(${nodeFacts('n')}) THEN ${nodeFacts('n')} END,'$[0]')`;
  const factMatch = compact ? `fact_rows.id_key=CASE WHEN typeof(n.fact_ids)='blob' AND length(n.fact_ids)=13
      AND substr(n.fact_ids,1,1)=x'01' THEN substr(n.fact_ids,2) ELSE ${compactId(firstFact)} END` : packed
    ? `fact_rows.id_key=CASE WHEN typeof(n.fact_ids)='blob' AND length(n.fact_ids)=12
      THEN n.fact_ids ELSE ${compactId(firstFact)} END`
    : `fact_rows.id=${firstFact}`;
  const detach = (keys) => `UPDATE fact_rows SET attrs=n.attrs,node_attrs=0 FROM node_rows n
    WHERE n.name_key IN (${keys}) AND fact_rows.node_attrs=1 AND fact_rows.subject_key=n.name_key
      AND ${factMatch};`;
  return `
    CREATE INDEX nodes_type ON node_rows(type);
    CREATE VIEW nodes AS SELECT k.name AS id,n.type,n.name,${readPath} AS path,${readAttrs} AS attrs,${shownLabel} AS label,${nodeFacts('n')} AS fact_ids
      FROM node_rows n JOIN edge_names k ON k.n=n.name_key;
    CREATE TRIGGER nodes_insert INSTEAD OF INSERT ON nodes BEGIN
      ${ensureName}
      INSERT INTO node_rows VALUES(${nameKey('NEW.id')},NEW.type,NEW.name,${writePath},${writeAttrs},${writeLabel},${writeEvidence});
      ${pruneName('NEW.id')}
    END;
    CREATE TRIGGER nodes_update INSTEAD OF UPDATE ON nodes BEGIN
      ${ensureName}
      UPDATE node_rows SET name_key=${nameKey('NEW.id')},type=NEW.type,name=NEW.name,path=${writePath},
        attrs=${writeAttrs},label=${writeLabel},fact_ids=${writeEvidence}
        WHERE name_key=${nameKey('OLD.id')};
      ${pruneName('NEW.id')}
      ${pruneName('OLD.id')}
    END;
    CREATE TRIGGER nodes_delete INSTEAD OF DELETE ON nodes BEGIN
      DELETE FROM node_rows WHERE name_key=${nameKey('OLD.id')};
      ${pruneName('OLD.id')}
    END;
    ${pagedNames ? '' : `CREATE TRIGGER node_attrs_replace BEFORE INSERT ON node_rows BEGIN
      ${detach('NEW.name_key')}
    END;
    CREATE TRIGGER node_attrs_update BEFORE UPDATE ON node_rows
      WHEN OLD.name_key IS NOT NEW.name_key OR OLD.attrs IS NOT NEW.attrs OR OLD.fact_ids IS NOT NEW.fact_ids BEGIN
      ${detach('OLD.name_key, NEW.name_key')}
    END;
    CREATE TRIGGER node_attrs_delete BEFORE DELETE ON node_rows BEGIN
      ${detach('OLD.name_key')}
    END;`}
  `;
}

// A schema-18 database can still have pending legacy graph layout work if its
// last map ran before those migrations. Finish it under the migration's lock.
function prepareLegacyGraph(db) {
  const store = {
    db,
    get: (sql, ...args) => db.prepare(sql).get(...args),
    run: (sql, ...args) => db.prepare(sql).run(...args),
    meta: (key) => db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null,
    tx: (fn) => fn(),
  };
  packEdgeEndpoints(store);
  packEdgeEvidence(store);
  packFactObjects(store);
  packSourceRefs(store);
  packGraphAttributes(store);
}

export function migrateCompactGraph(db) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='node_rows'").get()) return;
  prepareLegacyGraph(db);
  db.exec(`
    DROP TRIGGER node_attrs_replace; DROP TRIGGER node_attrs_update; DROP TRIGGER node_attrs_delete;
    DROP TRIGGER fact_objects_delete; DROP TRIGGER fact_objects_replace; DROP TRIGGER fact_objects_update;
    DROP TRIGGER edges_insert; DROP TRIGGER edges_update; DROP TRIGGER edges_delete;
    DROP VIEW facts;
    ALTER TABLE fact_rows RENAME TO fact_rows_v18;
    ${nodeRows}
    INSERT OR IGNORE INTO edge_names(name) SELECT id FROM nodes
      UNION SELECT subject FROM fact_rows_v18;
    INSERT INTO node_rows
      SELECT k.n,n.type,n.name,n.path,n.attrs,n.label,${compactList('n.fact_ids')}
      FROM nodes n JOIN edge_names k ON k.name=n.id;
    DROP TABLE nodes;

    INSERT OR IGNORE INTO fact_observations(observed_at,commit_sha)
      SELECT DISTINCT observed_at,commit_sha FROM fact_rows_v18 WHERE observation_id IS NULL;
    INSERT INTO fact_source_profiles(source_type,extractor,confidence)
      SELECT f.source_type,f.extractor,f.confidence FROM fact_rows_v18 f WHERE f.source_profile IS NULL
        AND NOT EXISTS (SELECT 1 FROM fact_source_profiles p
          WHERE p.source_type=f.source_type AND p.extractor=f.extractor AND p.confidence=f.confidence)
        AND length(CAST(f.source_type||f.extractor||f.confidence AS BLOB))<=${MAX_SOURCE_BYTES}
      GROUP BY f.source_type,f.extractor,f.confidence ORDER BY count(*) DESC
      LIMIT (SELECT max(0,${MAX_PROFILES}-count(*)) FROM fact_source_profiles);
    ${factRows()}
    INSERT INTO fact_rows(rowid,id_key,generation,kind_key,subject_key,predicate,object,object_key,
      attrs,node_attrs,attr_key,source_ref,source_tail,observation_id,source_profile,source_inline,scope,contradicts,path,expires_at,digest)
      SELECT f.rowid,${compactId('f.id')},f.generation,CASE f.kind WHEN 'node' THEN 0 WHEN 'edge' THEN 1 ELSE f.kind END,
        s.n,f.predicate,CASE WHEN coalesce(f.object_key,o.n) IS NULL THEN f.object END,coalesce(f.object_key,o.n),
        f.attrs,f.node_attrs,f.attr_key,f.source_ref,f.source_tail,
        coalesce(f.observation_id,(SELECT id FROM fact_observations obs WHERE obs.observed_at=f.observed_at AND obs.commit_sha IS f.commit_sha)),
        coalesce(f.source_profile,p.id),
        CASE WHEN f.source_profile IS NULL AND p.id IS NULL THEN json_array(f.source_type,f.extractor,f.confidence) END,
        CASE WHEN f.source_profile IS NULL THEN nullif(coalesce(f.scope,x''),'[]') END,
        CASE WHEN f.source_profile IS NULL THEN nullif(coalesce(f.contradicts,x''),'[]') END,f.path,f.expires_at,f.digest
      FROM fact_rows_v18 f JOIN edge_names s ON s.name=f.subject
      LEFT JOIN edge_names o ON f.object_key IS NULL AND f.kind='edge' AND o.name=f.object
      LEFT JOIN fact_source_profiles p ON f.source_profile IS NULL
        AND p.source_type=f.source_type AND p.extractor=f.extractor AND p.confidence=f.confidence
      ORDER BY f.rowid;
    DROP TABLE fact_rows_v18;
    ${factIndexes}
    ${factsView()}
    ${nodeViews()}
    ${edgeWriteTriggers(unusedGraphName)}
    CREATE TRIGGER graph_names_no_edit BEFORE UPDATE ON edge_names
      WHEN NEW.n IS NOT OLD.n OR NEW.name IS NOT OLD.name
      BEGIN SELECT RAISE(ABORT,'graph names are immutable'); END;
    CREATE TRIGGER graph_names_no_replace BEFORE INSERT ON edge_names
      WHEN EXISTS (SELECT 1 FROM edge_names WHERE n=NEW.n OR name=NEW.name)
      BEGIN SELECT RAISE(ABORT,'graph names are immutable'); END;
    DELETE FROM meta WHERE key IN ('facts:inline-through','facts:share-node-attrs','facts:pack-source-profiles');
  `);
  packFileRows(db);
}

// The text ID remains a virtual column for reads, but the only ID index
// carries the packed keys. Preserve rowids to keep the graph's merge order.
export function migrateFactKeysAndAttrs(db) {
  const beforeAttrs = 'generation,kind_key,subject_key,predicate,object,object_key';
  const afterAttrs = 'node_attrs,attr_key,source_ref,source_tail,observation_id,source_profile,source_inline,scope,contradicts,path,expires_at,digest';
  db.exec(`
    DROP VIEW facts;
    DROP VIEW nodes;
    DROP TRIGGER node_attrs_replace; DROP TRIGGER node_attrs_update; DROP TRIGGER node_attrs_delete;
    DROP TRIGGER edges_insert; DROP TRIGGER edges_update; DROP TRIGGER edges_delete;
    DROP INDEX nodes_type;
    ALTER TABLE fact_rows RENAME TO fact_rows_v19;
    ${factRows(true)}
    INSERT INTO fact_rows(rowid,id_key,${beforeAttrs},attrs,${afterAttrs})
      SELECT rowid,${compactId('id')},${beforeAttrs},${packCacheFacts('attrs')},${afterAttrs}
      FROM fact_rows_v19 ORDER BY rowid;
    DROP TABLE fact_rows_v19;
    CREATE UNIQUE INDEX facts_id_key ON fact_rows(id_key);
    ${factIndexes}
    UPDATE node_rows SET attrs=${packCacheFacts('attrs')}
      WHERE (typeof(attrs)='text' AND length(CAST(attrs AS BLOB))>=256)
        OR (typeof(attrs)='blob' AND substr(attrs,1,3)=x'ff554b');
    ${factsView(true)}
    ${nodeViews(true)}
    ${edgeWriteTriggers(unusedGraphName)}
  `);
}

export function compactGraphFields(db) {
  registerGraphFields(db);
  db.exec(`
    DROP VIEW facts;
    DROP VIEW nodes;
    DROP INDEX nodes_type;
    DROP TRIGGER node_attrs_replace; DROP TRIGGER node_attrs_update; DROP TRIGGER node_attrs_delete;
  `);
  // A bounded range keeps the materialized values off the JS heap and gives
  // V8 a chance to reclaim compression buffers between SQLite statements.
  for (const [table, extra] of [['node_rows', ''], ['fact_rows', 'AND attr_key IS NULL AND node_attrs=0']]) {
    const boundary = db.prepare(`SELECT max(id) AS id FROM (
      SELECT rowid AS id FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT 512)`);
    const update = db.prepare(`WITH packed AS MATERIALIZED (
        SELECT rowid AS id,unknot_repack_graph(attrs) AS value FROM ${table}
        WHERE rowid>? AND rowid<=? AND length(CAST(attrs AS BLOB))>=32 ${extra})
      UPDATE ${table} SET attrs=packed.value FROM packed
        WHERE rowid=packed.id AND length(CAST(packed.value AS BLOB))<length(CAST(attrs AS BLOB))`);
    const fields = table === 'node_rows' && db.prepare(`UPDATE node_rows AS n
      SET path=${packNodePath('n.path', 'k.name')}, label=${packLabel('n.label')},
        fact_ids=${packEvidence(legacyEvidence('n.fact_ids'))}
      FROM edge_names k WHERE n.name_key=k.n AND n.rowid>? AND n.rowid<=?`);
    let after = Number.MIN_SAFE_INTEGER;
    for (let end; (end = boundary.get(after).id) !== null; after = end) {
      if (fields) fields.run(after, end);
      update.run(after, end);
    }
  }
  db.exec(`${factsView(true, true)} ${nodeViews(true, true)}`);
  compactEdgeFields(db, edgeWriteTriggers(unusedGraphName));
}

export function detachFactRows(db, pagedNames) {
  db.exec(`
    DROP VIEW facts;
    DROP VIEW nodes;
    DROP INDEX nodes_type;
    DROP TRIGGER node_attrs_replace;
    DROP TRIGGER node_attrs_update;
    DROP TRIGGER node_attrs_delete;
    DROP TRIGGER edges_insert;
    DROP TRIGGER edges_update;
    DROP TRIGGER edges_delete;
    DROP TABLE fact_rows;
    DROP TABLE fact_source_profiles;
    ${nodeViews(true, true, pagedNames)}
    ${edgeWriteTriggers(pagedNames, true)}
  `);
}

export const legacyFactBatch = (db) => db.prepare(factsView(true, true, true));
