/**
 * Puts SQLite behind the Mongoose models.
 *
 * The models keep doing what they are good at (defaults, casting, validation,
 * change tracking), and the calls that used to leave for a MongoDB server land
 * in SqliteCollection instead. Nothing here opens a network connection.
 */
import fs from 'node:fs';
import mongoose from 'mongoose';
import { ObjectId, decode, encode, idKey, isObjectId, isPlainObject, toPlain } from './codec.mjs';
import { applyUpdate, documentFromFilter, matches, project, sortDocuments, sortKeys } from './query.mjs';
import { TABLES, databasePath, openDatabase } from './schema.mjs';

const { MongoServerError } = mongoose.mongo;

function duplicateKeyError(table, error) {
  const failure = /index '([^']+)'|constraint failed: (.+)$/.exec(error.message);
  const message = `E11000 duplicate key error collection: ${table} index: ${failure?.[1] ?? failure?.[2] ?? 'unknown'}`;
  return new MongoServerError({ message, errmsg: message, code: 11000 });
}

// SQLITE_CONSTRAINT_UNIQUE and SQLITE_CONSTRAINT_PRIMARYKEY
const isDuplicate = error => error?.errcode === 2067 || error?.errcode === 1555;

/**
 * Narrows a filter down in SQL as far as the indexed columns allow. The result
 * may let too many rows through, never too few: matches() has the last word.
 * An empty string means "no help here".
 */
