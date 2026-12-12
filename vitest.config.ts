import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: ['apps/api', 'apps/worker', 'packages/*', 'eval'],
    // Wipes and migrates the test database once per run. It sits here, not
    // in a project config, so projects that share the database (db, api)
    // don't reset it under each other.
    globalSetup: ['./packages/db/test/global-setup.ts'],
  },
});
