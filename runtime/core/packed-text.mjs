import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

const options = { params: { [constants.BROTLI_PARAM_QUALITY]: 1 } };

export function packTextBytes(bytes, overhead = 0) {
  const packed = brotliCompressSync(bytes, options);
  return packed.length + overhead < bytes.length ? packed : null;
}

export const unpackTextBytes = brotliDecompressSync;

export function packText(text) {
  return text.length < 1024 ? text : packTextBytes(Buffer.from(text)) ?? text;
}

export const unpackText = (value) => typeof value === 'string' ? value : unpackTextBytes(value).toString('utf8');
