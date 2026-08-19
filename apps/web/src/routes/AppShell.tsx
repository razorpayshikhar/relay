import '../styles/tokens.css'

if (typeof document !== 'undefined') {
  document.documentElement.setAttribute('data-theme', 'dark')
}

/** Phase-0 shell: sidebar + content grid per spec §5.3.
 * Nav items are placeholders — real routing lands in phase 2. */
export function AppShell() {
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: '244px 1fr',
        height: '100vh',
        background: 'var(--bg-app)',
      }}
    >
      <nav
        aria-label="Sidebar"
        style={{
          background: 'var(--bg-sidebar)',
          borderRight: '1px solid var(--border-default)',
          padding: '12px',
        }}
      >
        <div style={{ fontWeight: 590, fontSize: 13, color: 'var(--text-primary)' }}>
          Razorpay · Relay
        </div>
      </nav>
      <main style={{ padding: '24px', color: 'var(--text-secondary)' }}>
        <p>Relay is booting.</p>
      </main>
    </div>
  )
}
