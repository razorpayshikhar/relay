import { sql } from 'drizzle-orm'
import { appendEvent, allocateIdentifier } from '@relay/core'
import { newId } from '@relay/shared'
import { onEvent, claimOnce } from '../bus'

/**
 * F6 (thin slice — full ownership-inference-from-PR-files is cut for the demo,
 * per the coordinator's cut order; this covers the `raise_dependency` MCP path
 * used by the demo-flow's Act 2, which is the acceptance criterion in §F6).
 * On mcp.dependency.raised: allocate an identifier in the owning team, emit
 * `pipeline.dependency.created` (reducer creates the dependency work item +
 * symmetric blocks/blocked_by links + attention item for the owning lead),
 * then ping the owning team's Slack channel (claim-first).
 */
onEvent('mcp.dependency.raised', async (event, ctx) => {
  const p = event.payload as { sourceItemId: string; teamKey: string; reason: string; title?: string }

  const team = await ctx.db.execute(sql`select id, name, lead_user_id, slack_channel from teams where key = ${p.teamKey}`)
  const teamRow = team.rows[0] as { id: string; name: string; lead_user_id: string; slack_channel: string } | undefined
  if (!teamRow) return

  const triageState = await ctx.db.execute(
    sql`select id from workflow_states where team_id = ${teamRow.id} and category = 'triage' limit 1`,
  )
  const stateId = (triageState.rows[0] as any)?.id

  const source = await ctx.db.execute(sql`select identifier, title from work_items where id = ${p.sourceItemId}`)
  const sourceRow = source.rows[0] as { identifier: string; title: string } | undefined
  if (!sourceRow) return

  const { number, identifier } = await ctx.db.transaction((tx) => allocateIdentifier(tx, teamRow.id))
  const id = newId()
  const attentionItemId = newId()
  const title = p.title ?? `Dependency from ${sourceRow.identifier}: ${p.reason}`

  await appendEvent(ctx.db, {
    source: 'system',
    type: 'pipeline.dependency.created',
    actorType: 'system',
    payload: {
      id, identifier, teamId: teamRow.id, number, title,
      description: `Raised by ${sourceRow.identifier} (${sourceRow.title}): ${p.reason}`,
      stateId, sourceItemId: p.sourceItemId, attentionItemId, leadUserId: teamRow.lead_user_id,
      linkIdA: newId(), linkIdB: newId(),
    },
  })

  await claimOnce(ctx.db, 'dependency-slack-ping', event.id, async () => {
    await ctx.adapters.slack.postMessage({
      channel: teamRow.slack_channel,
      text: `New dependency ${identifier} from ${sourceRow.identifier}: ${p.reason}`,
    })
  })
})
