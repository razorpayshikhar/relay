import { useEffect, useMemo, useState } from 'react'
import { apiGet, apiPost } from '../lib/api'
import { useBootstrap } from '../lib/bootstrap'
import { navigate } from '../lib/router'
import { useStore } from '../lib/store'
import { Markdown } from '../components/Markdown'
import { EmptyState, LimitNote, Micro, PageHead, Rule, StatNumeral } from '../components/primitives'

/**
 * Spec → plan. Paste a tech spec, or a GitHub link Relay fetches itself, and
 * get a proposed Epic → Story → Task tree with real dependency edges — which a
 * human reviews, prunes and then creates.
 *
 * The whole surface for `apps/server/src/spec-plan/routes.ts`. Three steps, in
 * one screen so the source stays visible while you judge the decomposition:
 *
 *   source  → POST /api/spec/import   (GitHub only: what does this URL point at?)
 *           → POST /api/specs/propose (ingest + one LLM call → a proposal)
 *   review  → the tree, its edges, its parallel layers, what got dropped
 *   create  → POST /api/spec-plans/:id/accept   the only path that writes
 *
 * Nothing is created until "Create these" — a decomposition of a long document
 * can easily be forty tickets, and one click should not mint forty tickets.
 */

type Kind = 'paste' | 'github'

interface Candidate {
  path: string
  status?: string
  additions?: number
  deletions?: number
  likelySpec?: boolean
}

/** Mirrors `resolveGithubSource` — the target is nested, and `describe` is the
 * server's own one-line rendering of it ("owner/repo · base...head"). */
interface ImportResolved {
  target: { kind: string; repo: string; head?: string; base?: string; ref?: string; url?: string }
  describe: string
  candidates: Candidate[]
  otherFiles?: number
  autoPick: string[]
}

interface ProposedNode {
  key: string
  type: 'epic' | 'story' | 'task'
  parentKey: string | null
  title: string
  summary: string
  acceptanceCriteria: string[]
  specExcerpt: string
  sectionTitle: string
  files: string[]
  teamKey?: string
  estimate?: number
  blocks: string[]
  blockedBy: string[]
}

/** The tree itself, nested under `proposal` in the response. */
interface ProposalBody {
  plan: unknown
  nodes: ProposedNode[]
  edges: { fromKey: string; toKey: string }[]
  dropped: string[]
  notes: string[]
  cycle: string[] | null
  layers: string[][]
  counts: { epics: number; stories: number; tasks: number; edges: number }
  excerpts: { quoted: number; repaired: number; missing: number }
}

interface ProposeResponse {
  planId: string
  specId?: string
  reusedSpec?: boolean
  proposal: ProposalBody
  spec: { title?: string; sourceUrl?: string | null; chars?: number; ref?: string }
  team: { id: string; key: string; name: string }
  teams: { id: string; key: string; name: string }[]
  llmMode: string
  ms: number
}

const TYPE_ORDER: Record<ProposedNode['type'], number> = { epic: 0, story: 1, task: 2 }

