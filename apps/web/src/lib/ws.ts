import { useEffect } from 'react'

export interface WsMessage {
  seq: number
  type: string
  entities: { kind: string; id: string }[]
}

type Listener = (msg: WsMessage) => void

const listeners = new Set<Listener>()
let socket: WebSocket | null = null
let reconnectDelay = 500
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let manuallyClosed = false

export type WsStatus = 'connecting' | 'open' | 'closed'
let status: WsStatus = 'closed'
const statusListeners = new Set<(s: WsStatus) => void>()

function setStatus(s: WsStatus) {
  status = s
  for (const l of statusListeners) l(s)
}

function connect() {
  manuallyClosed = false
  setStatus('connecting')
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
  socket = new WebSocket(`${proto}://${window.location.host}/ws`)
  socket.onopen = () => {
    reconnectDelay = 500
    setStatus('open')
  }
  socket.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data) as WsMessage
      for (const l of listeners) l(msg)
    } catch {
      // ignore malformed frames
    }
  }
  socket.onclose = () => {
    setStatus('closed')
    if (manuallyClosed) return
    reconnectTimer = setTimeout(connect, reconnectDelay)
    reconnectDelay = Math.min(reconnectDelay * 2, 8000)
  }
  socket.onerror = () => {
    socket?.close()
  }
}

/** Idempotent — safe to call from multiple mounted components. */
export function startWs(): void {
  if (socket) return
  connect()
}

export function stopWs(): void {
  manuallyClosed = true
  if (reconnectTimer) clearTimeout(reconnectTimer)
  socket?.close()
  socket = null
}

export function getWsStatus(): WsStatus {
  return status
}

export function subscribeWsStatus(fn: (s: WsStatus) => void): () => void {
  statusListeners.add(fn)
  return () => statusListeners.delete(fn)
}

/** Raw push subscription. `useLiveRefresh` is the hook most callers want; this
 * is exported for non-React consumers (the desktop Dock-badge bridge). */
export function subscribeWs(fn: Listener): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/**
 * Subscribes to WS pushes touching any of `kinds` (spec §5.11's
 * `{seq,type,entities}`), calling `onTouch` for targeted re-fetch. Also
 * polls at a slow fallback interval (`fallbackMs`) so the view still comes
 * back to life if the WS connection is down/reconnecting — hardening item
 * for a killed/reconnected WS not leaving a view stuck stale forever.
 */
export function useLiveRefresh(kinds: string[], onTouch: () => void, fallbackMs = 15000): void {
  useEffect(() => {
    startWs()
    const unsub = subscribeWs((msg) => {
      if (msg.entities.some((e) => kinds.includes(e.kind))) onTouch()
    })
    const t = setInterval(onTouch, fallbackMs)
    return () => {
      unsub()
      clearInterval(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kinds.join(','), fallbackMs])
}
