#!/usr/bin/env node
/**
 * Copies an existing AIOgames library out of MongoDB into the SQLite file.
 *
 *   MONGODB_URI=... node scripts/import-mongo.mjs [--replace] [--db <name>]
 *
 * MongoDB is only ever read. The copy is built next to the real file and moved
 * into place once every document is checked, so a failed run leaves nothing
 * behind. Once a library is there, running it again changes nothing.
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import mongoose from 'mongoose';
import { decode, encode, idKey } from '../src/lib/sqlite/codec.mjs';
import { TABLES, databasePath, openDatabase, openReadOnly } from '../src/lib/sqlite/schema.mjs';

const { MongoClient, BSON } = mongoose.mongo;

const USAGE = `Copies your AIOgames library from MongoDB into SQLite. MongoDB is only read.

  --replace     Import again over an existing library. The current file is kept beside it.
  --db <name>   Read this database instead of the one named in MONGODB_URI.`;

const LABELS = {
  users: 'Profiles and settings',
  trackedgames: 'Tracked games',
  librarygames: 'Library files',
  librarytrackingexclusions: 'Games you chose not to track',
  libraryscanjobs: 'Library scans',
  autodownloadjobs: 'Download jobs',
  appsettings: 'App settings',
  games: 'Older games list',
};

/** A problem to explain to the person running this, without a stack trace. */
class ImportError extends Error {}

/** Says what went wrong without repeating the driver's text, which can hold the address or login. */
function explainMongoError(error) {
  if (error instanceof ImportError) return error;
  const name = error?.name ?? 'Error';
  if (name === 'MongoParseError' || name === 'MongoInvalidArgumentError' || name === 'TypeError') {
    return new ImportError('MONGODB_URI is not a valid MongoDB connection string.');
  }
  if (error?.code === 18 || error?.code === 8000 || name === 'MongoMissingCredentialsError') {
    return new ImportError('MongoDB refused the login in MONGODB_URI. Check the user name and password.');
  }
  if (error?.code === 13) {
    return new ImportError('The login in MONGODB_URI is not allowed to read this database.');
  }
  if (name === 'MongoServerSelectionError' || name.startsWith('MongoNetwork') || error?.syscall) {
    return new ImportError(
      `Could not reach MongoDB (${error?.code ?? name}). Check the internet connection, and that Atlas allows this address under Network Access.`,
    );
  }
  return new ImportError(`Reading from MongoDB failed (${[name, error?.code].filter(Boolean).join(' ')}).`);
}

const format = number => number.toLocaleString('en-US');

function printCounts(rows) {
  const width = Math.max(...rows.map(([label]) => label.length));
  for (const [label, count, note] of rows) {
    console.log(`  ${label.padEnd(width)}  ${format(count).padStart(8)}${note ? `  ${note}` : ''}`);
  }
}

function countRows(db) {
  return Object.keys(TABLES).map(table => [
    LABELS[table],
    Number(db.prepare(`SELECT count(*) AS total FROM ${table}`).get().total),
  ]);
}

const readMeta = (db, key) => db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;

function reportExisting(file) {
  const db = openReadOnly(file);
  try {
    const importedAt = readMeta(db, 'imported_at');
    console.log(importedAt
      ? `Already imported on ${importedAt}. Nothing was changed.`
      : `There is already a library at ${file}, and it did not come from an import. Nothing was changed.`);
    console.log('It now holds:');
    printCounts(countRows(db));
    console.log('\nTo import again from MongoDB, add --replace. Changes made since then are not in MongoDB; the current file is kept.');
    return Boolean(importedAt);
  } finally {
    db.close();
  }
}

/** Leaving WAL mode needs the file to itself, so this fails while the app has it open. */
function assertNotInUse(file) {
  const db = openDatabase(file);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    db.exec('PRAGMA journal_mode = DELETE');
  } catch {
    throw new ImportError('AIOgames is still running and using this library. Stop it first, then run the import again.');
  } finally {
    db.close();
  }
}

function removeDatabase(file) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(file + suffix, { force: true });
}

/** Text that differs whenever two documents do, down to the type of a number. */
const exactly = doc => BSON.EJSON.stringify(doc, { relaxed: false });

/** Copies one collection and returns how many documents were read, stored and set aside. */
async function copyCollection(source, db, table, setAside) {
  const insert = db.prepare(`INSERT INTO ${table} (id, doc) VALUES (?, ?)`);
  const result = { read: 0, stored: 0, duplicates: 0 };
  const cursor = source.collection(table).find({}).sort({ $natural: 1 });
  for await (const doc of cursor) {
    result.read += 1;
    const text = encode(doc);
    // What comes back must be what MongoDB sent: same fields, ids, dates and order.
    if (exactly(decode(text)) !== exactly(doc)) {
      throw new ImportError(`${LABELS[table]}: the document ${idKey(doc._id)} did not survive the copy unchanged.`);
    }
    try {
      insert.run(idKey(doc._id), text);
      result.stored += 1;
    } catch (error) {
      if (error?.errcode !== 2067) throw error;
      // MongoDB only enforces a unique index it managed to build.
      result.duplicates += 1;
      setAside.push({ collection: table, document: JSON.parse(text) });
    }
  }
  return result;
}