export function SpecImport() {
  const { data: boot, reload: reloadBoot } = useBootstrap()
  const { pushToast } = useStore()

  const [kind, setKind] = useState<Kind>('github')
  const [ref, setRef] = useState('')
  const [text, setText] = useState('')
  const [title, setTitle] = useState('')

  const [resolving, setResolving] = useState(false)
  const [resolved, setResolved] = useState<ImportResolved | null>(null)
  const [picked, setPicked] = useState<string[]>([])

  const [proposing, setProposing] = useState(false)
  const [res, setRes] = useState<ProposeResponse | null>(null)
  const [dropped, setDropped] = useState<Set<string>>(new Set())
  const [teamKey, setTeamKey] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)

  interface RecentRow {
    id: string
    status: string
    counts?: { epics: number; stories: number; tasks: number; edges: number }
    spec_title?: string
    spec_kind?: string
    epic_identifier?: string | null
    created_at?: string
  }
  const [recent, setRecent] = useState<RecentRow[]>([])
  const [opening, setOpening] = useState<string | null>(null)

  const [newTeamName, setNewTeamName] = useState('')
  const [newTeamKey, setNewTeamKey] = useState('')
  const [makingTeam, setMakingTeam] = useState(false)

  useEffect(() => {
    if (!teamKey && boot.teams[0]) setTeamKey(boot.teams[0].key)
  }, [boot.teams, teamKey])

  const loadRecent = () => {
    apiGet<{ plans: RecentRow[] }>('/api/spec-plans')
      .then((r) => setRecent(r.plans ?? []))
      .catch(() => {})
  }
  useEffect(loadRecent, [])

  /**
   * Reopen a stored proposal instead of paying for the decomposition again.
   * Reading a 21k-character spec takes the model a couple of minutes, so a
   * proposal you already have is worth being able to pull back up — and it means
   * a demo never hangs on a live call.
   */
  async function openStored(id: string) {
    setOpening(id)
    setError(null)
    try {
      const out = await apiGet<{ plan: Record<string, any> }>(`/api/spec-plans/${id}`)
      const row = out.plan
      setRes({
        planId: row.id,
        proposal: row.plan as ProposalBody,
        spec: { title: row.spec_title, sourceUrl: row.spec_source_url ?? null, chars: row.spec_chars, ref: row.spec_ref },
        team: { id: '', key: teamKey, name: teamKey },
        teams: boot.teams.map((t) => ({ id: t.id, key: t.key, name: t.name })),
        llmMode: 'stored',
        ms: 0,
      })
      setDropped(new Set())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setOpening(null)
    }
  }

  // Suggest a key while the team name is typed, so the form shows what it'd get.
  useEffect(() => {
    if (!newTeamName.trim()) return setNewTeamKey('')
    let live = true
    apiGet<{ key: string; taken: boolean }>(`/api/teams/suggest-key?name=${encodeURIComponent(newTeamName)}`)
      .then((r) => live && setNewTeamKey(r.taken ? `${r.key} (taken)` : r.key))
      .catch(() => {})
    return () => {
      live = false
    }
  }, [newTeamName])

  async function resolveSource() {
    setError(null)
    setResolving(true)
    setResolved(null)
    try {
      const out = await apiPost<ImportResolved>('/api/spec/import', { ref: ref.trim() })
      setResolved(out)
      setPicked(out.autoPick.length ? out.autoPick : out.candidates.slice(0, 1).map((c) => c.path))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setResolving(false)
    }
  }

  async function propose() {
    setError(null)
    setProposing(true)
    setRes(null)
    setDropped(new Set())
    try {
      const body =
        kind === 'github'
          ? { kind: 'github', ref: ref.trim(), paths: picked, teamKey, title: title.trim() || undefined }
          : { kind: 'paste', text, teamKey, title: title.trim() || undefined }
      const out = await apiPost<ProposeResponse>('/api/specs/propose', body)
      setRes(out)
      if (out.team?.key) setTeamKey(out.team.key)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setProposing(false)
    }
  }

  async function createTeam() {
    if (!newTeamName.trim()) return
    setMakingTeam(true)
    try {
      const out = await apiPost<{ team: { key: string; name: string } }>('/api/teams', { name: newTeamName.trim() })
      pushToast(`Created team ${out.team.name} (${out.team.key})`)
      setNewTeamName('')
      setTeamKey(out.team.key)
      reloadBoot?.()
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err))
    } finally {
      setMakingTeam(false)
    }
  }

  /** Dropping a parent drops everything beneath it — creating an orphan story
   * whose epic was pruned would file it against nothing. */
  function toggleDrop(key: string) {
    if (!proposal) return
    const kids = new Map<string, string[]>()
    for (const n of proposal.nodes) {
      if (!n.parentKey) continue
      kids.set(n.parentKey, [...(kids.get(n.parentKey) ?? []), n.key])
    }
    const subtree = (k: string): string[] => [k, ...(kids.get(k) ?? []).flatMap(subtree)]
    setDropped((prev) => {
      const next = new Set(prev)
      const affected = subtree(key)
      const removing = !next.has(key)
      for (const k of affected) {
        if (removing) next.add(k)
        else next.delete(k)
      }
      return next
    })
  }

  const proposal = res?.proposal ?? null

  const kept = useMemo(
    () => (proposal ? proposal.nodes.filter((n) => !dropped.has(n.key)) : []),
    [proposal, dropped],
  )
  const keptCounts = useMemo(() => {
    const c = { epics: 0, stories: 0, tasks: 0 }
    for (const n of kept) {
      if (n.type === 'epic') c.epics++
      else if (n.type === 'story') c.stories++
      else c.tasks++
    }
    return c
  }, [kept])

  async function accept() {
    if (!res || !proposal) return
    const planId = res.planId
    if (!planId) return setError('the server did not return a plan id')
    setCreating(true)
    setError(null)
    try {
      // Post the pruned tree back only when something was actually removed; the
      // server re-validates whatever it receives from scratch either way.
      const body: Record<string, unknown> = { teamKey }
      if (dropped.size > 0) body.plan = prunePlan(proposal, dropped)
      const out = await apiPost<{ epic?: { identifier?: string }; created?: number }>(
        `/api/spec-plans/${planId}/accept`,
        body,
      )
      pushToast(`Created ${out.created ?? kept.length} items from the spec.`)
      loadRecent()
      const ident = out.epic?.identifier
      if (ident) navigate(`/issue/${ident}`)
      else navigate('/issues')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCreating(false)
    }
  }

  const canPropose =
    kind === 'github' ? Boolean(resolved && picked.length > 0) && !proposing : text.trim().length > 40 && !proposing

  return (
    <div className="screen" style={{ maxWidth: 1100 }}>
      <PageHead
        eyebrow="Spec → epics, stories, tasks"
        title="Import a spec"
        aside={
          proposal ? (
            <>
              <StatNumeral value={keptCounts.stories} label="stories" />
              <StatNumeral value={keptCounts.tasks} label="tasks" />
              <StatNumeral value={proposal.counts.edges} label="edges" />
            </>
          ) : undefined
        }
      />

      {/* ------------------------------------------------------------ source */}
      <div style={{ display: 'flex', gap: 22, marginBottom: 20 }}>
        {(['github', 'paste'] as Kind[]).map((k) => (
          <button
            key={k}
            className="btn-quiet"
            onClick={() => {
              setKind(k)
              setRes(null)
              setResolved(null)
              setError(null)
            }}
            style={{ color: kind === k ? 'var(--ink)' : undefined }}
          >
            {k === 'github' ? 'From GitHub' : 'Paste it'}
          </button>
        ))}
      </div>

      {kind === 'github' ? (
        <div style={{ marginBottom: 26 }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'stretch' }}>
            <input
              className="input"
              placeholder="https://github.com/owner/repo/compare/branch — or a PR, a file URL, or owner/repo@ref:path"
              value={ref}
              onChange={(e) => setRef(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && ref.trim()) resolveSource()
              }}
              style={{ flex: 1 }}
            />
            <button className="btn" disabled={!ref.trim() || resolving} onClick={resolveSource}>
              {resolving ? 'Fetching…' : 'Fetch'}
            </button>
          </div>
          <Micro style={{ marginTop: 10 }}>Relay fetches the document itself — private repos included.</Micro>

          {resolved && (
            <div style={{ marginTop: 22, border: '1px solid var(--rule)', borderRadius: 'var(--radius)', padding: '18px 20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, marginBottom: 14, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13.5, color: 'var(--ink)' }}>{resolved.describe}</span>
                {resolved.target.url ? (
                  <a href={resolved.target.url} target="_blank" rel="noreferrer" style={{ fontSize: 11 }}>
                    open on GitHub ↗
                  </a>
                ) : null}
              </div>
              <Micro style={{ marginBottom: 10 }}>Which of these is the spec?</Micro>
              {resolved.otherFiles ? (
                <Micro style={{ display: 'block', marginBottom: 10 }}>
                  {resolved.otherFiles} other changed file{resolved.otherFiles === 1 ? '' : 's'} did not look like a spec and
                  are not listed.
                </Micro>
              ) : null}
              {resolved.candidates.map((c) => (
                <label
                  key={c.path}
                  style={{
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: 12,
                    padding: '9px 0',
                    borderTop: '1px solid var(--rule)',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={picked.includes(c.path)}
                    onChange={(e) =>
                      setPicked((prev) => (e.target.checked ? [...prev, c.path] : prev.filter((p) => p !== c.path)))
                    }
                  />
                  <span style={{ flex: 1, fontSize: 12.5, color: 'var(--ink-2)' }}>{c.path}</span>
                  {c.status && <Micro>{c.status}</Micro>}
                  {c.likelySpec && (
                    <span style={{ fontSize: 9.5, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--good)' }}>
                      likely spec
                    </span>
                  )}
                  {c.additions != null && <Micro>+{c.additions}</Micro>}
                </label>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div style={{ marginBottom: 26 }}>
          <textarea
            className="textarea"
            rows={14}
            placeholder="Paste the tech spec here — design doc, RFC, migration plan…"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <input
            className="input"
            placeholder="Title (optional)"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            style={{ marginTop: 10 }}
          />
        </div>
      )}

      {/* -------------------------------------------------------------- team */}
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 26, flexWrap: 'wrap', marginBottom: 26 }}>
        <div>
          <Micro style={{ marginBottom: 8 }}>File under</Micro>
          <select className="input" value={teamKey} onChange={(e) => setTeamKey(e.target.value)} style={{ minWidth: 220 }}>
            {boot.teams.map((t) => (
              <option key={t.id} value={t.key}>
                {t.name} · {t.key}
              </option>
            ))}
          </select>
        </div>
        <div>
          <Micro style={{ marginBottom: 8 }}>Or make a new team</Micro>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="input"
              placeholder="e.g. Common Platform"
              value={newTeamName}
              onChange={(e) => setNewTeamName(e.target.value)}
              style={{ minWidth: 200 }}
            />
            <button className="btn" disabled={!newTeamName.trim() || makingTeam} onClick={createTeam}>
              {makingTeam ? 'Creating…' : newTeamKey ? `Create ${newTeamKey}` : 'Create'}
            </button>
          </div>
        </div>
        <button className="btn btn-primary" disabled={!canPropose} onClick={propose} style={{ marginLeft: 'auto' }}>
          {proposing ? 'Decomposing…' : 'Decompose it'}
        </button>
      </div>

      {proposing && (
        <div style={{ padding: '26px 0' }}>
          <Micro>Reading the document and planning the work — a long spec takes a few seconds.</Micro>
        </div>
      )}

      {error && (
        <div className="flag-panel" style={{ marginBottom: 26 }}>
          <Micro style={{ color: 'var(--flag)', marginBottom: 10 }}>Could not decompose</Micro>
          <div style={{ fontSize: 13.5, color: 'var(--ink-2)', maxWidth: '70ch' }}>{error}</div>
        </div>
      )}

      {recent.filter((r) => r.status === 'proposed').length > 0 && !res && (
        <div style={{ marginBottom: 26 }}>
          <Micro style={{ marginBottom: 10 }}>Proposals waiting for a decision</Micro>
          {recent
            .filter((r) => r.status === 'proposed')
            .map((r) => (
              <div
                key={r.id}
                style={{
                  borderTop: '1px solid var(--rule)',
                  padding: '12px 0',
                  display: 'flex',
                  alignItems: 'baseline',
                  gap: 14,
                }}
              >
                <span style={{ flex: 1, fontSize: 13, color: 'var(--ink-2)' }}>{r.spec_title ?? 'Untitled spec'}</span>
                {r.counts && (
                  <Micro>
                    {r.counts.stories} stor{r.counts.stories === 1 ? 'y' : 'ies'} · {r.counts.tasks} tasks ·{' '}
                    {r.counts.edges} edges
                  </Micro>
                )}
                <button className="btn-quiet" disabled={opening === r.id} onClick={() => openStored(r.id)}>
                  {opening === r.id ? 'Opening…' : 'Review'}
                </button>
              </div>
            ))}
        </div>
      )}

      {/* ------------------------------------------------------------ review */}
      {res && proposal && (
        <>
          <Rule strong style={{ marginBottom: 20 }} />
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 18, flexWrap: 'wrap', marginBottom: 20 }}>
            <Micro>
              {res.llmMode === 'real'
                ? 'Planned by a live model'
                : res.llmMode === 'stored'
                  ? 'Reopened from a stored proposal'
                  : 'Replayed from fixtures'}
              {res.ms ? ` · ${(res.ms / 1000).toFixed(1)}s` : ''}
              {res.spec.chars ? ` · ${res.spec.chars.toLocaleString()} chars read` : ''}
            </Micro>
            {res.spec.sourceUrl && (
              <a href={res.spec.sourceUrl} target="_blank" rel="noreferrer" style={{ fontSize: 11 }}>
                source ↗
              </a>
            )}
            <Micro>
              excerpts: {proposal.excerpts.quoted} quoted · {proposal.excerpts.repaired} repaired ·{' '}
              {proposal.excerpts.missing} missing
            </Micro>
          </div>

          {proposal.cycle && (
            <div className="flag-panel" style={{ marginBottom: 22 }}>
              <Micro style={{ color: 'var(--flag)', marginBottom: 8 }}>Dependency cycle</Micro>
              <div style={{ fontSize: 13, color: 'var(--ink-2)' }}>
                {proposal.cycle.join(' → ')} — these can still be created, but a story cannot be run until the loop is
                broken.
              </div>
            </div>
          )}

          {proposal.layers.length > 0 && (
            <div style={{ marginBottom: 22 }}>
              <Micro style={{ marginBottom: 10 }}>Parallel layers · everything in a layer runs at once</Micro>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                {proposal.layers.map((layer, i) => (
                  <span key={i} className="chip chip-bordered">
                    {i + 1} · {layer.length} task{layer.length === 1 ? '' : 's'}
                  </span>
                ))}
              </div>
            </div>
          )}

          {[...proposal.nodes]
            .sort((a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type])
            .filter((n) => n.type === 'epic')
            .map((epic) => (
              <NodeBlock
                key={epic.key}
                node={epic}
                all={proposal.nodes}
                dropped={dropped}
                onToggle={toggleDrop}
                depth={0}
              />
            ))}

          {/* Nodes whose parent the model never declared still need showing. */}
          {proposal.nodes
            .filter((n) => n.type !== 'epic' && (!n.parentKey || !proposal.nodes.some((p) => p.key === n.parentKey)))
            .map((orphan) => (
              <NodeBlock
                key={orphan.key}
                node={orphan}
                all={proposal.nodes}
                dropped={dropped}
                onToggle={toggleDrop}
                depth={0}
              />
            ))}

          {proposal.dropped.length > 0 && (
            <LimitNote>
              Edges the model asked for that could not be honoured: {proposal.dropped.join('; ')}
            </LimitNote>
          )}
          {proposal.notes.map((n, i) => (
            <LimitNote key={i}>{n}</LimitNote>
          ))}

          <Rule style={{ margin: '30px 0 20px' }} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap' }}>
            <button className="btn btn-primary" disabled={creating || kept.length === 0} onClick={accept}>
              {creating
                ? 'Creating…'
                : `Create these — ${keptCounts.epics} epic${keptCounts.epics === 1 ? '' : 's'}, ${keptCounts.stories} stor${
                    keptCounts.stories === 1 ? 'y' : 'ies'
                  }, ${keptCounts.tasks} task${keptCounts.tasks === 1 ? '' : 's'}`}
            </button>
            {dropped.size > 0 && <Micro>{dropped.size} removed</Micro>}
            <Micro>Nothing is written until you click.</Micro>
          </div>
        </>
      )}

      {!proposal && !proposing && !resolved && kind === 'github' && (
        <EmptyState
          eyebrow="Spec → plan"
          title="Paste a spec, get a plan."
          description="Relay reads the document, breaks it into an epic with stories and small tasks, works out which tasks block which, and puts the relevant slice of the spec on every ticket so an agent can pick one up cold. You review the tree before anything is created."
        />
      )}
    </div>
  )
}

/** One node and its children, indented. Renders the context a ticket will carry
 * — acceptance criteria, files, the spec excerpt — because that is the thing
 * worth judging before creating forty of them. */
function NodeBlock({
  node,
  all,
  dropped,
  onToggle,
  depth,
}: {
  node: ProposedNode
  all: ProposedNode[]
  dropped: Set<string>
  onToggle: (key: string) => void
  depth: number
}) {
  const [open, setOpen] = useState(depth < 1)
  const children = all.filter((n) => n.parentKey === node.key)
  const isDropped = dropped.has(node.key)

  return (
    <div style={{ marginLeft: depth * 24, opacity: isDropped ? 0.4 : 1 }}>
      <div
        style={{
          borderTop: '1px solid var(--rule)',
          padding: '16px 0',
          display: 'flex',
          alignItems: 'baseline',
          gap: 14,
        }}
      >
        <button
          className="btn-quiet"
          onClick={() => setOpen((o) => !o)}
          style={{ width: 14, flexShrink: 0 }}
          aria-label={open ? 'Collapse' : 'Expand'}
        >
          {open ? '▾' : '▸'}
        </button>
        <span
          style={{
            fontSize: 9.5,
            letterSpacing: '0.13em',
            textTransform: 'uppercase',
            color: node.type === 'epic' ? 'var(--accent)' : node.type === 'story' ? 'var(--ink-mute)' : 'var(--ink-faint)',
            width: 46,
            flexShrink: 0,
          }}
        >
          {node.type}
        </span>
        <span
          style={{
            flex: 1,
            fontSize: node.type === 'epic' ? 16 : 13.5,
            color: 'var(--ink)',
            textDecoration: isDropped ? 'line-through' : undefined,
          }}
        >
          {node.title}
        </span>
        {node.blockedBy.length > 0 && (
          <span className="chip chip-flag" title={`waits for ${node.blockedBy.join(', ')}`}>
            waits for {node.blockedBy.length}
          </span>
        )}
        {node.estimate != null && <Micro>{node.estimate}pt</Micro>}
        <button className="btn-quiet" onClick={() => onToggle(node.key)}>
          {isDropped ? 'Keep' : 'Remove'}
        </button>
      </div>

      {open && (
        <div style={{ padding: '0 0 18px 28px', maxWidth: '76ch' }}>
          {node.summary && (
            <Markdown text={node.summary} style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--ink-2)' }} />
          )}
          {node.acceptanceCriteria.length > 0 && (
            <>
              <Micro style={{ margin: '14px 0 8px' }}>Acceptance</Micro>
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, color: 'var(--ink-2)', lineHeight: 1.65 }}>
                {node.acceptanceCriteria.map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
            </>
          )}
          {node.files.length > 0 && (
            <>
              <Micro style={{ margin: '14px 0 8px' }}>Likely files</Micro>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {node.files.map((f) => (
                  <span key={f} className="chip chip-bordered">
                    {f}
                  </span>
                ))}
              </div>
            </>
          )}
          {node.specExcerpt && (
            <>
              <Micro style={{ margin: '14px 0 8px' }}>
                From the spec{node.sectionTitle ? ` · ${node.sectionTitle}` : ''}
              </Micro>
              <div
                style={{
                  borderLeft: '1px solid var(--rule-strong)',
                  paddingLeft: 14,
                  fontSize: 12.5,
                  lineHeight: 1.65,
                  color: 'var(--ink-mute)',
                  whiteSpace: 'pre-wrap',
                }}
              >
                {node.specExcerpt}
              </div>
            </>
          )}
        </div>
      )}

      {open &&
        children
          .sort((a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type])
          .map((c) => (
            <NodeBlock key={c.key} node={c} all={all} dropped={dropped} onToggle={onToggle} depth={depth + 1} />
          ))}
    </div>
  )
}

/** Strip removed keys out of the tree the server re-validates. Edges pointing at
 * a removed node go too, or normalisation would just drop them and report it. */
function prunePlan(proposal: ProposalBody, dropped: Set<string>): unknown {
  const keep = (n: ProposedNode) => !dropped.has(n.key)
  const nodes = proposal.nodes.filter(keep).map((n) => ({
    ...n,
    blocks: n.blocks.filter((k) => !dropped.has(k)),
    blockedBy: n.blockedBy.filter((k) => !dropped.has(k)),
  }))
  return { nodes }
}
