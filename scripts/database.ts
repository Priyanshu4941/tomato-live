import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { config } from '../src/config.js';

export async function temporaryDatabase() {
  const database = await MongoMemoryReplSet.create({
    binary: { version: '8.0.17', downloadDir: resolve('.cache/mongo') },
    replSet: { count: 1, storageEngine: 'wiredTiger' }
  });
  const settings = config({
    MONGODB_URI: database.getUri(),
    JWT_SECRET: randomBytes(32).toString('hex'),
    WEBHOOK_SECRET: process.env.LOCAL_WEBHOOK_SECRET || 'local-simulator-only',
    ENABLE_EVAL: 'true',
    ADMIN_EMAIL: 'ops@example.test',
    ADMIN_PASSWORD: 'local-admin-only',
    PORT: process.env.PORT
  });
  return { settings, stop: () => database.stop() };
}
