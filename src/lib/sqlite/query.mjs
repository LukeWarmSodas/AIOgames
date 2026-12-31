/**
 * The part of MongoDB's query language this app uses: filters, updates,
 * sorting and projections, applied to plain documents.
 *
 * Anything that is not implemented throws, so a new query fails in development
 * instead of quietly matching the wrong rows.
 */
import { isObjectId, isPlainObject } from './codec.mjs';

function unsupported(what) {
  return new Error(`${what} is not supported by the SQLite store (src/lib/sqlite/query.mjs)`);
}

// ---------------------------------------------------------------------------
// Comparing values

/** Stands for an empty list while sorting: it comes before everything, null included. */
const EMPTY_LIST = Symbol('empty list');

/** MongoDB's sort order between types. */
function typeRank(value) {
  if (value === EMPTY_LIST) return 0;
  if (value === undefined || value === null) return 1;
  switch (typeof value) {
    case 'number':
    case 'bigint': return 2;
    case 'string': return 3;
    case 'boolean': return 8;
    default:
  }
  if (Array.isArray(value)) return 5;
  if (isObjectId(value)) return 7;
  if (value instanceof Date) return 9;
  if (value instanceof RegExp) return 11;
  if (value._bsontype === 'Long' || value._bsontype === 'Double' || value._bsontype === 'Int32' || value._bsontype === 'Decimal128') return 2;
  if (value._bsontype === undefined) return 4;
  return 6;
}

function compareStrings(a, b) {
  if (a === b) return 0;
  // UTF-8 byte order, which differs from JavaScript's for emoji and the like.
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

export function compare(a, b) {
  const rank = typeRank(a);
  const difference = rank - typeRank(b);
  if (difference !== 0) return difference;
  switch (rank) {
    case 0:
    case 1: return 0;
    case 2: {
      const [x, y] = [Number(a), Number(b)];
      return x < y ? -1 : x > y ? 1 : 0;
    }
    case 3: return compareStrings(a, b);
    case 4: {
      const [left, right] = [Object.entries(a), Object.entries(b)];
      for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
        const byType = typeRank(left[i][1]) - typeRank(right[i][1]);
        const order = byType || compareStrings(left[i][0], right[i][0]) || compare(left[i][1], right[i][1]);
        if (order !== 0) return order;
      }
      return left.length - right.length;
    }
    case 5:
      for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
        const order = compare(a[i], b[i]);
        if (order !== 0) return order;
      }
      return a.length - b.length;
    case 7: return compareStrings(a.toHexString(), b.toHexString());
    case 8: return Number(a) - Number(b);
    case 9: return a.getTime() - b.getTime();
    default: return compareStrings(String(a), String(b));
  }
}

const equal = (a, b) => compare(a, b) === 0;

// ---------------------------------------------------------------------------
// Filters

const isIndex = part => /^\d+$/.test(part);

/**
 * Every value a dotted path leads to. A path runs through arrays, so there can
 * be several; undefined stands for "this branch has no such field".
 */
function valuesAt(value, parts, from = 0) {
  if (from === parts.length) return [value];
  const part = parts[from];
  if (Array.isArray(value)) {
    const found = [];
    if (isIndex(part) && Number(part) < value.length) {
      found.push(...valuesAt(value[Number(part)], parts, from + 1));
    }
    for (const item of value) {
      if (isPlainObject(item)) found.push(...valuesAt(item, parts, from));
    }
    return found;
  }
  if (isPlainObject(value) && Object.hasOwn(value, part)) {
    return valuesAt(value[part], parts, from + 1);
  }
  return [undefined];
}

/** A condition on an array holds when the array itself or any item meets it. */
function withItems(values) {
  return values.flatMap(value => (Array.isArray(value) ? [value, ...value] : [value]));
}

function isOperatorObject(condition) {
  if (!isPlainObject(condition)) return false;
  const keys = Object.keys(condition);
  return keys.length > 0 && keys[0].startsWith('$');
}

function matchesValue(values, expected) {
  if (expected instanceof RegExp) {
    const regex = expected.global || expected.sticky ? new RegExp(expected.source, expected.flags.replace(/[gy]/g, '')) : expected;
    return withItems(values).some(value => typeof value === 'string' && regex.test(value));
  }
  return withItems(values).some(value => equal(value, expected));
}

