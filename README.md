# Relay

Event-sourced, agent-native work tracker with a Linear-dark-theme UI. See `.hash/specs/2026-08-19-relay-design.md`
for the design spec and `.hash/plans/2026-08-19-relay.html` for the implementation plan.

## Quickstart

```
npm install -g pnpm@9   # or corepack enable && corepack prepare pnpm@9 --activate
pnpm install
pnpm db:up
pnpm --filter @relay/db migrate
pnpm seed
pnpm dev
```

Web: http://localhost:5173 · API: http://localhost:4000/healthz · Demo panel: http://localhost:5173/demo
