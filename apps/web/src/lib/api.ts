/** Thin fetch wrapper against the real REST API (proxied by Vite to :4000 in
 * dev — see vite.config.ts). No client-side data layer beyond fetch+state:
 * this is a hackathon demo UI, not a production app. */

import { getStorageItem, setStorageItem } from './safeStorage'

const DEMO_KEY_STORAGE = 'relay:demoKey'
const USER_STORAGE = 'relay:user'

export function getDemoKey(): string {
  return getStorageItem(DEMO_KEY_STORAGE) || 'dev-demo-key'
}

export function setDemoKey(key: string): void {
  setStorageItem(DEMO_KEY_STORAGE, key)
}

/** Every mutating request carries `x-relay-user` from the seeded user
 * switcher (lib/store.tsx) so the API's `currentUser()` (apps/server/src/
 * routes/api.ts) attributes writes and scopes /api/inbox to whoever is
 * "logged in" — without this the Inbox would always show shikhar's queue
 * regardless of who the switcher says is active. */
function userHeaders(): Record<string, string> {
  const user = getStorageItem(USER_STORAGE)
  return user ? { 'x-relay-user': user } : {}
}

async function handle<T>(res: Response): Promise<T> {
  const text = await res.text()
  const body = text ? JSON.parse(text) : {}
  if (!res.ok) throw new Error(body.error ?? `${res.status} ${res.statusText}`)
  return body as T
}

export function apiGet<T = any>(path: string): Promise<T> {
  return fetch(path, { headers: userHeaders() }).then((r) => handle<T>(r))
}

export function apiPost<T = any>(path: string, body?: unknown): Promise<T> {
  return fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...userHeaders() },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then((r) => handle<T>(r))
}

export function apiPatch<T = any>(path: string, body?: unknown): Promise<T> {
  return fetch(path, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...userHeaders() },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then((r) => handle<T>(r))
}

/** `/api/demo/*` calls carry the demo key header — separate from the normal
 * REST client since these are the only routes that require it. */
export function demoPost<T = any>(path: string, body?: unknown): Promise<T> {
  return fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-relay-demo-key': getDemoKey() },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then((r) => handle<T>(r))
}

export function demoGet<T = any>(path: string): Promise<T> {
  return fetch(path, { headers: { 'x-relay-demo-key': getDemoKey() } }).then((r) => handle<T>(r))
}
