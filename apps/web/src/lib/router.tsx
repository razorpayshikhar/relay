import { useEffect, useState, type ReactNode } from 'react'

/** Minimal hash router — no react-router dependency for a hackathon UI.
 * `#/`, `#/inbox`, `#/demo`, `#/issue/PAY-1`, `#/agents/claude-payments`. */
export function useHashPath(): string {
  const [path, setPath] = useState(() => normalize(window.location.hash))
  useEffect(() => {
    const onChange = () => setPath(normalize(window.location.hash))
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])
  return path
}

function normalize(hash: string): string {
  const p = hash.replace(/^#/, '')
  return p === '' ? '/' : p
}

export function navigate(path: string): void {
  window.location.hash = path
}

/** Splits a hash-router path into its route portion and a parsed query
 * string, e.g. `/issues?scope=active` -> `{ path: '/issues', query }`. */
export function splitPath(raw: string): { path: string; query: URLSearchParams } {
  const [path, qs] = raw.split('?')
  return { path, query: new URLSearchParams(qs ?? '') }
}

/** Matches `pattern` (e.g. `/agents/:id`) against `path` (e.g. `/agents/foo`),
 * returning the extracted params or `null` if it doesn't match. Exact segment
 * count match only — no wildcards, no optional segments (not needed here). */
export function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const patternParts = pattern.split('/').filter(Boolean)
  const pathParts = path.split('/').filter(Boolean)
  if (patternParts.length !== pathParts.length) return null
  const params: Record<string, string> = {}
  for (let i = 0; i < patternParts.length; i++) {
    const pp = patternParts[i]
    if (pp.startsWith(':')) {
      params[pp.slice(1)] = decodeURIComponent(pathParts[i])
    } else if (pp !== pathParts[i]) {
      return null
    }
  }
  return params
}

export function Link({
  to,
  children,
  className,
  style,
  onClick,
}: {
  to: string
  children: ReactNode
  className?: string
  style?: React.CSSProperties
  onClick?: (e: React.MouseEvent) => void
}) {
  return (
    <a
      href={`#${to}`}
      className={className}
      style={{ color: 'inherit', textDecoration: 'none', ...style }}
      onClick={onClick}
    >
      {children}
    </a>
  )
}
