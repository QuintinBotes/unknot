// Compact repeated fields when the complete original value can be recovered.
// An escaped BLOB remains a BLOB on read.
const home = (id) => `substr(${id},instr(${id},':')+1,instr(${id}||'#','#')-instr(${id},':')-1)`;
const pathMarker = "x''";
export const packNodePath = (path, id) => `CASE WHEN typeof(${path})='blob' THEN CAST(x'00'||${path} AS BLOB)
  WHEN length(CAST(${path} AS BLOB))>0 AND instr(${id},':')>0 AND instr(${id},char(0))=0
    AND ${path}=${home(id)} THEN ${pathMarker} ELSE ${path} END`;
export const readNodePath = (path, id) => `CASE WHEN ${path}=${pathMarker} THEN ${home(id)}
  WHEN typeof(${path})='blob' THEN substr(${path},2) ELSE ${path} END`;

const labels = ['observed', 'corroborated', 'inferred', 'unknown', 'contradicted'];
const labelBytes = new Map(labels.map((label, index) => [label, Buffer.of(index + 1)]));
export const encodeLabel = (label) => labelBytes.get(label) ??
  (label instanceof Uint8Array ? Buffer.concat([Buffer.of(0), label]) : label);
const token = (i) => `x'0${i + 1}'`;
export const packLabel = (value) => `CASE ${value} ${labels.map((name, i) => `WHEN '${name}' THEN ${token(i)}`).join(' ')}
  ELSE CASE WHEN typeof(${value})='blob' THEN CAST(x'00'||${value} AS BLOB) ELSE ${value} END END`;
export const readLabel = (value) => `CASE ${value} ${labels.map((name, i) => `WHEN ${token(i)} THEN '${name}'`).join(' ')}
  ELSE CASE WHEN typeof(${value})='blob' THEN substr(${value},2) ELSE ${value} END END`;

const single = (value) => `'["f-'||lower(hex(${value}))||'"]'`;
export const readEvidence = (value) => `CASE WHEN typeof(${value})='blob' THEN
  CASE WHEN substr(${value},1,1)=x'00' THEN substr(${value},2)
    WHEN length(${value})=13 THEN ${single(`substr(${value},2)`)}
    ELSE unknot_read_evidence(substr(${value},2)) END ELSE ${value} END`;

// Most nodes cite one fact. Encode that case directly in SQLite.
export const packEvidence = (value) => `CASE WHEN typeof(${value})='text' AND length(CAST(${value} AS BLOB))=30
  AND substr(${value},1,4)='["f-' AND substr(${value},29)='"]'
  AND substr(${value},5,24) NOT GLOB '*[^0-9a-f]*'
  THEN CAST(x'01'||unhex(substr(${value},5,24)) AS BLOB)
  WHEN typeof(${value})='blob' OR length(${value})>30 THEN unknot_pack_evidence(${value})
  ELSE ${value} END`;

export function registerGraphFields(db) {
  db.function('unknot_pack_evidence', { deterministic: true }, (value) => {
    if (value instanceof Uint8Array) return Buffer.concat([Buffer.of(0), value]);
    if (typeof value !== 'string' || value.length < 30 || (value.length - 1) % 29 !== 0 || !/^\["f-[0-9a-f]{24}"(?:,"f-[0-9a-f]{24}")*\]$/.test(value)) return value;
    return Buffer.from('01' + value.match(/[0-9a-f]{24}/g).join(''), 'hex');
  });
  db.function('unknot_read_evidence', { deterministic: true }, (bytes) => {
    const ids = [];
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let at = 0; at < buf.length; at += 12) ids.push('f-' + buf.toString('hex', at, at + 12));
    return JSON.stringify(ids);
  });
}
