/** Thin fetch wrapper against the real REST API (proxied by Vite to :4000 in
 * dev — see vite.config.ts). No client-side data layer beyond fetch+state:
 * this is a hackathon demo UI, not a production app. */

const DEMO_KEY_STORAGE = 'relay:demoKey'

export function getDemoKey(): string {
  return localStorage.getItem(DEMO_KEY_STORAGE) || 'dev-demo-key'
}

export function setDemoKey(key: string): void {
  localStorage.setItem(DEMO_KEY_STORAGE, key)
}

async function handle<T>(res: Response): Promise<T> {
  const text = await res.text()
  const body = text ? JSON.parse(text) : {}
  if (!res.ok) throw new Error(body.error ?? `${res.status} ${res.statusText}`)
  return body as T
}

export function apiGet<T = any>(path: string): Promise<T> {
  return fetch(path).then((r) => handle<T>(r))
}

export function apiPost<T = any>(path: string, body?: unknown): Promise<T> {
  return fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }).then((r) => handle<T>(r))
}

export function apiPatch<T = any>(path: string, body?: unknown): Promise<T> {
  return fetch(path, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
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
