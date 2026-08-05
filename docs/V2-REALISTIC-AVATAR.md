# v2 plan — realistic 3D talking character (`voxhead/gltf`)

Research synthesis, 2026-08-05 (four-agent web-research sweep; sources verified against
GitHub/official docs). Goal: an AAA-*feeling* realistic character that speaks properly,
as a pluggable, light, customizable voxhead renderer. This doc is the build plan.

## Honest ceiling first

- True MetaHuman/AAA parity is **not reachable client-side** at any tier. That look lives
  in Unreal's shader stack (or in server-rendered video streaming, which violates our
  no-engine/light-widget architecture). What IS reachable in three.js: a high-quality
  stylized-realistic bust (industry "RPM-level") by default, and "best achievable
  in-browser" (SSS skin, corneal eyes) as an opt-in heavy tier.
- There is **no open neural audio→face model that runs in a browser** (NVIDIA
  Audio2Face is cloud/proprietary, confirmed). Open lip-sync = classical DSP/MFCC
  classifiers (~80% viseme accuracy, English-tested) or exact TTS viseme timelines.

## Landscape facts that drive the design

1. **Ready Player Me is gone.** Netflix acquired RPM (Dec 2025) and shut the public
   creator + APIs on 2026-01-31. Anything assuming RPM (incl. our old roadmap line)
   is void. (One research agent returned stale RPM info; two others independently
   confirmed the shutdown, incl. TalkingHead's post-shutdown docs. Re-verify once
   before publishing docs that state it.)
2. **The de facto rig convention survived RPM**: GLB with ARKit-52 blendshapes +
   Oculus-15 viseme morphs (`viseme_aa`, `viseme_CH`, …). Emitted by: three.js
   `facecap.glb`, Microsoft Rocketbox (115 realistic avatars, MIT), MPFB2
   (open Blender generator, CC0 assets, ARKit + viseme shape packs), Avatar
   SDK/MetaPerson (paid selfie-to-avatar iframe, the closest living RPM successor),
   Avaturn ($800/mo, skip). Target the convention, not a vendor.
3. **MetaHuman licensing changed June 2025** (legally usable outside Unreal now), but
   the export path is brutal (UE + Blender + bake, ~40MB best case) — not for us.
4. **Prior art**: met4citizen/TalkingHead (MIT, active) already does GLB avatars +
   viseme lip-sync, but as a monolith that owns TTS/transport — the opposite of our
   contract. Study its viseme normalization + English G2P table; don't fork it. Its
   sibling **HeadAudio** (MIT) is an AudioWorklet MFCC→Oculus-15 classifier — the
   best reference for populating `LipSyncFrame.visemes` from raw audio, no server.
5. **Compression**: DRACO **cannot compress morph targets** — a 52-blendshape head
   must use meshopt + quantization (glTF-Transform: 29MB→2.5MB documented). Textures:
   KTX2/Basis, 2048px sweet spot. Geometry+52 morphs is cheap (facecap.glb ≈ 325KB);
   textures are the budget. Tier A total: **~3–6MB** lazy-loaded.

## Decisions

- **Renderer**: new subpath `voxhead/gltf`. three.js optional peer (like particles).
  Consumes `LipSyncFrame` only; host still owns transport/TTS (locked arch #2).
- **Avatar input**: any GLB with ARKit-52 + Oculus-15 morphs via a name-normalization
  layer (tools disagree on naming — map, don't assume). `avatarUrl` option/attribute →
  users bring ANY compliant character = customization without a vendor. VRM adapter
  (@pixiv/three-vrm, MIT, very active; visemes aa/ih/ou/ee/oh built into the spec)
  as a later second format for the stylized crowd.
- **Default head**: bundle/host one Rocketbox (MIT) or MPFB2-exported (CC0) bust,
  meshopt+KTX2'd, so `<vox-head renderer="gltf">` works with zero setup.
  `facecap.glb` as the tiny smoke-test asset.
- **Lip-sync = three tiers behind the existing contract, richest available wins**:
  - Tier 0 (floor, always works): amplitude → jaw-open; bands tilt mouth shape.
    Ships with v2.0; this is what the portfolio's `pulse()` path drives.
  - Tier 1: realtime audio→viseme classifier in an AudioWorklet (hand-rolled,
    HeadAudio as design reference; MIT-clean, zero deps) emitting
    `LipSyncFrame.visemes` from any live audio.
  - Tier 2: host-supplied viseme timelines via `frame.visemes` — Azure Speech's
    blendshape stream maps ~verbatim (ARKit-ordered); ElevenLabs char timestamps
    need a small English G2P→viseme table; OpenAI TTS gives no timing today (real
    gap — the portfolio assistant stays on Tiers 0/1 until that changes).
- **The blend layer is the realism** (more than the timeline source): JALI-style
  jaw/lip decomposition — jaw-open on a wide amplitude-correlated channel, lip shapes
  on a narrow viseme channel — 60–120ms crossfades, visual onset never lags audio.
  Binary viseme switching is what reads "robotic"; avoid it regardless of tier.
- **Rendering (Tier A, the default)**: WebGL2, meshopt-quantized mesh, 2K KTX2 PBR
  maps, baked AO, small pre-filtered KTX2 IBL (never runtime PMREM — 250MB+ VRAM
  spikes), ACES tone mapping, bust framing, fresnel eyes, our existing state-driven
  idle/blink/gaze motion ported over. Tier B (later, capability-gated, streamed):
  TSL/WebGPU SSS skin (three.js official SSS example as base), corneal-refraction
  eyes, 4K close-read maps — WebGPU is only ~82–85% of users; TSL dual-compiles to
  WebGL2, which makes it viable.

## Phases

1. **v2.0 — it talks**: `voxhead/gltf` renderer (GLTFLoader + MeshoptDecoder +
   KTX2Loader), morph normalization, Tier-0 jaw/lip from amplitude+bands, state
   machine port (idle sway/blink/gaze/thinking), default head asset pipeline
   (Blender → glTF-Transform script), demo integration. The visible wow ships here.
2. **v2.1 — it speaks properly**: JALI blend layer, `frame.visemes` consumption,
   Azure adapter + ElevenLabs G2P table (optional modules, not core), Tier-1
   AudioWorklet classifier.
3. **v2.2 — bring your own face**: asset docs + `voxhead-optimize` CLI wrapper around
   glTF-Transform (meshopt+quantize+KTX2), MetaPerson iframe recipe (first avatar
   free) as the customizer story, VRM adapter.
4. **v2.3 — best-in-browser**: Tier B skin/eyes, progressive asset streaming
   (Needle gltf-progressive or hand-rolled LOD proxy), capability probe.

## Open questions

- Which default head: Rocketbox pick (fixed roster, MIT, zero Blender work) vs
  MPFB2 custom (CC0, ours, but a Blender authoring session)? Leaning Rocketbox
  first, MPFB2 when we want a signature voxhead face.
- Asset hosting: bundle in npm package (fattens installs) vs CDN/GitHub releases
  with `avatarUrl` default (needs a stable URL)? Leaning package `assets/` +
  document self-hosting; revisit at publish.
- MetaPerson pricing beyond first-free needs direct confirmation before docs cite it.
