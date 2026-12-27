import 'dotenv/config';
import { buildApp } from './app.js';
import { config, type Config } from './config.js';
import { connect } from './db.js';
import { pathToFileURL } from 'node:url';

export async function serve(settings: Config, host = '0.0.0.0', cleanup?: () => Promise<unknown>) {
  const store = await connect(settings.MONGODB_URI, settings.DB_NAME);
  try {
    const app = await buildApp(store, settings);
    const url = await app.listen({ host, port: settings.PORT });
    console.log('Tomato Live listening on ' + url);
    let stopping = false;
    async function shutdown() {
      if (stopping) return;
      stopping = true;
      await app.close();
      await store.close();
      await cleanup?.();
    }
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    await store.close();
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  serve(config(process.env)).catch((error) => {
    console.error('Startup failed. Check MongoDB connectivity and configuration.', error.name);
    process.exitCode = 1;
  });
}
