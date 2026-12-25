# CLAUDE.md — khufiya

Produces the data series behind the `private-canary` page on
www.cyberchitta.cc (sibling repo `../www.cyberchitta.cc`). The site consumes
the output; it does not fetch from chains itself once a series moves here.

## Layout

- `scripts/fetch-privacy-coin-stats.js` — fetches every series, writes into the
  site repo. Runbook: the `private-canary-refresh` skill (`.claude/skills/`).
- `data/` — hand-maintained series (Visa/UPI).
- `cache/` — fetched history a refresh extends rather than re-scans; commit it
  with the refresh.
- `baselines/` — reference results an on-chain reader must reproduce.

## Code style

Code follows the global `code-style` and `javascript-style` skills; load them before writing code.
