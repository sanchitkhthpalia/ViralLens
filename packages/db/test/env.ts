// Connection strings for the postgres-test service from docker compose.
// The global setup sets docchat_app's password from TEST_APP_DATABASE_URL, so
// the two always match.
import path from 'node:path';

export const testOwnerUrl =
  process.env.TEST_DATABASE_URL ?? 'postgres://docchat:docchat@localhost:5433/docchat_test';

export const testAppUrl =
  process.env.TEST_APP_DATABASE_URL ??
  'postgres://docchat_app:docchat_app_dev_password@localhost:5433/docchat_test';

export const testAppPassword = decodeURIComponent(new URL(testAppUrl).password);

export const migrationsDir = path.resolve(import.meta.dirname, '../migrations');
