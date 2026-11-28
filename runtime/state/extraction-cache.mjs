// Only per-file extractor results use this encoding. Discovery, linker state and
// projection keys share file_index but have their own formats.
import { deflateSync, inflateSync } from 'node:zlib';

const MIN_PACKED_BYTES = 1024;
const MAX_PACKED_BYTES = 16 * 1024 * 1024;

export function encodeExtraction(json) {
  const bytes = Buffer.byteLength(json);
  // Larger results stay readable as JSON without an unbounded inflate allocation.
  if (bytes < MIN_PACKED_BYTES || bytes > MAX_PACKED_BYTES) return json;
  const packed = deflateSync(json, { level: 1 });
  return packed.length < bytes ? packed : json;
}

export function readExtraction(value) {
  const json = typeof value === 'string' ? value : inflateSync(value, { maxOutputLength: MAX_PACKED_BYTES }).toString('utf8');
  return JSON.parse(json);
}
