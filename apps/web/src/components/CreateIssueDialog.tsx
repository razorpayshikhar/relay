import * as Dialog from '@radix-ui/react-dialog'
import { useEffect, useState } from 'react'
import { apiPost } from '../lib/api'
import { useBootstrap, PRIORITY_LABELS } from '../lib/bootstrap'
import { useStore } from '../lib/store'
import { useKeymap } from '../lib/keymap'
import { navigate } from '../lib/router'
import { Kbd } from './primitives'

/** `c` (new issue) and `cmd+shift+o` (new sub-issue) both open this — spec
 * §5.10. `createDialog` in the global store carries optional prefill
 * (team/project/parent) so both entry points share one implementation. */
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
      pushToast(`Created ${res.identifier}`)
      closeCreateDialog()
      navigate(`/issue/${res.identifier}`)
    } catch (err) {
      pushToast(`Couldn't create issue: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && closeCreateDialog()}>
      <Dialog.Portal>
        <Dialog.Overlay className="dialog-overlay" />
        <Dialog.Content className="dialog-content" aria-describedby={undefined}>
          <Dialog.Title style={{ fontSize: 15, fontWeight: 590, color: 'var(--text-primary)', marginBottom: 12 }}>
            {createDialog?.parentId ? 'New sub-issue' : 'New issue'}
          </Dialog.Title>
          <div className="field">
            <label>Team</label>
            <select className="input" value={teamId} onChange={(e) => setTeamId(e.target.value)}>
              {boot.teams.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.key} — {t.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Title</label>
            <input
              autoFocus
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Issue title"
            />
          </div>
          <div className="field">
            <label>Description</label>
            <textarea className="textarea input" rows={4} value={description} onChange={(e) => setDescription(e.target.value)} />
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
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
              <label>Project (optional)</label>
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
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
            <button className="btn" onClick={closeCreateDialog}>
              Cancel
            </button>
            <button className="btn btn-primary" disabled={!title.trim() || submitting} onClick={submit}>
              Create issue <Kbd>⌘⏎</Kbd>
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
