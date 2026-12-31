import mongoose from 'mongoose';
import logger from '../utils/logger';
import { databasePath } from './sqlite/schema.mjs';
import { storeInSqlite } from './sqlite/store.mjs';

storeInSqlite(mongoose.connection);

/**
 * Opens the SQLite database once per process; every later call returns the same
 * connection. Returns null when it cannot be opened, so callers degrade instead
 * of crashing, and the next call tries again.
 */
async function connectDB() {
  try {
    return await mongoose.connect(`sqlite:${databasePath()}`);
  } catch (error) {
    logger.error('Could not open the SQLite database:', error);
    return null;
  }
}

export default connectDB;
