import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { createDb } from './client'

const url = process.env.DATABASE_URL ?? 'postgres://relay:relay@localhost:5433/relay'

async function main() {
  const db = createDb(url)
  await migrate(db, { migrationsFolder: new URL('../migrations', import.meta.url).pathname })
  console.log('migrated', url)
  process.exit(0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
