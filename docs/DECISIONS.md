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

## 7 — 2026-08-05 — Integration target is portfolio-website, not career-db (correction, scouted)
Prior docs said the assistant lives in career-db. A read-only scout of both repos found: `C:\dev\career-db` is content/data only (Markdown + Python, no frontend) — it feeds the assistant `public-view.json`. The live assistant is in `C:\dev\portfolio-website` (Nuxt 3.16 + Vue 3.5, npm, SSR on, Vercel git-deploy). Integration facts that matter for voxhead: mount in `components\PublicAssistantWidget.vue` (already `<ClientOnly>`); lifecycle seam in `composables\usePublicChat.ts` (`sending` + last message content/steps → idle/thinking/speaking; `listening` has no driver — no mic exists); the site has zero audio today, so v1 wiring is state-driven (token-arrival rate as pseudo-envelope) with a later `server\api\assistant\speak.post.ts` TTS route for real lip-sync; `file:../voxhead` breaks Vercel builds — publish to npm or vendor a packed tarball; register the element via a `.client.ts` plugin + `isCustomElement` compiler option, drive it through a template ref, not attribute bindings.

## 8 — 2026-08-05 — `pulse()` synthetic amplitude on `<vox-head>`
The first real consumer (portfolio assistant, #7) streams text with no audio, so the `speaking` state alone would leave the mouth shut. `VoxheadElement.pulse(strength?)` spikes a synthetic amplitude that decays over ~250 ms; hosts call it per streamed token/word. Ignored once real audio is connected — the analyser path is unchanged. Also: `font-size` joined the forwarded ascii attributes so small embeds (panel headers) can shrink the char grid instead of overflowing.

## 9 — 2026-08-05 — Particle renderer rebuilt on real face geometry (correction from Ammar)
Ammar's demo verdict: the particle head "is not a face" (two blurred ellipsoids + turntable — correct), and the detailed expressive face should come to particles first, ASCII second. Rebuilt from scratch on **MediaPipe's canonical face model** (468-vertex human face, Apache-2.0, baked quantized into `src/renderers/facemesh.ts` with attribution — we embed the open *data*, no library dependency). Particles are area+feature-weighted samples on the mesh; look = rim-light brightness baked per particle (curvature glow), dark eye sockets with explicit bright iris clusters, mouth-slit shadow; expression rig = jaw hinge around the ear axis (amplitude), smile corners, brow raise/furrow, deterministic blinks, gaze/tilt per state. No turntable — a face should face you. Default count 3500→9000, size 0.026.

## 10 — 2026-08-05 — Particle face: anatomy strokes + realism pass (corrections from Ammar)
Ammar, round 2: eyes were bare eyeballs (no sockets/brows/lids), nose and lips invisible — lips must be readable while speaking; muscles need finer control; ambient motion felt disconnected ("edge particles tear away"). Round 3: "realistic, not cartoonish." Result: explicit feature strokes along MediaPipe landmark curves (brow arcs, eyelid rims, inner+outer lips, nose ridge/base — `CURVES` in facemesh.ts), real socket depression in z, per-side muscle rig (jaw, corners, brows, lids, cheeks) with smooth spatial falloffs; connectedness = spatially-coherent wave phases (not per-particle random), continuous band interpolation (no stepped neighbors), silhouette damping (0.22+0.78·nz²); realism = directional key-light shading on surface samples instead of bright outlines — strokes dimmed/fuzzed/tapered to assist, iris shrunk with an off-center catchlight. Cartoon look = uniform bright outlines; realism = shading gradients + soft feature hints.

## 11 — 2026-08-05 — v2 realistic character: research done, plan locked
Ammar asked for an AAA-game-style realistic speaking character (open tools, pluggable, light, customizable). Four-agent research sweep; full synthesis in `docs/V2-REALISTIC-AVATAR.md`. Headlines: Ready Player Me is dead (Netflix shutdown 2026-01-31) — target the surviving ARKit-52 + Oculus-15 GLB morph convention instead of any vendor; default head from Microsoft Rocketbox (MIT) or MPFB2 (CC0); lip-sync as three tiers (amplitude floor → in-browser MFCC classifier → host-supplied viseme timelines via the reserved `LipSyncFrame.visemes`); JALI-style jaw/lip blending is what prevents the robotic look; meshopt not DRACO (DRACO can't compress morphs); Tier A ~3–6MB WebGL2 default, Tier B (TSL SSS skin) capability-gated later; true MetaHuman parity is honestly unreachable client-side. Study met4citizen/TalkingHead + HeadAudio (both MIT) as references, don't fork the monolith.

## Session handoffs

- 2026-08-05 — Scaffold session (from Personal_DB): project created, contracts + AnalyserSource + run loop + placeholder ASCII face written, `npm run verify` green, Graphify/DeepSeek configured. Next: real ASCII head (MVP task 1).
- 2026-08-05 — v0 implementation session (Claude Code side of #6): every MVP item except portfolio integration landed — raymarched ASCII head (~2 ms/frame, headless smoke gate `npm run smoke`), three.js particles, `<vox-head>` element (particles dynamically imported), demo dogfooding the element. `npm run verify` green; demo browser-verified in headless Edge (idle motion moving, both renderers, switching round-trips, no console errors). Review fixes applied: media-element reconnect (createMediaElementSource cached per element), Voxhead mount/dispose race, caller-owned AudioNode no longer blanket-disconnected, demo stops mic tracks (library never stops caller-owned tracks — ownership stays with the host, per #2's no-transport rule), WebGL-failure fallback to ascii, bandCount NaN guard. Next: portfolio integration per #7, npm publish (add LICENSE file first — `npm pack` ships without one).

## Open questions

- `prefers-reduced-motion` (quality bar) is not implemented yet in either renderer — deferred to v1 polish; plan: keep mouth/state cues, damp ambient sway/swirl/shimmer.
- Bundle-budget reading: tsup prints `index.js` at ~7.8 kB (within the ≤10 kB budget), but the root import also pulls the shared ascii chunk (~11.5 kB) since the element defaults to ascii statically. If the budget means "total bytes on root import", the element may need to import ascii dynamically too.
- Graphify is not yet installed on this machine's PATH (CLAUDE.md token-economy setup pending).