async function otherCollections(source) {
  try {
    const names = (await source.listCollections({}, { nameOnly: true }).toArray())
      .filter(({ name, type }) => type !== 'view' && !name.startsWith('system.') && !Object.hasOwn(TABLES, name))
      .map(({ name }) => name);
    return names.sort();
  } catch {
    return []; // Only used for a note at the end.
  }
}

async function buildCopy(source, building, setAside) {
  const db = openDatabase(building);
  try {
    const results = {};
    db.exec('BEGIN IMMEDIATE');
    for (const table of Object.keys(TABLES)) {
      results[table] = await copyCollection(source, db, table, setAside).catch(error => {
        throw error?.code === 'ERR_SQLITE_ERROR' ? error : explainMongoError(error);
      });
    }
    if (results.users.read === 0 && results.trackedgames.read === 0) {
      throw new ImportError(
        `The database "${source.databaseName}" holds no AIOgames library. If yours has another name, add --db <name>.`,
      );
    }
    const setMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    setMeta.run('imported_at', new Date().toISOString());
    setMeta.run('imported_counts', JSON.stringify(results));
    db.exec('COMMIT');

    const problems = db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check).filter(line => line !== 'ok');
    if (problems.length) throw new ImportError(`The copy failed SQLite's integrity check: ${problems[0]}`);
    for (const [table, { stored }] of Object.entries(results)) {
      const total = Number(db.prepare(`SELECT count(*) AS total FROM ${table}`).get().total);
      if (total !== stored) throw new ImportError(`${LABELS[table]}: stored ${stored} documents but found ${total}.`);
    }
    // One plain file, with nothing left in a write-ahead log.
    db.exec('PRAGMA journal_mode = DELETE');
    return results;
  } finally {
    db.close();
  }
}

async function main() {
  const { values: options } = parseArgs({
    options: {
      replace: { type: 'boolean', default: false },
      db: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  const file = databasePath();
  const exists = fs.existsSync(file);
  if (exists && !options.replace) return reportExisting(file) ? 0 : 1;
  if (!process.env.MONGODB_URI) throw new ImportError('Set MONGODB_URI to the database you want to import from.');
  if (exists) assertNotInUse(file);

  const building = `${file}.importing`;
  removeDatabase(building);
  const setAside = [];
  let client;
  try {
    let source;
    try {
      client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15_000, retryWrites: false });
      await client.connect();
      // Without a name in the address this is "test", like the app itself.
      source = client.db(options.db);
    } catch (error) {
      throw explainMongoError(error);
    }
    console.log(`Reading the database "${source.databaseName}". MongoDB is only read, never changed.`);

    const results = await buildCopy(source, building, setAside);
    const leftBehind = await otherCollections(source);

    let previous = null;
    if (exists) {
      previous = `${file}.before-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.renameSync(file, previous);
    }
    fs.renameSync(building, file);

    console.log('\nCopied and checked:');
    printCounts(Object.entries(results).map(([table, { read, stored, duplicates }]) =>
      [LABELS[table], stored, duplicates ? `(of ${format(read)}; ${format(duplicates)} duplicate${duplicates === 1 ? '' : 's'} set aside)` : '']));
    if (setAside.length) {
      const list = `${file}.duplicates.json`;
      fs.writeFileSync(list, `${JSON.stringify(setAside, null, 2)}\n`, { mode: 0o600 });
      console.log(`\nThe first copy of each duplicate was kept. The others are in ${list}.`);
    }
    if (leftBehind.length) {
      console.log(`\nLeft in MongoDB because this version does not use them: ${leftBehind.join(', ')}.`);
    }
    if (previous) console.log(`\nYour previous library is at ${previous}.`);
    console.log(`\nDone. The library is at ${file}. You can start AIOgames now.`);
    return 0;
  } finally {
    await client?.close().catch(() => {});
    removeDatabase(building);
  }
}

main().then(
  code => { process.exitCode = code; },
  error => {
    console.error(error instanceof ImportError
      ? `Import stopped: ${error.message}\nNothing was changed.`
      : `Import stopped by an unexpected ${error?.name ?? 'error'}${error?.code ? ` (${error.code})` : ''}. Nothing was changed.`);
    process.exitCode = 1;
  },
);
