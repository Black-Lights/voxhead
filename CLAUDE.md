# voxhead

voxhead is an embeddable talking-avatar web component for AI agents — TypeScript, published to npm, first consumed by the assistant on Ammar's Nuxt portfolio (`C:\dev\portfolio-website`, per DECISIONS.md #7). Real-time lip-sync drives stylized faces: ASCII terminal head, WebGL particle cloud, later GLTF/ARKit morph targets. Bring-your-own agent backend.

**Read this file before touching anything.** `src/` is the single source of truth; `dist/` is generated — never edit it; `demo/` and the portfolio integration are consumers. If a fix belongs in the package, don't patch the consumer.

## Prime directive — SHIP FAST

The explicit priority (Ammar, 2026-08-05): **get a working, deployable v0 quickly, improve later.** First integration target is the AI assistant on Ammar's portfolio — the `portfolio-website` repo (Nuxt 3, Vercel; assistant live in production). career-db is only the data source feeding that assistant (DECISIONS.md #7). Trenlens comes after. When in doubt between "polished" and "working today", choose working today.

## Hard rules

1. **No artifact, no completion.** A task is done when `npm run verify` (typecheck + build) exits clean and, for anything visual, the demo (`npm run dev`) actually shows it working. Never declare victory on unexecuted code.
2. **Docs move in the same commit as the code.** After every change ask: "does README / CLAUDE.md still describe what the code does?" If not, fix it before committing.
3. **Never break what works.** Verify current behavior before touching working code; change incrementally and re-verify after each step. Pin dependency versions; upgrade deliberately, never incidentally.
4. **Determinism.** Renderers derive all motion from `LipSyncFrame` data (`t`, amplitude, bands, state) — never wall-clock, never unseeded random. The same frame sequence must render identically every time.
5. **Secrets.** Never hardcode, print, or commit a credential; `.env` stays gitignored. When a credential is needed, ask Ammar — never source one yourself. Before any `npm publish`, run `npm pack --dry-run` and confirm only `dist/` (+ README/license) ships.
6. **Contract files change only deliberately.** `src/types.ts` and the package.json `exports` map keep every renderer and consumer consistent. Change them only with a matching entry in `docs/DECISIONS.md`.
7. **Never fabricate.** Missing a fact you can't derive? Add it under "Open questions" in `docs/DECISIONS.md` and continue where you can — do not guess.

## Decisions & corrections log

`docs/DECISIONS.md` is append-only and numbered. Significant decisions (with the why), every correction Ammar gives, and a one-line handoff note at the end of each work session all become numbered entries — when responding to feedback, confirm which entry you added. Cite entries ("per #2") instead of re-asking; contradicting one requires new evidence and a new entry.

## Locked architecture decisions (details: DECISIONS.md #2)

1. **One frame contract.** Everything flows through `LipSyncFrame` (`src/types.ts`). Audio sources produce it, renderers consume it. Never couple a renderer to an audio implementation.
2. **Don't own the transport.** No WebRTC/signaling code here. Input is a `MediaStream`, `AudioNode`, or `HTMLMediaElement`. Provider adapters (OpenAI Realtime, ElevenLabs, Azure) come later as optional modules.
3. **Analysis-driven lip-sync first.** v0 uses Web Audio `AnalyserNode` (amplitude + FFT bands). Stylized renderers hide the low fidelity of amplitude-only sync — that's *why* ASCII/particles ship before any realistic head. Viseme-driven sync is v2.
4. **Zero-dependency core.** The root export must not depend on three.js. Renderers are subpath exports (`voxhead/ascii`, `voxhead/particles`); three is an optional peer dep only where needed. The ASCII renderer avoids three entirely.
5. **Agent state machine from day one.** `idle | listening | thinking | speaking`, set by the host via the public API. Idle micro-motion and a thinking pulse contribute as much perceived life as lip-sync.
6. **Browser realities are the widget's job.** AudioContext needs a user-gesture resume; mic permission denial needs a designed state.

## MVP scope (v0 — what "done, deployable" means)

- [x] Scaffold, contracts, `AnalyserSource`, `Voxhead` run loop
- [x] ASCII terminal head renderer (`voxhead/ascii`) — raymarched SDF head → char ramp, zero-dep, ~2 ms/frame at 64×32; headless smoke via `npm run smoke` (pure `AsciiHeadModel`)
- [x] Particle cloud renderer (`voxhead/particles`) — three.js point cloud, per-band displacement, eased state blending
- [x] `<vox-head>` web component + tiny imperative API (`connect(input)`, `setState(s)`) — ascii static, particles dynamically imported so three stays out of the core path
- [x] Demo page polished enough to show off — verified live in headless Edge (idle animation moving, both renderers, state + renderer switching)
- [ ] Integrated into portfolio assistant (portfolio-website repo) — speaks when the assistant responds

