import { useEffect, useState, type ReactNode } from 'react'

/** Minimal hash router — no react-router dependency for a hackathon UI.
 * `#/`, `#/inbox`, `#/demo`, `#/items/PAY-1`. */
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

export function Link({ to, children, className, style }: { to: string; children: ReactNode; className?: string; style?: React.CSSProperties }) {
  return (
    <a
      href={`#${to}`}
      className={className}
      style={{ color: 'inherit', textDecoration: 'none', ...style }}
    >
      {children}
    </a>
  )
}
