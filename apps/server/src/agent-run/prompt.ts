import type { Autonomy } from './guards'

/**
 * The task handed to a spawned session.
 *
 * Two things are load-bearing and deliberately spelled out:
 *
 *  1. **Narrate through MCP.** `update_progress` is how a human watching Relay
 *     sees the run happen; a silent session is a broken demo and, worse, an
 *     unsupervisable one. The prompt asks for it at every step.
 *  2. **Don't touch git.** Relay commits, branches and pushes itself, behind the
 *     branch and autonomy guards. A session that runs `git push` would route
 *     around every one of them, so it is told not to — and the tool allowlist in
 *     the real adapter is the belt to this braces.
 */

export const AGENT_RUN_SYSTEM_PROMPT = [
  'You are a coding agent working a ticket on behalf of Relay, an event-sourced work tracker.',
  'Relay handles version control for you: never run git commands, never commit, never push, never open a pull request.',
  'Report what you are doing through the Relay MCP tools as you go — a human is watching your progress live.',
  'If you cannot finish, say so through flag_blocker or handoff rather than guessing or leaving the work half-applied.',
].join(' ')

export function buildAgentRunPrompt(input: {
  item: { identifier: string; title: string; description?: string | null }
  repo: string
  branch: string
  agentName: string
  autonomy: Autonomy
}): string {
  const { item } = input
  const outcome =
    input.autonomy === 'local'
      ? `When you are done, Relay will commit your work locally on \`${input.branch}\` and stop there (its autonomy flag is not set to open pull requests).`
      : `When you are done, Relay will commit your work on \`${input.branch}\` and open a pull request titled "${item.identifier}: …" for a human to review.`

  return [
    `You are the "${input.agentName}" delegate in Relay. Relay's MCP server is attached — it is your only source of truth for this ticket.`,
    '',
    `## Your ticket: ${item.identifier} — ${item.title}`,
    item.description?.trim() ? `\n${item.description.trim()}\n` : '',
    `## What to do`,
    '',
    `1. Call \`get_work_item\` with "${item.identifier}" to read the full context capsule (properties, links, recent activity). Do this first — do not work from this prompt alone.`,
    `2. Call \`update_progress\` on ${item.identifier} with a one-line plan before you change anything.`,
    `3. Implement the change in this repository (${input.repo}). You are already in the checkout. Keep the change tightly scoped to ${item.identifier}.`,
    `4. Run the repository's test suite and fix what you broke.`,
    `5. Call \`update_progress\` again after each meaningful step — short notes, at most a sentence or two. They appear live in Relay's Provenance feed, so they are how the human follows along.`,
    `6. If you are blocked or the ticket is underspecified, call \`flag_blocker\` (or \`handoff\` with what you tried and ruled out) instead of guessing. That is a successful outcome, not a failure.`,
    '',
    `## Rules`,
    '',
    `- Do not run git. Do not commit, branch, push, or open a pull request. Relay does all of that for you, behind safety guards you cannot see from here.`,
    `- Do not edit files outside this repository, and do not touch \`.env\`, credentials, or CI configuration.`,
    `- Your final message is used as the pull-request body: summarise what changed and why, per file.`,
    '',
    outcome,
  ]
    .filter((line) => line !== '')
    .join('\n')
}