function narrow(spec, filter, params) {
  const clauses = [];

  const comparable = (column, value) => {
    if (column.type === 'oid') return isObjectId(value);
    if (column.type === 'text') return typeof value === 'string';
    if (column.type === 'bool') return typeof value === 'boolean';
    return column.type === 'number' && typeof value === 'number';
  };
  const bind = value => (isObjectId(value) ? value.toHexString() : typeof value === 'boolean' ? Number(value) : value);

  for (const [key, condition] of Object.entries(filter)) {
    if (key === '$and') {
      for (const item of condition) {
        const sql = narrow(spec, item, params);
        if (sql) clauses.push(sql);
      }
      continue;
    }
    if (key === '$or') {
      const branchParams = [];
      const branches = condition.map(item => narrow(spec, item, branchParams));
      if (branches.length && branches.every(Boolean)) {
        clauses.push(`(${branches.join(' OR ')})`);
        params.push(...branchParams);
      }
      continue;
    }

    const column = key === '_id'
      ? { name: 'id', type: 'id' }
      : Object.hasOwn(spec.columns, key) ? spec.columns[key] : null;
    if (!column) continue;
    const usable = value => (column.type === 'id' ? value !== null && !(value instanceof RegExp) && !isPlainObject(value) : comparable(column, value));
    const toParam = column.type === 'id' ? idKey : bind;

    const isOperator = isPlainObject(condition) && Object.keys(condition).some(name => name.startsWith('$'));
    const exact = isOperator ? condition.$eq : condition;
    if (exact !== undefined && usable(exact)) {
      clauses.push(`"${column.name}" = ?`);
      params.push(toParam(exact));
    } else if (isOperator && Array.isArray(condition.$in) && condition.$in.every(usable)) {
      // One parameter however long the list is.
      clauses.push(`"${column.name}" IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify(condition.$in.map(toParam)));
    }
  }
  return clauses.length > 1 ? `(${clauses.join(' AND ')})` : clauses[0] ?? '';
}

class SqliteCursor {
  constructor(load) {
    this.load = load;
    this.docs = null;
  }

  async toArray() {
    const docs = this.docs ?? this.load();
    this.docs = [];
    return docs;
  }

  async next() {
    this.docs ??= this.load();
    return this.docs.shift() ?? null;
  }

  async close() {
    this.docs = [];
  }

  async *[Symbol.asyncIterator]() {
    for (let doc = await this.next(); doc !== null; doc = await this.next()) yield doc;
  }
}

/** The methods of the MongoDB driver's Collection that Mongoose calls for this app. */
class SqliteCollection {
  constructor(store, table) {
    if (!Object.hasOwn(TABLES, table)) throw new Error(`No SQLite table for "${table}". Add it to src/lib/sqlite/schema.mjs.`);
    this.store = store;
    this.collectionName = table;
    this.spec = TABLES[table];
  }

  /** Matching rows, lazily where the order allows it, so findOne reads as little as it can. */
  select(filter, { sort, skip = 0, limit = 0 } = {}) {
    const params = [];
    const where = narrow(this.spec, filter, params);
    const keys = sortKeys(sort);
    // Only dates: their text form sorts exactly like the dates themselves.
    const sortedBySqlite = keys.length === 1 && this.spec.columns[keys[0][0]]?.type === 'date';
    const order = sortedBySqlite
      ? `"${this.spec.columns[keys[0][0]].name}" ${keys[0][1] === 1 ? 'ASC' : 'DESC'}, seq`
      : 'seq';
    const rows = this.store
      .prepare(`SELECT seq, doc FROM ${this.collectionName}${where ? ` WHERE ${where}` : ''} ORDER BY ${order}`)
      .iterate(...params);

    const wanted = limit ? skip + Math.abs(limit) : Infinity;
    let found = [];
    for (const row of rows) {
      const doc = decode(row.doc);
      if (!matches(doc, filter)) continue;
      found.push({ seq: row.seq, doc });
      if (found.length >= wanted && (sortedBySqlite || keys.length === 0)) break;
    }
    if (keys.length && !sortedBySqlite) {
      const bySeq = new Map(found.map(row => [row.doc, row]));
      found = sortDocuments(found.map(row => row.doc), sort).map(doc => bySeq.get(doc));
    }
    return found.slice(skip, wanted);
  }

  insert(doc) {
    const stored = doc._id === undefined || doc._id === null ? { ...doc, _id: new ObjectId() } : doc;
    try {
      this.store
        .prepare(`INSERT INTO ${this.collectionName} (id, doc) VALUES (?, ?)`)
        .run(idKey(stored._id), encode(stored));
    } catch (error) {
      throw isDuplicate(error) ? duplicateKeyError(this.collectionName, error) : error;
    }
    return stored;
  }

  /** Applies the update to one row and reports whether anything changed. */
  change(row, filter, update) {
    const before = encode(row.doc);
    const doc = applyUpdate(decode(before), update, filter);
    const after = encode(doc);
    if (after !== before) {
      try {
        this.store.prepare(`UPDATE ${this.collectionName} SET doc = ? WHERE seq = ?`).run(after, row.seq);
      } catch (error) {
        throw isDuplicate(error) ? duplicateKeyError(this.collectionName, error) : error;
      }
    }
    return { doc, changed: after !== before };
  }

  upsert(filter, update) {
    const doc = applyUpdate(documentFromFilter(filter), update, filter, { inserting: true });
    const { _id = new ObjectId(), ...rest } = doc;
    return this.insert({ _id, ...rest });
  }

  find(filter = {}, options = {}) {
    const query = toPlain(filter);
    return new SqliteCursor(() => this.select(query, options).map(row => project(row.doc, options.projection)));
  }

  async findOne(filter = {}, options = {}) {
    const [row] = this.select(toPlain(filter), { ...options, limit: 1 });
    return row ? project(row.doc, options.projection) : null;
  }

  async countDocuments(filter = {}, options = {}) {
    const query = toPlain(filter);
    if (Object.keys(query).length === 0 && !options.skip && !options.limit) return this.estimatedDocumentCount();
    return this.select(query, options).length;
  }

  async estimatedDocumentCount() {
    return Number(this.store.prepare(`SELECT count(*) AS total FROM ${this.collectionName}`).get().total);
  }

  async insertOne(doc) {
    const { _id } = this.insert(toPlain(doc));
    return { acknowledged: true, insertedId: _id };
  }

  async insertMany(docs) {
    const inserted = this.store.transaction(() => docs.map(doc => this.insert(toPlain(doc))._id));
    return { acknowledged: true, insertedCount: inserted.length, insertedIds: { ...inserted } };
  }

  updateMatching(filter, update, options, limit) {
    const query = toPlain(filter);
    const changes = toPlain(update);
    return this.store.transaction(() => {
      const rows = this.select(query, { ...options, limit });
      if (rows.length === 0 && options.upsert) {
        const { _id } = this.upsert(query, changes);
        return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: _id };
      }
      const modifiedCount = rows.filter(row => this.change(row, query, changes).changed).length;
      return { acknowledged: true, matchedCount: rows.length, modifiedCount, upsertedCount: 0, upsertedId: null };
    });
  }

  async updateOne(filter, update, options = {}) {
    return this.updateMatching(filter, update, options, 1);
  }

  async updateMany(filter, update, options = {}) {
    return this.updateMatching(filter, update, options, 0);
  }

  async findOneAndUpdate(filter, update, options = {}) {
    const query = toPlain(filter);
    const changes = toPlain(update);
    const after = options.returnDocument === 'after' || options.returnOriginal === false;
    const { value, lastErrorObject } = this.store.transaction(() => {
      const [row] = this.select(query, { sort: options.sort, limit: 1 });
      if (row) {
        const { doc } = this.change(row, query, changes);
        return { value: after ? doc : row.doc, lastErrorObject: { n: 1, updatedExisting: true } };
      }
      if (!options.upsert) return { value: null, lastErrorObject: { n: 0, updatedExisting: false } };
      const doc = this.upsert(query, changes);
      return { value: after ? doc : null, lastErrorObject: { n: 1, updatedExisting: false, upserted: doc._id } };
    });
    const result = value ? project(value, options.projection) : null;
    return options.includeResultMetadata ? { value: result, lastErrorObject, ok: 1 } : result;
  }

  async findOneAndDelete(filter, options = {}) {
    const row = this.store.transaction(() => this.remove(toPlain(filter), { sort: options.sort, limit: 1 })[0]);
    const result = row ? project(row.doc, options.projection) : null;
    return options.includeResultMetadata ? { value: result, lastErrorObject: { n: row ? 1 : 0 }, ok: 1 } : result;
  }

  remove(filter, options) {
    const rows = this.select(filter, options);
    const statement = this.store.prepare(`DELETE FROM ${this.collectionName} WHERE seq = ?`);
    for (const row of rows) statement.run(row.seq);
    return rows;
  }

  async deleteOne(filter = {}, options = {}) {
    const rows = this.store.transaction(() => this.remove(toPlain(filter), { ...options, limit: 1 }));
    return { acknowledged: true, deletedCount: rows.length };
  }

  async deleteMany(filter = {}) {
    const rows = this.store.transaction(() => this.remove(toPlain(filter), {}));
    return { acknowledged: true, deletedCount: rows.length };
  }
}

// Everything else the driver offers fails with a clear message.
for (const name of Object.getOwnPropertyNames(mongoose.mongo.Collection.prototype)) {
  if (name in SqliteCollection.prototype) continue;
  Object.defineProperty(SqliteCollection.prototype, name, {
    configurable: true,
    writable: true,
    value() {
      throw new Error(`${name}() is not supported by the SQLite store (src/lib/sqlite/store.mjs)`);
    },
  });
}

/** One open file. Stands in for both the driver's MongoClient and its Db. */
export class SqliteStore {
  constructor(file) {
    this.file = file;
    this.db = openDatabase(file);
    this.statements = new Map();
    this.collections = new Map();
  }

  prepare(sql) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  /** Runs `work` as one atomic step. It must not await: every query shares this connection. */
  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  collection(name) {
    let collection = this.collections.get(name);
    if (!collection) {
      collection = new SqliteCollection(this, name);
      this.collections.set(name, collection);
    }
    return collection;
  }

  close() {
    if (this.db.isOpen) this.db.close();
  }
}

/** Points Mongoose's default connection at the SQLite file. Safe to call from every bundle. */
export function storeInSqlite(connection) {
  if (connection.usesSqlite) return;
  connection.usesSqlite = true;
  // Tables and indexes come from the migrations, not from the models.
  connection.config.autoIndex = false;
  connection.config.autoCreate = false;
  connection.createClient = async function createClient(uri) {
    this.config.bufferCommands = false;
    const file = databasePath();
    if (process.env.MONGODB_URI && !fs.existsSync(file)) {
      throw new Error(
        `MONGODB_URI is set but there is no SQLite database at ${file} yet. ` +
        'Run the import first, or remove MONGODB_URI to start with an empty library.',
      );
    }
    this.readyState = mongoose.ConnectionStates.connecting;

    const store = new SqliteStore(file);
    // Closing merges the write-ahead log, which leaves a single file to back up.
    process.once('exit', () => store.close());
    // How Mongoose recognises a connect() for the file it already has open.
    this._connectionString = uri;
    this.client = store;
    this.db = store;
    this.name = 'aiogames';
    this.onOpen();
    return this;
  };
}
