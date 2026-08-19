import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Integration tests share one relay_test Postgres DB and each truncates
    // tables in beforeEach — parallel file execution causes cross-file races
    // (one file's truncate wipes rows another file is mid-assertion on).
    fileParallelism: false,
  },
})
