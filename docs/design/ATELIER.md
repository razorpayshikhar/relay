# Relay · Atelier — design system

The authoritative look and feel for the web app and the desktop app.
Source of truth: [`relay-atelier-reference.html`](./relay-atelier-reference.html)
(a decoded, readable copy of the mockup the user supplied; the untouched
original archive is `relay-atelier-original.html`).

Read the reference file directly before implementing. This document is a
summary of its extracted grammar, not a replacement for it.

## Character

Editorial restraint. Warm paper-and-ink, not cool slate. Hairline rules
instead of boxes and cards. Tiny wide-tracked uppercase labels against large
serif display numerals. Sharp 2px corners everywhere — nothing is pill-shaped
or softly rounded. Gold is the flag colour, used sparingly and only to mean
"a human needs to look at this."

This replaces the previous Linear-clone skin (cool greys, `#5e6ad2`, 6px radii).

## Type

| Role | Family | Notes |
|---|---|---|
| Display / numerals | `'Instrument Serif', serif` | headings, big stat numbers, trust scores; italic variant available |
| UI / body | `'Inter Tight', -apple-system, sans-serif` | everything else |

Both are Google Fonts (OFL) — self-host as woff2, do not hotlink.
Instrument Serif needs regular + italic; Inter Tight is a `300 700` variable face.

```css
body {
  font-family: 'Inter Tight', -apple-system, sans-serif;
  font-size: 13px;
  line-height: 1.45;
  font-feature-settings: 'tnum', 'cv05';
  -webkit-font-smoothing: antialiased;
}
```

**Scale.** The UI lives at small sizes: `10.5px` is the single most common size
(uppercase micro-labels), then `11px`, `11.5px`, `12px`, `12.5px`, `13.5px`.
Display serif runs large and sparse: `34px`, `40–46px`, `52px`, one `76px`.

**Tracking.** Micro-labels are uppercase with generous tracking —
`letter-spacing: 0.14em` is the dominant value (also `0.10–0.13em`).
Display serif goes tight and negative: `-0.015em`, `-0.01em`.

**Radius.** `border-radius: 2px`. That is the only radius in the design.

## Tokens

Dual theme, dark is default. Emit as CSS custom properties.

| Token | Dark | Light |
|---|---|---|
| `--paper` | `#121214` | `#FBFAF7` |
| `--paper-2` | `#0E0E10` | `#F5F3EE` |
| `--ink` | `#F5F4F1` | `#17161A` |
| `--ink-2` | `#CFCDC7` | `#403E44` |
| `--ink-mute` | `#9A9893` | `#6E6C70` |
| `--ink-faint` | `#6C6B67` | `#9A9791` |
| `--rule` | `rgba(255,255,255,0.10)` | `rgba(23,22,26,0.11)` |
| `--rule-strong` | `rgba(255,255,255,0.20)` | `rgba(23,22,26,0.24)` |
| `--wash` | `rgba(255,255,255,0.026)` | `rgba(23,22,26,0.030)` |
| `--accent` | `#6E6AD8` | `#4F4AC0` |
| `--flag` | `#C9A227` | `#8A6B12` |
| `--flag-edge` | `rgba(201,162,39,0.30)` | `rgba(138,107,18,0.28)` |
| `--flag-wash` | `rgba(201,162,39,0.05)` | `rgba(138,107,18,0.05)` |
| `--good` | `#7FA88C` | `#3F6B4E` |
| `--scrim` | `rgba(6,6,7,0.72)` | `rgba(23,22,26,0.34)` |

Links: `--accent`, hover `#8f8bea`.

Semantics: `--flag` = wants a human (gold). `--good` = cleared / healthy (sage).
`--accent` = interactive / delegate-authored. `--rule` = hairline separators,
`--wash` = the faintest possible fill for zebra rows and inset panels.

## Layout

Page max-width `1440px`; the reading column for prose/thread content is `660px`.
Structure is rule-separated bands, not floating cards — prefer a `1px solid
var(--rule)` top or bottom border over a bordered box with a shadow.

## Vocabulary

The design renames the product surface. Adopt this copy — it is part of the
design, not decoration.

| Nav item | Count | Screen |
|---|---|---|
| Wants you | 4 | attention queue / inbox |
| The ledger | 10 | issue list |
| The board | — | board |
| Delegates | 3 | agents |
| Reports | 3 | digests |

- **Delegates**, never "agents", in user-facing copy.
- **Provenance** — "every write, derived from events" — the activity feed.
- **Delegate confidence** — the trust score shown in context.
- **The standing record** — the digests/reports header.
- Actions read as sentences: "Widen the scope", "Take it myself",
  "Open the thread", "Post to #payments-eng", "Add to the record… ⌘⏎ to post".
- Headlines are declarative and counted: "Ten open threads, three want you.",
  "Four decisions.", "Three delegates."
- Attention queue subtitle: "Ranked by risk × staleness × blast radius".
- Delegates subtitle: "Trust is earned per capability, not per agent".

The mockup is also honest about what is unbuilt, in-product:

> Trust-gated auto-merge and shadow-mode onboarding are not built yet. Until
> they are, every delegate write lands in the ledger as a proposal a human clears.

> Generated from the event log at 09:30 IST. A human posts it — the pipeline
> never speaks for the team on its own.

Keep notes in that register: state the limit plainly, in the product.

## Screens in the mockup

`inbox` (Wants you) · `ledger` (list) · `board` · `thread` (issue detail) ·
`delegates` · `profile` (delegate detail) · `reports` · command palette
("Say what you want…").

Relay has surfaces the mockup does not cover — Projects, the `/demo` control
panel, and the peek modal. Extend the same grammar to them rather than leaving
them on the old skin.
