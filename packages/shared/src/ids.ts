import { v7 as uuidv7 } from 'uuid'

/** Pre-generates a uuid v7 for row ids/identifiers carried in event payloads.
 * ALL emitters use this so reducers never call gen_random_uuid(). */
export function newId(): string {
  return uuidv7()
}
