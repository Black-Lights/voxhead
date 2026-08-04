# voxhead

Give your AI agent a face. `voxhead` is an embeddable talking-avatar widget with real-time lip-sync — a retro ASCII terminal head, a WebGL particle cloud, or your own renderer — that plugs into any voice backend via a `MediaStream`, `HTMLMediaElement`, or Web Audio node.

**Status: pre-release scaffold.** Core contracts, analyser-driven audio source, and run loop are in place; signature renderers are in progress. See `CLAUDE.md` for the roadmap.

## Quickstart (dev)

```sh
npm install
npm run dev     # vite demo — mic or audio-file input driving the avatar
```

## Design in one paragraph

Audio sources produce `LipSyncFrame`s (`{ t, amplitude, bands, visemes?, state }`); renderers consume them; the `Voxhead` loop connects the two. The core has zero runtime dependencies — three.js is an optional peer dependency used only by renderers that need it (`voxhead/particles`). The widget never owns your transport: hand it whatever audio your agent already produces.

## License

MIT
