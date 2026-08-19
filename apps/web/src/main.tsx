import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { AppShell } from './routes/AppShell'
import { installDesktopBridge } from './lib/desktop'

document.documentElement.setAttribute('data-theme', 'dark')

// Native menu bar / Dock badge wiring for apps/desktop. No-op in a browser.
installDesktopBridge()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppShell />
  </StrictMode>,
)
