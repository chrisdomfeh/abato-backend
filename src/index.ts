import { createApp } from './app.js';
import { config } from './config.js';
import { pool } from './db.js';
import { log } from './errors.js';
import { startJobs } from './jobs.js';
import { migrate } from './migrate.js';

await migrate();
const server = createApp().listen(config.port, () => log.info('started', { port: config.port, jobs: config.runJobs, paystack: config.paystackKey.startsWith('sk_live') ? 'live' : 'test' }));
const stopJobs = config.runJobs ? startJobs() : () => {};
if (!config.databaseCa && !/localhost|127\.0\.0\.1/.test(config.databaseUrl)) log.alert('database_not_checked', { help: 'Set DATABASE_CA_FILE to verify the database server.' });

// Lets running requests finish when the host restarts the server.
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => {
  stopJobs();
  server.close(() => pool.end().then(() => process.exit(0)));
  setTimeout(() => process.exit(1), 15000).unref();
});