function matchesRange(values, expected, test) {
  const rank = typeRank(expected);
  return withItems(values).some(value => value !== undefined && typeRank(value) === rank && test(compare(value, expected)));
}

function matchesOperators(values, operators) {
  return Object.entries(operators).every(([operator, expected]) => {
    switch (operator) {
      case '$eq': return matchesValue(values, expected);
      case '$ne': return !matchesValue(values, expected);
      case '$in': return expected.some(item => matchesValue(values, item));
      case '$nin': return !expected.some(item => matchesValue(values, item));
      case '$gt': return matchesRange(values, expected, order => order > 0);
      case '$gte': return matchesRange(values, expected, order => order >= 0);
      case '$lt': return matchesRange(values, expected, order => order < 0);
      case '$lte': return matchesRange(values, expected, order => order <= 0);
      case '$exists': return values.some(value => value !== undefined) === Boolean(expected);
      case '$size': return values.some(value => Array.isArray(value) && value.length === expected);
      case '$regex': {
        const flags = operators.$options ?? (expected instanceof RegExp ? expected.flags : '');
        return matchesValue(values, new RegExp(expected instanceof RegExp ? expected.source : expected, flags));
      }
      case '$options': return true;
      case '$not': return !matchesCondition(values, expected);
      default: throw unsupported(`The filter operator ${operator}`);
    }
  });
}

function matchesCondition(values, condition) {
  return isOperatorObject(condition) ? matchesOperators(values, condition) : matchesValue(values, condition);
}

/** Only {$expr: {$eq: ['$fieldA', '$fieldB']}}, which compares two fields of one document. */
function matchesExpression(doc, expression) {
  const operands = isPlainObject(expression) && Object.keys(expression).length === 1 ? expression.$eq : null;
  if (!Array.isArray(operands) || operands.length !== 2 || !operands.every(item => typeof item === 'string' && /^\$\w/.test(item))) {
    throw unsupported('This $expr');
  }
  const [a, b] = operands.map(item => valuesAt(doc, item.slice(1).split('.'))[0]);
  // Unlike in a filter, a missing field and a null one are different here.
  return (a === undefined) === (b === undefined) && equal(a, b);
}

export function matches(doc, filter) {
  return Object.entries(filter).every(([key, condition]) => {
    switch (key) {
      case '$and': return condition.every(item => matches(doc, item));
      case '$or': return condition.some(item => matches(doc, item));
      case '$nor': return !condition.some(item => matches(doc, item));
      case '$expr': return matchesExpression(doc, condition);
      case '$comment': return true;
      default:
    }
    if (key.startsWith('$')) throw unsupported(`The filter ${key}`);
    return matchesCondition(valuesAt(doc, key.split('.')), condition);
  });
}

// ---------------------------------------------------------------------------
// Sorting and projections

function sortValue(doc, parts, direction) {
  const values = valuesAt(doc, parts).flatMap(value =>
    (Array.isArray(value) ? (value.length ? value : [EMPTY_LIST]) : [value]));
  if (values.length === 0) return undefined;
  // An array sorts by its smallest item ascending and its largest descending.
  return values.reduce((best, value) => (compare(value, best) * direction < 0 ? value : best));
}

/** @returns {Array<[string, 1 | -1]>} */
export function sortKeys(sort) {
  if (!sort) return [];
  const entries = sort instanceof Map ? [...sort.entries()] : Array.isArray(sort) ? sort : Object.entries(sort);
  return entries.map(([field, order]) => {
    if (order === 1 || order === 'asc' || order === 'ascending') return [field, 1];
    if (order === -1 || order === 'desc' || order === 'descending') return [field, -1];
    throw unsupported(`Sorting by ${field}: ${JSON.stringify(order)}`);
  });
}

export function sortDocuments(docs, sort) {
  const keys = sortKeys(sort).map(([field, direction]) => [field.split('.'), direction]);
  if (keys.length === 0) return docs;
  return docs
    .map(doc => ({ doc, by: keys.map(([parts, direction]) => sortValue(doc, parts, direction)) }))
    .sort((a, b) => {
      for (let i = 0; i < keys.length; i += 1) {
        const order = compare(a.by[i], b.by[i]) * keys[i][1];
        if (order !== 0) return order;
      }
      return 0;
    })
    .map(entry => entry.doc);
}

