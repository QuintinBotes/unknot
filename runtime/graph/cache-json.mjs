// Disposable mapper artifacts can be rebuilt from their inputs. Existing stores hold UTF-8 JSON.
import { gzipSync, gunzipSync } from 'node:zlib';
import { casGet, casPut } from '../state/cas.mjs';

const MAX_PACKED_BYTES = 256 * 1024 * 1024;
const isGzip = (bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b;

export function cacheJSONBytes(bytes) {
  return isGzip(bytes) ? gunzipSync(bytes, { maxOutputLength: MAX_PACKED_BYTES }) : bytes;
}

export function readCacheJSON(ctx, ref) {
  return JSON.parse(cacheJSONBytes(casGet(ctx, ref)).toString('utf8'));
}

export function packCacheJSON(bytes) {
  // Bound decompression and keep small or incompressible values in their original form.
  if (bytes.length < 1024 || bytes.length > MAX_PACKED_BYTES) return bytes;
  const packed = gzipSync(bytes, { level: 1 });
  return packed.length < bytes.length ? packed : bytes;
}

export function encodeCacheJSON(value) { return packCacheJSON(Buffer.from(JSON.stringify(value))); }

export function putCacheJSON(ctx, bytes, label) {
  return casPut(ctx, bytes, { label, mediaType: isGzip(bytes) ? 'application/gzip' : 'application/json' });
}
