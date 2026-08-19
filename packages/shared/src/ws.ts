import type { Touched } from './events'

export interface WsMessage {
  seq: number
  type: string
  entities: Touched[]
}
