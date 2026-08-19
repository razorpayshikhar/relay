import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import * as schema from './schema'

const { Pool } = pg

export type Db = NodePgDatabase<typeof schema>
export type DbTx = Db

export function createDb(url: string): Db {
  const pool = new Pool({ connectionString: url })
  return drizzle(pool, { schema })
}
