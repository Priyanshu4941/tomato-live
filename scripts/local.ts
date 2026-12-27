import { temporaryDatabase } from './database.js';
import { serve } from '../src/server.js';

const database = await temporaryDatabase();
try {
  await serve(database.settings, '127.0.0.1', database.stop);
} catch (error) {
  await database.stop();
  throw error;
}
