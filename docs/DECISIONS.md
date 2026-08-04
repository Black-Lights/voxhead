# Decisions & corrections log

Append-only, numbered. New decisions (with the why), corrections from Ammar, and one-line session handoff notes go at the bottom. Cite entries ("per #2") instead of re-asking. Contradicting an entry requires new evidence and a new entry. Open questions collect at the very bottom.

## 1 — 2026-08-05 — Name and packaging
`voxhead` (npm name free that day; `wireface` taken). Single package, subpath exports (`voxhead`, `voxhead/ascii`, `voxhead/particles`), ESM only, tsup build, three.js as optional peer dep. Why: one publishable unit, renderers tree-shake away, core stays dependency-free.

## 2 — 2026-08-05 — Core architecture (locked)
LipSyncFrame as the single contract; renderers implement `VoxheadRenderer` and never touch audio APIs; no transport ownership (input = MediaStream / HTMLMediaElement / AudioNode); analysis-driven lip-sync first, viseme-driven in v2; zero-dependency core; agent state machine (`idle|listening|thinking|speaking`) from day one. Why: stylized renderers hide amplitude-only sync's weakness, so ASCII/particles can ship fast; BYO-backend keeps "plug in your existing agent" honest.

## 3 — 2026-08-05 — Token economy tooling
Graphify (PyPI `graphifyy`) for codebase queries instead of file re-reads. Docs/PDF semantic extraction offloaded to DeepSeek: `graphify extract <path> --backend deepseek` with `DEEPSEEK_API_KEY` from gitignored `.env` (key provided by Ammar, present locally). Pass `--backend deepseek` explicitly — auto-detect prefers other providers when their keys are set.

## 4 — 2026-08-05 — House practices imported
CLAUDE.md structure (hard rules, this log, quality bars, quick commands, map) ported from the best of Ammar's other projects: trenlens, trenlens-content, Scientific_article-to-video, career-db (`AI-USAGE.md`), italian-notes-agent.

## 5 — 2026-08-05 — TypeScript 7 (correction from Ammar)
Ammar: "use typescript 7 and latest of it." Now on `typescript@^7.0.2` (the native compiler line; stable `latest` on npm as of this date). Consequence: tsup's `dts: true` is OFF — its bundled `rollup-plugin-dts` targets the TS 5 JS API and crashes under TS 7 — so declarations are emitted by `tsc -p tsconfig.build.json` as the second half of `npm run build`. Do not re-enable tsup dts while on TS 7; if tsup ships TS 7 support later, revisit with a new entry.

## 6 — 2026-08-05 — Parallel bake-off: Claude Code vs Antigravity
Two worktrees develop the same MVP from the same baseline commit, and Ammar judges which result is better:
- `C:\dev\voxhead` — branch `main` — developed with **Claude Code**.
- `C:\dev\voxhead-antigravity` — branch `antigravity` — developed with **Google Antigravity**.

Rules for both sides: implement the CLAUDE.md MVP checklist independently; never read or edit the other worktree; no merging or cherry-picking between the branches until Ammar declares a winner; the `npm run verify` gate and bundle budgets apply equally. Judging criteria: (1) does the demo face feel alive, (2) verify gate green, (3) bundle budgets respected, (4) code quality against the locked contracts, (5) how much steering was needed. Winner becomes the mainline; the loser's good ideas get cherry-picked afterward. `AGENTS.md` exists so non-Claude agents load this same guidance.

## Session handoffs

- 2026-08-05 — Scaffold session (from Personal_DB): project created, contracts + AnalyserSource + run loop + placeholder ASCII face written, `npm run verify` green, Graphify/DeepSeek configured. Next: real ASCII head (MVP task 1).

## Open questions

(none yet)
