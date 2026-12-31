/**
 * The SQLite file: where it is, how it is opened, and its tables.
 *
 * Node owns this schema. The Python backend only reads (backend/app/store.py),
 * so every change to a table goes through MIGRATIONS below.
 *
 * Each table holds one JSON document per row, in the shape the models in
 * ../models.ts define. The generated columns are read out of that document so
 * SQLite can index and look up the fields the app queries by.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * @typedef {'text' | 'oid' | 'bool' | 'number' | 'date'} ColumnType
 * @typedef {{ columns: Record<string, { name: string, type: ColumnType }>, indexes: string[] }} TableSpec
 */

/** @type {Record<string, TableSpec>} */
export const TABLES = {
  users: {
    columns: {
      email: { name: 'email', type: 'text' },
      username: { name: 'username', type: 'text' },
      rssFeedToken: { name: 'rss_feed_token', type: 'text' },
    },
    indexes: [
      'CREATE UNIQUE INDEX users_email ON users (email)',
      'CREATE UNIQUE INDEX users_username ON users (username)',
      'CREATE INDEX users_rss_feed_token ON users (rss_feed_token)',
    ],
  },
  trackedgames: {
    columns: {
      userId: { name: 'user_id', type: 'oid' },
      gameId: { name: 'game_id', type: 'text' },
      gameLink: { name: 'game_link', type: 'text' },
      steamAppId: { name: 'steam_app_id', type: 'number' },
      isActive: { name: 'is_active', type: 'bool' },
    },
    indexes: [
      'CREATE UNIQUE INDEX trackedgames_user_game ON trackedgames (user_id, game_id)',
      'CREATE INDEX trackedgames_game ON trackedgames (game_id)',
      'CREATE INDEX trackedgames_link ON trackedgames (game_link)',
      'CREATE INDEX trackedgames_steam ON trackedgames (steam_app_id)',
    ],
  },
  librarygames: {
    columns: {
      filePath: { name: 'file_path', type: 'text' },
      fileName: { name: 'file_name', type: 'text' },
      normalizedTitle: { name: 'normalized_title', type: 'text' },
      isActive: { name: 'is_active', type: 'bool' },
    },
    indexes: [
      'CREATE UNIQUE INDEX librarygames_path ON librarygames (file_path)',
      'CREATE INDEX librarygames_name ON librarygames (file_name)',
      'CREATE INDEX librarygames_title ON librarygames (normalized_title)',
    ],
  },
  librarytrackingexclusions: {
    columns: {
      userId: { name: 'user_id', type: 'oid' },
      normalizedTitle: { name: 'normalized_title', type: 'text' },
    },
    indexes: [
      'CREATE UNIQUE INDEX librarytrackingexclusions_user_title ON librarytrackingexclusions (user_id, normalized_title)',
    ],
  },
  libraryscanjobs: {
    columns: {
      status: { name: 'status', type: 'text' },
      startedAt: { name: 'started_at', type: 'date' },
    },
    indexes: [
      'CREATE INDEX libraryscanjobs_status ON libraryscanjobs (status)',
      'CREATE INDEX libraryscanjobs_started ON libraryscanjobs (started_at)',
    ],
  },
  autodownloadjobs: {
    columns: {
      userId: { name: 'user_id', type: 'oid' },
      trackedGameId: { name: 'tracked_game_id', type: 'oid' },
      gameLink: { name: 'game_link', type: 'text' },
      status: { name: 'status', type: 'text' },
      updatedAt: { name: 'updated_at', type: 'date' },
    },
    indexes: [
      // A job without a tracked game is identified by its link alone, and SQLite
      // would otherwise treat every empty tracked_game_id as different.
      "CREATE UNIQUE INDEX autodownloadjobs_game_link ON autodownloadjobs (coalesce(tracked_game_id, ''), game_link)",
      'CREATE INDEX autodownloadjobs_tracked ON autodownloadjobs (tracked_game_id)',
      'CREATE INDEX autodownloadjobs_status ON autodownloadjobs (status)',
      'CREATE INDEX autodownloadjobs_updated ON autodownloadjobs (updated_at)',
    ],
  },
  appsettings: {
    columns: { key: { name: 'key', type: 'text' } },
    indexes: ['CREATE UNIQUE INDEX appsettings_key ON appsettings (key)'],
  },
  // Not a model. /api/steamdb reads this older collection directly.
  games: { columns: {}, indexes: [] },
};

function jsonPath(field, type) {
  const base = `$.${field}`;
  if (type === 'oid') return `${base}."$oid"`;
  if (type === 'date') return `${base}."$date"`;
  return base;
}

function createTableSql(table, spec) {
  const columns = Object.entries(spec.columns).map(([field, { name, type }]) =>
    `  "${name}" GENERATED ALWAYS AS (json_extract(doc, '${jsonPath(field, type)}')) VIRTUAL`);
  return `CREATE TABLE ${table} (\n${[
    '  seq INTEGER PRIMARY KEY',
    '  id TEXT NOT NULL UNIQUE',
    '  doc TEXT NOT NULL CHECK (json_valid(doc))',
    ...columns,
  ].join(',\n')}\n)`;
}

/**
 * One entry per schema version, applied in order. Never edit an entry that has
 * been released: add a new one, spelled out in SQL.
 * @type {Array<(db: any) => void>}
 */
const MIGRATIONS = [
  db => {
    db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID');
    for (const [table, spec] of Object.entries(TABLES)) {
      db.exec(createTableSql(table, spec));
      for (const sql of spec.indexes) db.exec(sql);
    }
  },
];

/** Keep in step with SCHEMA_VERSION in backend/app/store.py. */
export const SCHEMA_VERSION = MIGRATIONS.length;

export function databasePath() {
  return process.env.SQLITE_PATH?.trim() || path.join(process.cwd(), 'data', 'db', 'aiogames.db');
}

/**
 * node:sqlite, loaded at runtime so the bundler never sees it. It is built into
 * Node from 22.13 on, which spares the image a compiled add-on.
 */
function loadSqlite() {
  const sqlite = process.getBuiltinModule?.('node:sqlite');
  if (!sqlite) throw new Error(`AIOgames needs Node 22.13 or newer for SQLite; this is ${process.version}`);
  return sqlite;
}

function migrate(db) {
  const version = () => Number(db.prepare('PRAGMA user_version').get().user_version);
  if (version() > SCHEMA_VERSION) {
    throw new Error(
      `The database is from a newer AIOgames (schema ${version()}, this version knows ${SCHEMA_VERSION}). Update the app instead of going back.`,
    );
  }
  while (version() < SCHEMA_VERSION) {
    db.exec('BEGIN IMMEDIATE');
    try {
      // Read again under the lock, in case another process just did this step.
      const next = version();
      if (next < SCHEMA_VERSION) {
        MIGRATIONS[next](db);
        db.exec(`PRAGMA user_version = ${next + 1}`);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

/** Opens the file, creating it and its folder when missing, and brings the schema up to date. */
export function openDatabase(file) {
  const { DatabaseSync } = loadSqlite();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    // First, so that everything after it waits for the other process.
    db.exec('PRAGMA busy_timeout = 5000');
    // WAL lets the Python backend read while Node writes. It needs shared
    // memory, so the file has to be on a local disk, never a network share.
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** Opens an existing file only to look at it: no migrations, no changes of any kind. */
export function openReadOnly(file) {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}
