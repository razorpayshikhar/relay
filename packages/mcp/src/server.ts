import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { Db } from '@relay/db'
import type { AgentIdentity } from './auth'
import { scopeAllows } from './auth'
import * as tools from './tools'

/**
 * Builds the MCP server for one already-authenticated agent connection.
 * No destructive tools exist (no delete, no merge) — scopes only gate which
 * of these are callable. Every write tool routes through appendEvent via
 * packages/mcp/src/tools.ts; nothing here touches derived tables directly.
 */
export function createRelayMcpServer(db: Db, agent: AgentIdentity): McpServer {
  const server = new McpServer({ name: 'relay', version: '0.0.1' })

  function guard(tool: string) {
    if (!scopeAllows(agent, tool)) throw new Error(`agent ${agent.name} is not scoped for tool ${tool}`)
  }

  server.tool(
    'list_my_work',
    "List the work items a human has delegated to this agent (Relay's assignee is always the accountable human; `delegate` holds the agent). Call this first in a session.",
    { includeCompleted: z.boolean().optional() },
    async (input) => {
      guard('list_my_work')
      const results = await tools.listMyWork(db, agent, input)
      return { content: [{ type: 'text', text: JSON.stringify(results) }] }
    },
  )

  server.tool(
    'search_work_items',
    'Search work items by title/team/state/assignee',
    { query: z.string().optional(), team: z.string().optional(), state: z.string().optional(), assignee: z.string().optional(), limit: z.number().optional() },
    async (input) => {
      guard('search_work_items')
      const results = await tools.searchWorkItems(db, input)
      return { content: [{ type: 'text', text: JSON.stringify(results) }] }
    },
  )

  server.tool(
    'get_work_item',
    'Get the full context capsule for a work item by identifier or id',
    { id: z.string() },
    async ({ id }) => {
      guard('get_work_item')
      const capsule = await tools.getWorkItem(db, id)
      return { content: [{ type: 'text', text: JSON.stringify(capsule) }] }
    },
  )

  server.tool(
    'create_ticket',
    'Create a new ticket in a team',
    { team: z.string(), title: z.string(), description: z.string().optional(), priority: z.number().optional() },
    async (input) => {
      guard('create_ticket')
      const result = await tools.createTicket(db, agent, input)
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    },
  )

  server.tool(
    'update_progress',
    'Narrate progress on a work item (creates/uses an agent session)',
    { item: z.string(), note: z.string(), pct: z.number().optional() },
    async (input) => {
      guard('update_progress')
      const result = await tools.updateProgress(db, agent, input)
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    },
  )

  server.tool(
    'raise_dependency',
    'Raise a cross-team dependency from the current work item',
    { fromItem: z.string(), team: z.string(), reason: z.string() },
    async (input) => {
      guard('raise_dependency')
      const result = await tools.raiseDependency(db, agent, input)
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    },
  )

  server.tool(
    'flag_blocker',
    'Flag a work item as blocked, notifying the assignee',
    { item: z.string(), reason: z.string() },
    async (input) => {
      guard('flag_blocker')
      const result = await tools.flagBlocker(db, agent, input)
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    },
  )

  server.tool(
    'link_pr',
    'Link a GitHub PR to a work item',
    { item: z.string(), repo: z.string(), number: z.number() },
    async (input) => {
      guard('link_pr')
      const result = await tools.linkPr(db, agent, input)
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    },
  )

  server.tool(
    'handoff',
    'Hand off a work item to a human with structured resume-state',
    {
      item: z.string(),
      attempted: z.array(z.string()),
      ruledOut: z.array(z.string()),
      hypothesis: z.string(),
      resumeState: z.unknown().optional(),
    },
    async (input) => {
      guard('handoff')
      const result = await tools.handoff(db, agent, input)
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    },
  )

  return server
}
