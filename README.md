# voxhead

Give your AI agent a face. `voxhead` is an embeddable talking-avatar widget with real-time lip-sync — a retro ASCII terminal head, a WebGL particle cloud, or your own renderer — that plugs into any voice backend via a `MediaStream`, `HTMLMediaElement`, or Web Audio node.

**Status: v0 — working.** ASCII head (raymarched, zero-dep), particle cloud (three.js), `<vox-head>` web component, and demo rig are implemented; not yet published to npm.

## Quickstart (dev)

```sh
npm install
npm run dev     # vite demo — mic or audio-file input driving the avatar
npm run verify  # typecheck + build + ASCII smoke render
```

## Usage

Drop-in web component (importing `voxhead` registers `<vox-head>`):

```html
<script type="module">
  import 'voxhead'
  const head = document.querySelector('vox-head')
  // From a user gesture (audio needs one):
  head.connect(audioElementOrStreamOrNode)
  head.setState('speaking') // 'idle' | 'listening' | 'thinking' | 'speaking'
</script>

<vox-head renderer="ascii" cols="64" rows="32" color="#4ade80"></vox-head>
```

`renderer="particles"` loads the three.js particle cloud on demand — install the optional peer dep `three` to use it. The head idles (sway, blinks, breathing) as soon as it's in the DOM, before any audio is connected.

No audio in your app (text-streaming agent)? Call `head.pulse()` once per streamed token while in the `speaking` state — the synthetic amplitude spikes and decays, so the mouth flaps in rhythm with the stream.

Imperative API, no web component:

```ts
import { AnalyserSource, Voxhead } from 'voxhead'
import { AsciiRenderer } from 'voxhead/ascii'

const source = new AnalyserSource()
const head = await new Voxhead(source, new AsciiRenderer()).mount(container)
source.connect(myAudio) // MediaStream | HTMLMediaElement | AudioNode
head.setState('speaking')
```

## Design in one paragraph

Audio sources produce `LipSyncFrame`s (`{ t, amplitude, bands, visemes?, state }`); renderers consume them; the `Voxhead` loop connects the two. The core has zero runtime dependencies — three.js is an optional peer dependency used only by renderers that need it (`voxhead/particles`). The widget never owns your transport: hand it whatever audio your agent already produces.

## License

MIT. The particle renderer's face geometry is sampled from Google MediaPipe's
canonical face model (Apache License 2.0) — see `src/renderers/facemesh.ts`.