function pathTree(paths) {
  const tree = {};
  for (const path of paths) {
    const parts = path.split('.');
    let node = tree;
    parts.forEach((part, i) => {
      if (node[part] === true) return;
      if (i === parts.length - 1) node[part] = true;
      else node = node[part] ??= {};
    });
  }
  return tree;
}

function pick(value, tree) {
  if (Array.isArray(value)) {
    return value.filter(item => isPlainObject(item) || Array.isArray(item)).map(item => pick(item, tree));
  }
  const out = {};
  for (const key of Object.keys(value)) {
    const branch = Object.hasOwn(tree, key) ? tree[key] : undefined;
    if (branch === true) out[key] = value[key];
    else if (branch && (isPlainObject(value[key]) || Array.isArray(value[key]))) out[key] = pick(value[key], branch);
  }
  return out;
}

function omit(value, tree) {
  if (Array.isArray(value)) return value.map(item => omit(item, tree));
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value)) {
    const branch = Object.hasOwn(tree, key) ? tree[key] : undefined;
    if (branch !== true) out[key] = branch ? omit(value[key], branch) : value[key];
  }
  return out;
}

export function project(doc, projection) {
  if (!projection || Object.keys(projection).length === 0) return doc;
  const included = [];
  const excluded = [];
  const slices = [];
  for (const [path, rule] of Object.entries(projection)) {
    if (path === '_id') continue;
    if (rule === 1 || rule === true) included.push(path);
    else if (rule === 0 || rule === false) excluded.push(path);
    else if (isPlainObject(rule) && Object.keys(rule).length === 1 && Number.isInteger(rule.$slice) && !path.includes('.')) {
      slices.push([path, rule.$slice]);
    } else throw unsupported(`The projection ${path}: ${JSON.stringify(rule)}`);
  }
  if (included.length && excluded.length) throw unsupported('Mixing included and excluded fields');

  const withId = projection._id !== 0 && projection._id !== false;
  let out;
  if (included.length || (withId && projection._id !== undefined && !excluded.length && !slices.length)) {
    out = pick(doc, pathTree([...included, ...slices.map(([path]) => path), ...(withId ? ['_id'] : [])]));
  } else {
    out = omit(doc, pathTree(withId ? excluded : [...excluded, '_id']));
  }
  for (const [path, count] of slices) {
    if (Array.isArray(out[path])) out[path] = count < 0 ? out[path].slice(count) : out[path].slice(0, count);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Updates

/**
 * The item that `list.$.field` means: the first one that met the filter's
 * condition on that list.
 */
function positionalIndex(doc, listPath, filter) {
  const list = listPath.split('.').reduce((value, part) => value?.[part], doc);
  if (!Array.isArray(list)) return -1;
  const search = node => {
    for (const [key, condition] of Object.entries(node)) {
      if (key === '$and') {
        for (const item of condition) {
          const index = search(item);
          if (index >= 0) return index;
        }
      } else if (key.startsWith(`${listPath}.`)) {
        const parts = key.slice(listPath.length + 1).split('.');
        const index = list.findIndex(item => matchesCondition(valuesAt(item, parts), condition));
        if (index >= 0) return index;
      }
    }
    return -1;
  };
  return search(filter);
}

function resolvePath(doc, path, filter) {
  if (path.includes('$[')) throw unsupported(`The update path ${path}`);
  const parts = path.split('.');
  const at = parts.indexOf('$');
  if (at === -1) return parts;
  const index = positionalIndex(doc, parts.slice(0, at).join('.'), filter);
  if (index < 0) throw new Error('The positional operator did not find the match needed from the query.');
  parts[at] = String(index);
  if (parts.includes('$')) throw unsupported(`The update path ${path}`);
  return parts;
}

/** The object or array that holds the last part of the path, or null when absent. */
function parentOf(doc, parts, create) {
  let node = doc;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    const next = node[part];
    if (next === undefined || (next === null && Array.isArray(node))) {
      if (!create) return null;
      node[part] = {};
    } else if (!isPlainObject(next) && !Array.isArray(next)) {
      if (!create) return null;
      throw new Error(`Cannot create field '${parts[i + 1]}' in element {${part}: ${JSON.stringify(next)}}`);
    }
    node = node[part];
  }
  return node;
}

function setPath(doc, parts, value) {
  const parent = parentOf(doc, parts, true);
  const last = parts[parts.length - 1];
  if (Array.isArray(parent)) {
    if (!isIndex(last)) throw new Error(`Cannot create field '${last}' in an array`);
    while (parent.length < Number(last)) parent.push(null);
  }
  parent[last] = value;
}

function getPath(doc, parts) {
  const parent = parentOf(doc, parts, false);
  return parent ? parent[parts[parts.length - 1]] : undefined;
}

function listForUpdate(doc, parts, operator) {
  const current = getPath(doc, parts);
  if (current === undefined) return [];
  if (!Array.isArray(current)) throw new Error(`The field '${parts.join('.')}' must be an array for ${operator}`);
  return current;
}

function insertItems(list, value) {
  if (!isPlainObject(value) || !Object.hasOwn(value, '$each')) return [...list, value];
  const { $each, $position, $slice, ...rest } = value;
  if (Object.keys(rest).length) throw unsupported(`The $push option ${Object.keys(rest)[0]}`);
  const at = $position === undefined ? list.length : $position < 0 ? Math.max(0, list.length + $position) : $position;
  const next = [...list.slice(0, at), ...$each, ...list.slice(at)];
  if ($slice === undefined) return next;
  return $slice < 0 ? next.slice($slice) : next.slice(0, $slice);
}

const UPDATE_OPERATORS = {
  $set: (doc, parts, value) => setPath(doc, parts, value),
  $unset: (doc, parts) => {
    const parent = parentOf(doc, parts, false);
    const last = parts[parts.length - 1];
    if (!parent) return;
    if (Array.isArray(parent)) {
      if (Number(last) < parent.length) parent[last] = null;
    } else delete parent[last];
  },
  $inc: (doc, parts, value) => {
    const current = getPath(doc, parts);
    if (current !== undefined && typeof current !== 'number') {
      throw new Error(`Cannot apply $inc to a non-number at '${parts.join('.')}'`);
    }
    setPath(doc, parts, (current ?? 0) + value);
  },
  $push: (doc, parts, value) => setPath(doc, parts, insertItems(listForUpdate(doc, parts, '$push'), value)),
  $addToSet: (doc, parts, value) => {
    const list = [...listForUpdate(doc, parts, '$addToSet')];
    const items = isPlainObject(value) && Object.hasOwn(value, '$each') ? value.$each : [value];
    for (const item of items) if (!list.some(existing => equal(existing, item))) list.push(item);
    setPath(doc, parts, list);
  },
  $pull: (doc, parts, condition) => {
    if (getPath(doc, parts) === undefined) return;
    const keep = isPlainObject(condition) && !isOperatorObject(condition)
      ? item => !(isPlainObject(item) && matches(item, condition))
      : item => !matchesCondition([item], condition);
    setPath(doc, parts, listForUpdate(doc, parts, '$pull').filter(keep));
  },
  $pullAll: (doc, parts, values) => {
    if (getPath(doc, parts) === undefined) return;
    setPath(doc, parts, listForUpdate(doc, parts, '$pullAll').filter(item => !values.some(value => equal(value, item))));
  },
};

/** Changes `doc` in place. The caller passes a private copy. */
export function applyUpdate(doc, update, filter, { inserting = false } = {}) {
  const before = doc._id;
  for (const [operator, changes] of Object.entries(update)) {
    if (operator === '$setOnInsert') {
      if (inserting) for (const [path, value] of Object.entries(changes)) setPath(doc, resolvePath(doc, path, filter), value);
      continue;
    }
    const apply = UPDATE_OPERATORS[operator];
    if (!apply) throw unsupported(`The update operator ${operator}`);
    for (const [path, value] of Object.entries(changes)) apply(doc, resolvePath(doc, path, filter), value);
  }
  if (!inserting && !equal(before, doc._id)) throw new Error("Cannot change the immutable field '_id'");
  return doc;
}

/** The document an upsert starts from: the exact values its filter asked for. */
export function documentFromFilter(filter) {
  const doc = {};
  const collect = node => {
    for (const [key, condition] of Object.entries(node)) {
      if (key === '$and') condition.forEach(collect);
      else if (key.startsWith('$') || condition instanceof RegExp) continue;
      else if (!isOperatorObject(condition)) setPath(doc, key.split('.'), condition);
      else if (Object.hasOwn(condition, '$eq')) setPath(doc, key.split('.'), condition.$eq);
    }
  };
  collect(filter);
  return doc;
}
