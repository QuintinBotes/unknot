import { UnknotError } from './errors.mjs';

export function requireField(condition, message) {
  if (!condition) throw new UnknotError('UK_SCHEMA_INVALID', message);
}

export const label = (value) => typeof value === 'string' && /^[a-zA-Z0-9_.@-]{1,128}$/.test(value);

export function fields(value, keys, where) {
  requireField(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every((k) => keys.includes(k)), 'unexpected fields or format in ' + where);
}

export function list(value, where) {
  requireField(Array.isArray(value), where + ' must be an array');
  return value;
}
