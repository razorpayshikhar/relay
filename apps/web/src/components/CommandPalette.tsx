import { Command } from 'cmdk'
import { useEffect, useState } from 'react'
import { useStore } from '../lib/store'
import { useBootstrap } from '../lib/bootstrap'
import { apiGet, apiPost } from '../lib/api'
import { navigate } from '../lib/router'
import { useKeymap } from '../lib/keymap'
import { useTheme } from '../lib/theme'
import { ASK_SUGGESTIONS } from '../routes/Ask'
import type { WorkItem } from '../lib/types'

interface AttentionItem {
  id: string
  kind: string
  ref: any
  title: string
  score: string
}

const DECIDE_VERB: Record<string, string> = {
  handoff: 'Widen the scope on',
  draft_confirm: 'Confirm the draft ticket',
  review_unit: 'Clear the review unit on',
  dependency_request: 'Name an owner for',
  agent_blocker: 'Unblock',
  incident_triage: 'Triage',
}

/**
 * ⌘K. The query line is set in the display serif, so
 * the palette reads as a sentence being composed rather than a search box.
 *
 * Groups follow the mockup: **Decide** (the live attention queue, highest
 * score first, because the whole product is about what wants a human),
 * **Go**, **Do**. cmdk does its own fuzzy scoring against each item's
 * `value` — no extra matching code here.
 */
