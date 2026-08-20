import * as Dialog from '@radix-ui/react-dialog'
import { useEffect, useState } from 'react'
import { apiPost } from '../lib/api'
import { useBootstrap, PRIORITY_LABELS } from '../lib/bootstrap'
import { useStore } from '../lib/store'
import { useKeymap } from '../lib/keymap'
import { navigate } from '../lib/router'
import { Micro, Rule } from './primitives'

/**
 * `c` (new thread) and `⌘⇧O` (new sub-thread) both open this. `createDialog`
 * in the global store carries optional prefill (team/project/parent) so both
 * entry points share one implementation.
 *
 * The title is a bare serif line, not a boxed input — a new thread starts as
 * a sentence, matching the palette's "Say what you want…".
 */
export function CreateIssueDialog() {
  const { createDialog, closeCreateDialog, pushToast } = useStore()
  const { data: boot } = useBootstrap()
  const open = !!createDialog

  const [teamId, setTeamId] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [priority, setPriority] = useState(0)
  const [projectId, setProjectId] = useState('')
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (createDialog) {
      setTeamId(createDialog.teamId ?? boot.teams[0]?.id ?? '')
      setProjectId(createDialog.projectId ?? '')
      setTitle('')
      setDescription('')
      setPriority(0)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createDialog])

  useKeymap('create-dialog', { escape: open ? closeCreateDialog : undefined, 'form.submit': open ? submit : undefined }, { blockLower: open })

  const defaultState =
    boot.states.find((s) => s.team_id === teamId && s.category === 'triage') ?? boot.states.find((s) => s.team_id === teamId)

  async function submit() {
    if (!title.trim() || !teamId || !defaultState || submitting) return
    setSubmitting(true)
    try {
      const res = await apiPost<{ id: string; identifier: string }>('/api/items', {
        teamId,
        title: title.trim(),
        description,
        priority,
        stateId: defaultState.id,
        projectId: projectId || undefined,
        parentId: createDialog?.parentId,
      })
      pushToast(`Opened ${res.identifier}`)
      closeCreateDialog()
      navigate(`/issue/${res.identifier}`)
    } catch (err) {
      pushToast(`Couldn't open that thread: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && closeCreateDialog()}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content" aria-describedby={undefined}>
          <Dialog.Title asChild>
            <Micro style={{ marginBottom: 16 }}>{createDialog?.parentId ? 'A new sub-thread' : 'A new thread'}</Micro>
          </Dialog.Title>

          <input
            autoFocus
            className="input-bare"
            style={{ fontFamily: 'var(--font-display)', fontSize: 30, lineHeight: 1.1, letterSpacing: '-0.015em' }}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="What is it?"
            aria-label="Title"
          />
          <Rule strong style={{ margin: '18px 0 22px' }} />

          <div className="field">
            <label>What's going on</label>
            <textarea
              className="textarea"
              rows={4}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Optional. Markdown is escaped by default."
            />
          </div>

          <div style={{ display: 'flex', gap: 16 }}>
            <div className="field" style={{ flex: 1 }}>
              <label>Team</label>
              <select className="input" value={teamId} onChange={(e) => setTeamId(e.target.value)}>
                {boot.teams.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.key} — {t.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label>Priority</label>
              <select className="input" value={priority} onChange={(e) => setPriority(Number(e.target.value))}>
                {PRIORITY_LABELS.map((l, i) => (
                  <option key={i} value={i}>
                    {l}
                  </option>
                ))}
              </select>
            </div>
            <div className="field" style={{ flex: 1 }}>
              <label>Project</label>
              <select className="input" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                <option value="">None</option>
                {boot.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginTop: 20 }}>
            <span style={{ fontSize: 11.5, color: 'var(--ink-faint)' }}>
              It lands in {defaultState?.name ?? 'the first state'} for a human to sort.
            </span>
            <div style={{ display: 'flex', gap: 18, alignItems: 'center' }}>
              <button className="btn-quiet" onClick={closeCreateDialog}>
                Cancel esc
              </button>
              <button className="btn btn-primary" disabled={!title.trim() || submitting} onClick={submit}>
                Open it ⌘⏎
              </button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
