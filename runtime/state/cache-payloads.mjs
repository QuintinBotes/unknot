import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { packTextBytes, unpackTextBytes } from '../core/packed-text.mjs';
import { LANGUAGE_IDS } from '../graph/languages.mjs';

// The cache key is usually a Git object ID or SHA-256 digest. Preserve the
// spelling of keys from other caches and tag any pre-existing binary keys.
const hexKey = (text, prefix) => `lower(hex(unhex(substr(${text},${prefix.length + 1}))))`;
export const packBlob = (text) => `CASE
  WHEN length(${text}) IN (44,68) AND ${text}='git:'||${hexKey(text, 'git:')} THEN unhex('00'||substr(${text},5))
  WHEN length(${text})=71 AND ${text}='sha256:'||${hexKey(text, 'sha256:')} THEN unhex('01'||substr(${text},8))
  WHEN typeof(${text})='blob' THEN CAST(x'02'||${text} AS BLOB)
  ELSE ${text} END`;
export const unpackBlob = (value) => `CASE WHEN typeof(${value})<>'blob' THEN ${value}
  WHEN substr(${value},1,1)=x'00' THEN 'git:'||lower(hex(substr(${value},2)))
  WHEN substr(${value},1,1)=x'01' THEN 'sha256:'||lower(hex(substr(${value},2)))
  ELSE substr(${value},2) END`;

// Most extraction facts are already binary or live in an extraction page.
// Only try to compress large inline text. Escape old binary values that start
// with our tag, so arbitrary payloads still round-trip through file_index.
const tag = 'ff554b';
const packed = Buffer.from(tag + '01', 'hex');
const graphPacked = Buffer.from(tag + '02', 'hex');
// This dictionary is part of the on-disk encoding.
const graphDictionary = Buffer.from([
  '"return_type":', '"param_names":', '"parse_quality":', '"churn_commits":', '"last_change":', '"churn_lines":',
  '"members":', '"bases":[],"end_line":', `"extends":[],"implements":[],"language":"${LANGUAGE_IDS.CSHARP}","lines":`,
  '"type_kind":"class"', '"exported":true,', '"definitions":', '"semantic":', '"fp_lines":', '"imports":',
  '"namespace":', '"package":', '"parse_quality":"high"', '"by":', '"is_test":false', '"types":', '"owner":',
  '"specifier":', '"cyclomatic":', '"max_nesting":', '"params":', '"via":', '"kind":', '"exported":false',
  '"start_line":', '"end_line":', '"lines":', '"line":', '"language":', '"count":', '"spec":',
].join(''));
const graphOptions = { level: 1, windowBits: 11, memLevel: 1, chunkSize: 1024, dictionary: graphDictionary };
const graphReadOptions = { chunkSize: 2048, dictionary: graphDictionary };

function packGraphBytes(bytes) {
  if (bytes.length < 32) return null;
  const small = bytes.length < 2048;
  const body = small ? deflateRawSync(bytes, graphOptions) : packTextBytes(bytes, packed.length);
  if (!body || body.length + packed.length >= bytes.length) return null;
  return Buffer.concat([small ? graphPacked : packed, body]);
}
function repackGraphAttrs(value) {
  if (typeof value === 'string') return packGraphBytes(Buffer.from(value)) ?? value;
  if (value instanceof Uint8Array) {
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    if (bytes.subarray(0, packed.length).equals(packed)) {
      return packGraphBytes(unpackTextBytes(bytes.subarray(packed.length))) ?? value;
    }
  }
  return value;
}

export const packCacheFacts = (value) => `CASE
  WHEN typeof(${value})='text' AND length(CAST(${value} AS BLOB))>=256
    THEN coalesce(unknot_pack_cache(CAST(${value} AS BLOB)),${value})
  WHEN typeof(${value})='blob' AND substr(${value},1,3)=x'${tag}'
    THEN CAST(x'${tag}00'||${value} AS BLOB)
  ELSE ${value} END`;
export const unpackCacheFacts = (value) => `CASE
  WHEN typeof(${value})='blob' AND substr(${value},1,4)=x'${tag}01'
    THEN CAST(unknot_unpack_cache(substr(${value},5)) AS TEXT)
  WHEN typeof(${value})='blob' AND substr(${value},1,4)=x'${tag}00' THEN substr(${value},5)
  ELSE ${value} END`;

export const unpackGraphAttrs = (value) => `CASE WHEN typeof(${value})='blob' AND substr(${value},1,4)=x'${tag}02'
  THEN CAST(unknot_unpack_graph(substr(${value},5)) AS TEXT) ELSE ${unpackCacheFacts(value)} END`;

export const packGraphAttrs = (value) => `CASE
  WHEN typeof(${value})='text' AND length(CAST(${value} AS BLOB))>=32
    THEN coalesce(unknot_pack_graph_text(${value}),${value})
  WHEN typeof(${value})='blob' AND substr(${value},1,3)=x'${tag}'
    THEN CAST(x'${tag}00'||${value} AS BLOB)
  ELSE ${value} END`;

export function registerCachePayloads(db) {
  db.function('unknot_pack_cache', { deterministic: true }, (bytes) => {
    const body = packTextBytes(bytes, packed.length);
    return body && Buffer.concat([packed, body]);
  });
  db.function('unknot_pack_attr', { deterministic: true }, (text) => {
    if (typeof text !== 'string' || Buffer.byteLength(text) < 256) return text;
    const body = packTextBytes(Buffer.from(text), packed.length);
    return body ? Buffer.concat([packed, body]) : text;
  });
  db.function('unknot_unpack_cache', { deterministic: true }, (bytes) => unpackTextBytes(bytes));
  db.function('unknot_repack_graph', { deterministic: true }, repackGraphAttrs);
  db.function('unknot_unpack_graph', { deterministic: true }, (bytes) => inflateRawSync(bytes, graphReadOptions));
  db.function('unknot_pack_graph_text', { deterministic: true }, (text) =>
    typeof text === 'string' && Buffer.byteLength(text) >= 32 ? packGraphBytes(Buffer.from(text)) ?? text : text);
}
