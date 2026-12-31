/**
 * Turns documents into JSON text for SQLite and back, without losing types.
 *
 * Dates are stored as {"$date": "<ISO>"} and ObjectIds as {"$oid": "<hex>"},
 * MongoDB's own Extended JSON notation, so ids and dates come back as exactly
 * what the models wrote. The Python backend reads the same notation in
 * backend/app/store.py.
 */
import mongoose from 'mongoose';

const { ObjectId, EJSON } = mongoose.mongo.BSON;

export { ObjectId };

export function isObjectId(value) {
  return value != null && value._bsontype === 'ObjectId';
}

/** An object literal, as opposed to a date, an id, a regex or an array. */
export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return !(value instanceof Date) && !(value instanceof RegExp) && value._bsontype === undefined;
}

/**
 * Deep copy made only of plain objects, arrays and scalars. Mongoose arrays,
 * subdocuments and getters unwrap through toBSON(), as they do on their way to
 * MongoDB. Undefined becomes null there, so it does here too.
 */
export function toPlain(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') {
    if (typeof value === 'function' || typeof value === 'symbol') return null;
    return value;
  }
  if (value instanceof Date) return new Date(value.getTime());
  if (isObjectId(value)) return new ObjectId(value.toHexString());
  if (value instanceof RegExp || value._bsontype !== undefined) return value;
  if (typeof value.toBSON === 'function') {
    const unwrapped = value.toBSON();
    if (unwrapped !== value) return toPlain(unwrapped);
  }
  if (Array.isArray(value)) return Array.from(value, toPlain);
  const entries = value instanceof Map ? value.entries() : Object.entries(value);
  const out = {};
  for (const [key, item] of entries) {
    if (typeof item === 'function') continue;
    out[key] = toPlain(item);
  }
  return out;
}

function toTagged(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    // JSON has no NaN, no infinities and no negative zero.
    if (Object.is(value, -0)) return { $numberDouble: '-0.0' };
    return Number.isFinite(value) ? value : { $numberDouble: String(value) };
  }
  if (typeof value === 'bigint') return { $numberLong: value.toString() };
  if (typeof value !== 'object') return value;
  if (value instanceof Date) {
    const ms = value.getTime();
    // An invalid date has no ISO form; MongoDB would have refused it as well.
    if (Number.isNaN(ms)) throw new TypeError('Cannot store an invalid date');
    return { $date: value.toISOString() };
  }
  if (isObjectId(value)) return { $oid: value.toHexString() };
  if (Array.isArray(value)) return value.map(toTagged);
  if (value instanceof RegExp || value._bsontype !== undefined) {
    return EJSON.serialize(value, { relaxed: false });
  }
  const out = {};
  for (const key of Object.keys(value)) out[key] = toTagged(value[key]);
  return out;
}

function fromTagged(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = fromTagged(value[i]);
    return value;
  }
  const keys = Object.keys(value);
  if (keys.length > 0 && keys[0].charCodeAt(0) === 36 /* $ */) {
    if (keys.length === 1) {
      if (typeof value.$oid === 'string') return new ObjectId(value.$oid);
      if (typeof value.$date === 'string') return new Date(value.$date);
      if (typeof value.$numberDouble === 'string') return Number(value.$numberDouble);
    }
    return EJSON.deserialize(value, { relaxed: false });
  }
  for (const key of keys) value[key] = fromTagged(value[key]);
  return value;
}

export function encode(doc) {
  return JSON.stringify(toTagged(doc));
}

export function decode(text) {
  return fromTagged(JSON.parse(text));
}

/** The text form of an _id, used as the row key. */
export function idKey(id) {
  if (isObjectId(id)) return id.toHexString();
  return typeof id === 'string' ? id : JSON.stringify(toTagged(id));
}
