import { packTextBytes, unpackTextBytes } from '../core/packed-text.mjs';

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

export function registerCachePayloads(db) {
  db.function('unknot_pack_cache', { deterministic: true }, (bytes) => {
    const body = packTextBytes(bytes, packed.length);
    return body && Buffer.concat([packed, body]);
  });
  db.function('unknot_pack_attr', { deterministic: true }, (text) => {
    if (text == null || Buffer.byteLength(text) < 256) return text;
    const body = packTextBytes(Buffer.from(text), packed.length);
    return body ? Buffer.concat([packed, body]) : text;
  });
  db.function('unknot_unpack_cache', { deterministic: true }, (bytes) => unpackTextBytes(bytes));
}
