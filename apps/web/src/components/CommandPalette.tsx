import { Command } from 'cmdk'
import { useEffect, useState } from 'react'
import { useStore } from '../lib/store'
import { useBootstrap } from '../lib/bootstrap'
import { apiGet, apiPost } from '../lib/api'
import { navigate } from '../lib/router'
import { useKeymap } from '../lib/keymap'
import type { WorkItem } from '../lib/types'

/**
 * `cmd+k` (spec §5.10): fuzzy search over issues + quick actions. cmdk does
 * its own fuzzy scoring against each `Command.Item`'s `value` — no extra
 * fuzzy-matching code needed here. Sections: Create, Navigation, Teams,
 * Agents, Issues (live-fetched), Demo (labeled `demo:`, per spec).
 */
export function CommandPalette() {
  const { paletteOpen, setPaletteOpen, openCreateDialog, toggleSidebar, setShortcutsOpen, pushToast } = useStore()
  const { data: boot } = useBootstrap()
  const [items, setItems] = useState<WorkItem[]>([])

  useEffect(() => {
    if (paletteOpen) {
      apiGet<{ items: WorkItem[] }>('/api/items')
        .then((r) => setItems((r.items ?? []).slice(0, 300)))
        .catch(() => {})
    }
  }, [paletteOpen])

  // Belt-and-suspenders: while the palette is open, swallow every other
  // scope's bindings at the document level too (in addition to cmdk's own
  // internal arrow/enter handling), so background list/board keyboard nav
  // can never fire underneath the overlay.
  useKeymap('palette', {}, { blockLower: paletteOpen })

  function run(fn: () => void | Promise<void>) {
    setPaletteOpen(false)
    void fn()
  }

  return (
    <Command.Dialog
      open={paletteOpen}
      onOpenChange={setPaletteOpen}
      label="Command palette"
      className="palette-content"
      shouldFilter
      loop
    >
      <Command.Input
        autoFocus
        placeholder="Search issues, jump to a team, run a command…"
        className="input"
        style={{ margin: 12, width: 'calc(100% - 24px)' }}
      />
      <Command.List style={{ maxHeight: 420, overflowY: 'auto', padding: '0 8px 10px' }}>
        <Command.Empty style={{ padding: '16px', fontSize: 13, color: 'var(--text-faint)' }}>No results.</Command.Empty>

        <Command.Group heading="Create" style={{ padding: '4px 0' }}>
          <Command.Item className="menu-item" value="new issue create" onSelect={() => run(() => openCreateDialog({}))}>
            New issue
          </Command.Item>
        </Command.Group>

        <Command.Group heading="Navigation" style={{ padding: '4px 0' }}>
          <Command.Item className="menu-item" value="go to inbox" onSelect={() => run(() => navigate('/inbox'))}>
            Go to Inbox
          </Command.Item>
          <Command.Item className="menu-item" value="go to my issues" onSelect={() => run(() => navigate('/my-issues'))}>
            Go to My Issues
          </Command.Item>
          <Command.Item className="menu-item" value="go to board" onSelect={() => run(() => navigate('/board'))}>
            Go to Board
          </Command.Item>
          <Command.Item className="menu-item" value="go to projects" onSelect={() => run(() => navigate('/projects'))}>
            Go to Projects
          </Command.Item>
          <Command.Item className="menu-item" value="go to agents" onSelect={() => run(() => navigate('/agents'))}>
            Go to Agents
          </Command.Item>
          <Command.Item className="menu-item" value="go to reports" onSelect={() => run(() => navigate('/reports'))}>
            Go to Reports
          </Command.Item>
          <Command.Item className="menu-item" value="go to triage" onSelect={() => run(() => navigate('/triage'))}>
            Go to Triage
          </Command.Item>
          <Command.Item className="menu-item" value="toggle sidebar" onSelect={() => run(() => toggleSidebar())}>
            Toggle sidebar
          </Command.Item>
          <Command.Item className="menu-item" value="keyboard shortcuts help" onSelect={() => run(() => setShortcutsOpen(true))}>
            Show keyboard shortcuts
          </Command.Item>
        </Command.Group>

        <Command.Group heading="Teams" style={{ padding: '4px 0' }}>
          {boot.teams.map((t) => (
            <Command.Item
              key={`${t.id}-issues`}
              className="menu-item"
              value={`team ${t.key} ${t.name} issues`}
              onSelect={() => run(() => navigate(`/issues?team=${t.key}`))}
            >
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: t.color, display: 'inline-block' }} /> {t.name} issues
            </Command.Item>
          ))}
          {boot.teams.map((t) => (
            <Command.Item
              key={`${t.id}-board`}
              className="menu-item"
              value={`team ${t.key} ${t.name} board`}
              onSelect={() => run(() => navigate(`/board?team=${t.key}`))}
            >
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: t.color, display: 'inline-block' }} /> {t.name} board
            </Command.Item>
          ))}
        </Command.Group>

        <Command.Group heading="Agents" style={{ padding: '4px 0' }}>
          {boot.agents.map((a) => (
            <Command.Item
              key={a.id}
              className="menu-item"
              value={`agent ${a.display_name}`}
              onSelect={() => run(() => navigate(`/agents/${a.name}`))}
            >
              🤖 {a.display_name}
            </Command.Item>
          ))}
        </Command.Group>

        <Command.Group heading="Issues" style={{ padding: '4px 0' }}>
          {items.map((it) => (
            <Command.Item
              key={it.id}
              className="menu-item"
              value={`${it.identifier} ${it.title}`}
              onSelect={() => run(() => navigate(`/issue/${it.identifier}`))}
            >
              <span className="identifier">{it.identifier}</span>
              {it.title}
            </Command.Item>
          ))}
        </Command.Group>

        <Command.Group heading="Demo" style={{ padding: '4px 0' }}>
          <Command.Item className="menu-item" value="demo: open control panel" onSelect={() => run(() => navigate('/demo'))}>
            demo: open control panel
          </Command.Item>
          {boot.teams.map((t) => (
            <Command.Item
              key={`standup-${t.id}`}
              className="menu-item"
              value={`demo: generate ${t.key} standup`}
              onSelect={() =>
                run(async () => {
                  pushToast(`Generating ${t.key} standup…`)
                  try {
                    await apiPost('/api/standups/generate', { teamKey: t.key })
                    navigate('/reports')
                  } catch (err) {
                    pushToast(`Standup generation failed: ${err instanceof Error ? err.message : String(err)}`)
                  }
                })
              }
            >
              demo: generate {t.key} standup
            </Command.Item>
          ))}
        </Command.Group>
      </Command.List>
    </Command.Dialog>
  )
}
