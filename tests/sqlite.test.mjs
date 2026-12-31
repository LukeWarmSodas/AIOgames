/**
 * Tests for the SQLite store behind the Mongoose models. Run: npm run test:db
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import mongoose from 'mongoose';
import { ObjectId, decode, encode } from '../src/lib/sqlite/codec.mjs';
import { applyUpdate, matches, project, sortDocuments } from '../src/lib/sqlite/query.mjs';
import { SCHEMA_VERSION, TABLES, openDatabase } from '../src/lib/sqlite/schema.mjs';
import { SqliteStore, storeInSqlite } from '../src/lib/sqlite/store.mjs';

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'aiogames-db-'));
after(() => fs.rmSync(folder, { recursive: true, force: true }));

describe('documents', () => {
  test('keep their ids, dates and number types', () => {
    const doc = {
      _id: new ObjectId(),
      at: new Date('2026-02-03T04:05:06.789Z'),
      list: [new ObjectId(), null, 1.5, 'ñ 🎮 "quoted"', { nested: new Date(0) }],
      odd: [NaN, Infinity, -0],
      long: mongoose.mongo.BSON.Long.fromString('9007199254740993'),
      price: mongoose.mongo.BSON.Decimal128.fromString('19.90'),
    };
    const copy = decode(encode(doc));
    assert.ok(copy._id instanceof mongoose.Types.ObjectId);
    assert.ok(copy.at instanceof Date);
    assert.deepEqual(copy, doc);
  });
});

describe('queries', () => {
  const doc = {
    title: 'Neon Drift',
    originalTitle: null,
    tags: ['a', 'b'],
    updates: [{ link: 'x', at: new Date(5) }, { link: 'y', at: new Date(9) }],
  };

  for (const [name, filter, expected] of [
    ['a value inside a list', { tags: 'b' }, true],
    ['a field of any list item', { 'updates.link': 'y' }, true],
    ['$ne means no item has it', { 'updates.link': { $ne: 'y' } }, false],
    ['null matches a missing field', { nothing: null }, true],
    ['$exists sees a null field', { originalTitle: { $exists: true } }, true],
    ['a position in a list', { 'updates.2': { $exists: false } }, true],
    ['$regex with $options', { title: { $regex: 'neon', $options: 'i' } }, true],
    ['dates only compare with dates', { 'updates.at': { $gte: 5 } }, false],
    ['$or', { $or: [{ title: 'no' }, { tags: 'a' }] }, true],
    ['$expr tells null from missing', { $expr: { $eq: ['$originalTitle', '$nothing'] } }, false],
  ]) {
    test(name, () => assert.equal(matches(doc, filter), expected));
  }

  test('an unknown operator fails instead of matching', () => {
    assert.throws(() => matches(doc, { title: { $text: 'x' } }), /not supported/);
    assert.throws(() => applyUpdate({ _id: 1 }, { $rename: { a: 'b' } }, {}), /not supported/);
  });

  test('sorting puts missing dates first and uses the newest list item descending', () => {
    const docs = [{ n: 1, u: [{ at: 1 }, { at: 9 }] }, { n: 2 }, { n: 3, u: [{ at: 5 }] }];
    assert.deepEqual(sortDocuments(docs, { 'u.at': -1 }).map(item => item.n), [1, 3, 2]);
    assert.deepEqual(sortDocuments(docs, { 'u.at': 1 }).map(item => item.n), [2, 1, 3]);
  });

  test('projections reach into lists', () => {
    assert.deepEqual(project({ _id: 1, ...doc }, { 'updates.link': 1 }), { _id: 1, updates: [{ link: 'x' }, { link: 'y' }] });
    assert.deepEqual(project({ _id: 1, title: 't', tags: ['a', 'b'] }, { tags: { $slice: -1 }, title: 1 }), { _id: 1, title: 't', tags: ['b'] });
  });

  test('$push keeps the newest first and the list short', () => {
    const next = applyUpdate({ _id: 1, feed: [1, 2, 3] }, { $push: { feed: { $each: [0], $position: 0, $slice: 3 } } }, {});
    assert.deepEqual(next.feed, [0, 1, 2]);
  });

  test('the positional $ changes the item the filter found', () => {
    const next = applyUpdate({ _id: 1, updates: [{ link: 'x' }, { link: 'y' }] }, { $set: { 'updates.$.sent': true } }, { 'updates.link': 'y' });
    assert.deepEqual(next.updates, [{ link: 'x' }, { link: 'y', sent: true }]);
  });
});

describe('the models on SQLite', () => {
  const connection = mongoose.createConnection();
  const Schema = mongoose.Schema;
  let Game;
  let file;

  before(async () => {
    file = path.join(folder, 'models', 'library.db');
    process.env.SQLITE_PATH = file;
    storeInSqlite(connection);
    await connection.openUri(`sqlite:${file}`);
    const schema = new Schema({
      userId: Schema.Types.ObjectId,
      gameId: String,
      title: { type: String, required: true },
      isActive: { type: Boolean, default: true },
      updateHistory: [{ version: String, dateFound: { type: Date, default: Date.now } }],
    }, { timestamps: true });
    Game = connection.model('TrackedGame', schema);
  });
  after(() => connection.close());

  test('open the file once, however often they connect', async () => {
    const store = connection.db;
    await Promise.all([1, 2, 3].map(() => connection.openUri(`sqlite:${file}`)));
    assert.equal(connection.db, store);
  });

  test('apply defaults, change lists and save only what changed', async () => {
    const userId = new ObjectId();
    const game = await Game.create({ userId, gameId: 'a', title: 'A' });
    game.updateHistory.push({ version: '1' }, { version: '2' });
    await game.save();
    game.updateHistory.pull(game.updateHistory[0]._id);
    await game.save();
    const found = await Game.findOne({ userId: String(userId), gameId: 'a' });
    assert.equal(found.isActive, true);
    assert.deepEqual(found.updateHistory.map(item => item.version), ['2']);
    assert.ok(found.createdAt instanceof Date);
  });

  test('refuse a second row for the same game', async () => {
    const row = { userId: new ObjectId(), gameId: 'twice', title: 'T' };
    await Game.create(row);
    await assert.rejects(Game.create(row), { name: 'MongoServerError', code: 11000 });
  });

  test('a failed update leaves the row alone', async () => {
    const userId = new ObjectId();
    await Game.create([{ userId, gameId: '1', title: 'One' }, { userId, gameId: '2', title: 'Two' }]);
    await assert.rejects(Game.updateOne({ userId, gameId: '1' }, { title: 'Changed', gameId: '2' }));
    assert.equal((await Game.findOne({ userId, gameId: '1' })).title, 'One');
  });

  test('upsert once, then update', async () => {
    const userId = new ObjectId();
    for (const title of ['First', 'Second']) {
      await Game.findOneAndUpdate({ userId, gameId: 'u' }, { $set: { title } }, { upsert: true, new: true });
    }
    assert.deepEqual((await Game.find({ userId }).lean()).map(game => game.title), ['Second']);
  });
});

describe('the database file', () => {
  test('has the current schema and is refused when it is newer', () => {
    const file = path.join(folder, 'newer.db');
    const db = openDatabase(file);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    assert.throws(() => openDatabase(file), /newer AIOgames/);
  });

  test('uses an index for every lookup the app does often', () => {
    const store = new SqliteStore(path.join(folder, 'plans.db'));
    for (const [table, where] of [
      ['trackedgames', 'user_id = ? AND (game_id = ? OR game_link = ?)'],
      ['librarygames', 'file_path = ?'],
      ['autodownloadjobs', 'tracked_game_id = ? AND game_link = ?'],
      ['appsettings', 'key = ?'],
    ]) {
      const plan = store.db.prepare(`EXPLAIN QUERY PLAN SELECT doc FROM ${table} WHERE ${where}`).all().map(row => row.detail).join();
      assert.doesNotMatch(plan, /SCAN/, `${table}: ${plan}`);
    }
    store.close();
  });

  test('takes writes from two processes at once without losing any', async () => {
    const file = path.join(folder, 'shared.db');
    openDatabase(file).close();
    const schema = JSON.stringify(new URL('../src/lib/sqlite/schema.mjs', import.meta.url).href);
    const writer = name => `
      import { openDatabase } from ${schema};
      const db = openDatabase(${JSON.stringify(file)});
      for (let i = 0; i < 300; i += 1) db.prepare('INSERT INTO games (id, doc) VALUES (?, ?)').run('${name}' + i, '{}');
      db.close();`;
    const codes = await Promise.all(['a', 'b'].map(name => new Promise(resolve => {
      spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', writer(name)], { stdio: 'inherit' }).on('exit', resolve);
    })));
    assert.deepEqual(codes, [0, 0]);
    const db = openDatabase(file);
    assert.equal(db.prepare('SELECT count(*) AS total FROM games').get().total, 600);
    db.close();
  });
});

describe('the import from MongoDB', () => {
  const script = new URL('../scripts/import-mongo.mjs', import.meta.url).pathname;
  const run = (file, uri, ...args) => {
    const result = spawnSync(process.execPath, ['--no-warnings', script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, SQLITE_PATH: file, MONGODB_URI: uri },
    });
    return { code: result.status, output: result.stdout + result.stderr };
  };

  test('never overwrites a library, and never prints the address or login', () => {
    const file = path.join(folder, 'existing.db');
    const db = openDatabase(file);
    db.prepare('INSERT INTO trackedgames (id, doc) VALUES (?, ?)').run('1', '{}');
    db.close();
    const result = run(file, 'mongodb://someone:hunter2@db.example/');
    assert.equal(result.code, 1);
    assert.match(result.output, /Nothing was changed/);
    assert.doesNotMatch(result.output, /hunter2|someone|db\.example/);
  });

  test('leaves nothing behind when it fails', () => {
    const file = path.join(folder, 'failed', 'library.db');
    const result = run(file, 'not an address hunter2');
    assert.equal(result.code, 1);
    assert.doesNotMatch(result.output, /hunter2/);
    assert.equal(fs.existsSync(file), false);
  });
});

test('every unique index in models.ts has one in the schema', () => {
  const models = fs.readFileSync(new URL('../src/lib/models.ts', import.meta.url), 'utf8');
  const wanted = (models.match(/unique: true/g) ?? []).length;
  const present = Object.values(TABLES).flatMap(table => table.indexes).filter(sql => sql.startsWith('CREATE UNIQUE')).length;
  assert.equal(present, wanted);
});