Out of scope for v0: viseme sync, GLTF/ARKit renderer, provider adapters, React wrapper, docs site, tests beyond a smoke check. **Keep this checklist current** — tick items as they land; session handoff notes go in `docs/DECISIONS.md`.

## Roadmap after v0

- **v1**: React wrapper, polish idle/thinking animations, theming API (colors, char ramp), npm publish.
- **v2**: realistic GLTF talking-character renderer (`voxhead/gltf`) — plan locked in `docs/V2-REALISTIC-AVATAR.md` (DECISIONS.md #11). ARKit-52 + Oculus-15 morph convention, three lip-sync tiers, JALI-style blending. NOTE: Ready Player Me shut down 2026-01-31 (Netflix) — do not reference it. Also: mic/VAD/interruption handling.

## Token economy — set up and use Graphify

Ammar wants sessions here to spend as few tokens as possible. Orientation order for a fresh session: this file → `docs/DECISIONS.md` → `graphify query` → targeted file reads. Never bulk-read `dist/`, lockfiles, or `graphify-out/`.

1. **One-time setup** (check if `graphify` is on PATH first): `uv tool install "graphifyy[openai,pdf]"` (or `pipx`; avoid plain `pip` on Windows), then `graphify install --project` to register the `/graphify` skill. If sessions keep reading raw files anyway, reinstall with `--strict`.
2. **Build the graph** with `/graphify .` and refresh after significant changes. Output lands in `graphify-out/` (gitignored — regenerable).
3. **Query instead of reading**: `graphify query "<question>"`, `graphify path A B`, `graphify explain <Concept>`.
4. **Docs on DeepSeek, not Claude**: `DEEPSEEK_API_KEY` in `.env` exists so semantic extraction of docs/PDFs runs on cheap DeepSeek: `graphify extract <path> --backend deepseek` (pass the flag explicitly — auto-detect prefers other providers if their keys are present). Code extraction is local tree-sitter and needs no key.

## Quality bars (self-checkable)

- **Bundle budget:** core entry ≤ 10 kB, `voxhead/ascii` ≤ 20 kB of dist output (tsup prints sizes; three stays external). Blowing the budget is a design smell — stop and reconsider.
- **Motion:** no animation for animation's sake — every motion must communicate agent state (speaking, listening, thinking, idle life). WCAG-aware: respect `prefers-reduced-motion`.
- **TypeScript:** strict, no `any`. Runtime-validate config/attributes crossing the package boundary — host pages send garbage.
- **Docs prose:** no AI-slop phrases ("dive into", "game-changer", "in today's world", "it's worth noting", "seamless", "unleash"). Write like a person.

## Conventions

- **TypeScript 7 (native compiler), latest** — per DECISIONS.md #5. `tsc` typechecks and emits declarations (`tsconfig.build.json`); tsup bundles JS only (its dts step is incompatible with TS 7 — leave it off).
- ESM only. Build `tsup` + `tsc`, demo `vite`. Conventional Commits: `feat|fix|docs|refactor|chore(core|audio|ascii|particles|element|demo)`. Don't leave unpushed commits overnight.
- Version bumps: read package.json + git tags first; derive the next version from what exists on disk, never from memory.
- Windows dev machine. npm name `voxhead` was free 2026-08-05 — claim it at first publish.

## Quick commands

| Command | What it does / emits |
|---|---|
| `npm run dev` | vite demo — the manual test rig |
| `npm run verify` | typecheck + build; the done-gate (hard rule 1) |
| `npm run build` | tsup → `dist/` (ESM + `.d.ts`, subpath entries) |
| `npm pack --dry-run` | exactly what a publish would ship |
| `npm link` here, then `npm link voxhead` in the portfolio repo | local integration testing |

## Map

```
src/
  types.ts        → THE contracts (LipSyncFrame, VoxheadRenderer, FrameSource) — hard rule 6
  audio.ts        → AnalyserSource: Web Audio FFT → frames
  core.ts         → Voxhead: rAF loop tying source → renderer
  renderers/      → one file per visual style; three.js allowed only here
demo/             → vite playground (consumer #0)
docs/DECISIONS.md → append-only decisions / corrections / session handoffs
graphify-out/     → generated knowledge graph (gitignored — query it, don't read it)
```

## When in doubt

This file → `docs/DECISIONS.md` → existing code patterns → `graphify query` → ask Ammar. Don't guess, and record what you did.