export function CommandPalette() {
  const { paletteOpen, setPaletteOpen, openCreateDialog, toggleSidebar, setShortcutsOpen, pushToast } = useStore()
  const { data: boot } = useBootstrap()
  const { theme, toggle } = useTheme()
  const [items, setItems] = useState<WorkItem[]>([])
  const [attention, setAttention] = useState<AttentionItem[]>([])

  useEffect(() => {
    if (!paletteOpen) return
    apiGet<{ items: WorkItem[] }>('/api/items')
      .then((r) => setItems((r.items ?? []).slice(0, 300)))
      .catch(() => {})
    apiGet<{ items: AttentionItem[] }>('/api/inbox')
      .then((r) => setAttention(r.items ?? []))
      .catch(() => {})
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

  const heading = (text: string) => (
    <span
      style={{
        fontSize: 9.5,
        letterSpacing: '0.14em',
        textTransform: 'uppercase',
        color: 'var(--ink-faint)',
        display: 'block',
        padding: '16px 26px 8px',
      }}
    >
      {text}
    </span>
  )

  return (
    <Command.Dialog
      open={paletteOpen}
      onOpenChange={setPaletteOpen}
      label="Search issues and commands"
      className="palette-content"
      shouldFilter
      loop
    >
      <div style={{ padding: '22px 26px 18px', borderBottom: '1px solid var(--rule)' }}>
        <Command.Input autoFocus placeholder="Search issues, or type a command…" className="palette-input" />
      </div>
      <Command.List style={{ maxHeight: 440, overflowY: 'auto', padding: '8px 0 14px' }}>
        <Command.Empty style={{ padding: '20px 26px', fontSize: 13, color: 'var(--ink-faint)' }}>
          Nothing matches that.
        </Command.Empty>

        {attention.length > 0 && (
          <Command.Group heading={heading('Decide')}>
            {[...attention]
              .sort((a, b) => Number(b.score) - Number(a.score))
              .map((a) => (
                <Command.Item
                  key={a.id}
                  className="menu-item"
                  value={`decide ${a.title} ${a.kind}`}
                  onSelect={() => run(() => navigate('/inbox'))}
                >
                  <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {DECIDE_VERB[a.kind] ? `${DECIDE_VERB[a.kind]} ` : ''}
                    {a.title}
                  </span>
                  <span className="hint">{Number(a.score).toFixed(1)}</span>
                </Command.Item>
              ))}
          </Command.Group>
        )}

        <Command.Group heading={heading('Go')}>
          <Command.Item
            className="menu-item"
            value="ask relay question answer natural language what is blocking who should review"
            onSelect={() => run(() => navigate('/ask'))}
          >
            Ask Relay
            <span className="hint">a question over the graph</span>
          </Command.Item>
          <Command.Item className="menu-item" value="wants you inbox attention decisions" onSelect={() => run(() => navigate('/inbox'))}>
            Inbox
            <span className="hint">{attention.length || ''}</span>
          </Command.Item>
          <Command.Item className="menu-item" value="all issues" onSelect={() => run(() => navigate('/issues'))}>
            All Issues
            <span className="hint">{items.length || ''}</span>
          </Command.Item>
          <Command.Item className="menu-item" value="the board kanban" onSelect={() => run(() => navigate('/board'))}>
            The board
          </Command.Item>
          <Command.Item className="menu-item" value="delegates agents" onSelect={() => run(() => navigate('/agents'))}>
            Agents
            <span className="hint">{boot.agents.length || ''}</span>
          </Command.Item>
          <Command.Item className="menu-item" value="reports digests the standing record" onSelect={() => run(() => navigate('/reports'))}>
            Reports
          </Command.Item>
          <Command.Item className="menu-item" value="projects" onSelect={() => run(() => navigate('/projects'))}>
            Projects
          </Command.Item>
          <Command.Item className="menu-item" value="my issues mine assigned to me" onSelect={() => run(() => navigate('/my-issues'))}>
            My Issues
          </Command.Item>
          <Command.Item className="menu-item" value="triage" onSelect={() => run(() => navigate('/triage'))}>
            Triage
          </Command.Item>
          {boot.teams.map((t) => (
            <Command.Item
              key={`${t.id}-issues`}
              className="menu-item"
              value={`team ${t.key} ${t.name} ledger`}
              onSelect={() => run(() => navigate(`/issues?team=${t.key}`))}
            >
              {t.name} · the ledger
              <span className="hint">{t.key}</span>
            </Command.Item>
          ))}
          {boot.teams.map((t) => (
            <Command.Item
              key={`${t.id}-board`}
              className="menu-item"
              value={`team ${t.key} ${t.name} board`}
              onSelect={() => run(() => navigate(`/board?team=${t.key}`))}
            >
              {t.name} · the board
              <span className="hint">{t.key}</span>
            </Command.Item>
          ))}
          {boot.agents.map((a) => (
            <Command.Item
              key={a.id}
              className="menu-item"
              value={`delegate ${a.display_name}`}
              onSelect={() => run(() => navigate(`/agents/${a.name}`))}
            >
              {a.display_name}
              <span className="hint">delegate</span>
            </Command.Item>
          ))}
        </Command.Group>

        <Command.Group heading={heading('Ask')}>
          {ASK_SUGGESTIONS.map((q) => (
            <Command.Item
              key={q}
              className="menu-item"
              value={`ask ${q}`}
              onSelect={() => run(() => navigate(`/ask?q=${encodeURIComponent(q)}`))}
            >
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{q}</span>
              <span className="hint">ask</span>
            </Command.Item>
          ))}
        </Command.Group>

        <Command.Group heading={heading('Do')}>
          <Command.Item className="menu-item" value="new issue create" onSelect={() => run(() => openCreateDialog({}))}>
            New issue
            <span className="hint">c</span>
          </Command.Item>
          {boot.teams.map((t) => (
            <Command.Item
              key={`standup-${t.id}`}
              className="menu-item"
              value={`generate the ${t.key} standup digest report`}
              onSelect={() =>
                run(async () => {
                  pushToast(`Generating the ${t.key} digest…`)
                  try {
                    await apiPost('/api/standups/generate', { teamKey: t.key })
                    navigate('/reports')
                  } catch (err) {
                    pushToast(`Digest generation failed: ${err instanceof Error ? err.message : String(err)}`)
                  }
                })
              }
            >
              Generate the {t.key} digest
            </Command.Item>
          ))}
          <Command.Item className="menu-item" value="toggle theme light dark" onSelect={() => run(() => toggle())}>
            Switch to the {theme === 'dark' ? 'light' : 'dark'} theme
          </Command.Item>
          <Command.Item className="menu-item" value="toggle sidebar hide aside" onSelect={() => run(() => toggleSidebar())}>
            Toggle the aside
            <span className="hint">⌘B</span>
          </Command.Item>
          <Command.Item className="menu-item" value="keyboard shortcuts help keys" onSelect={() => run(() => setShortcutsOpen(true))}>
            Show the keys
            <span className="hint">?</span>
          </Command.Item>
          <Command.Item className="menu-item" value="demo control panel" onSelect={() => run(() => navigate('/demo'))}>
            Open the demo panel
          </Command.Item>
        </Command.Group>

        <Command.Group heading={heading('Open an issue')}>
          {items.map((it) => (
            <Command.Item
              key={it.id}
              className="menu-item"
              value={`${it.identifier} ${it.title}`}
              onSelect={() => run(() => navigate(`/issue/${it.identifier}`))}
            >
              <span className="identifier" style={{ width: 58, flexShrink: 0 }}>
                {it.identifier}
              </span>
              <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.title}</span>
            </Command.Item>
          ))}
        </Command.Group>
      </Command.List>
    </Command.Dialog>
  )
}
