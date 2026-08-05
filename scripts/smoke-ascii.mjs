// Smoke test for the ASCII head renderer. Plain node, no deps.
// Prints labeled snapshots for visual judgement + a perf gate.
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const distUrl = new URL('../dist/renderers/ascii.js', import.meta.url)
const smokeUrl = new URL('../dist-smoke/ascii.js', import.meta.url)
let mod = null
if (fs.existsSync(fileURLToPath(distUrl))) mod = await import(distUrl.href)
if (!mod?.AsciiHeadModel && fs.existsSync(fileURLToPath(smokeUrl))) {
  mod = await import(smokeUrl.href) // stale/partial dist: fall back to dev build
}
const AsciiHeadModel = mod?.AsciiHeadModel
if (!AsciiHeadModel) {
  console.error('AsciiHeadModel not found in dist/ or dist-smoke/ — build first.')
  process.exit(1)
}

/** 16-band profile: 'low' = low-heavy, 'high' = high-heavy, 'flat' = quiet. */
function bands(profile, level = 0.7) {
  const b = new Float32Array(16)
  for (let i = 0; i < 16; i++) {
    const x = i / 15
    if (profile === 'low') b[i] = level * (1 - x) * (1 - x) + 0.03
    else if (profile === 'high') b[i] = level * x * x + 0.03
    else b[i] = 0.02
  }
  return b
}

const frame = (t, state, amplitude = 0, b = bands('flat', 0)) => ({
  t,
  amplitude,
  bands: b,
  state,
})

let failed = false

function snap(label, f) {
  try {
    const m = new AsciiHeadModel({ cols: 64, rows: 32 })
    const s = m.render(f)
    console.log(`\n=== ${label} ===`)
    console.log(s)
  } catch (err) {
    failed = true
    console.error(`\n=== ${label} === THREW:`)
    console.error(err)
  }
}

snap('idle t=0.2', frame(0.2, 'idle'))
snap('idle t=2.0', frame(2.0, 'idle'))
snap('idle mid-blink t=3.2', frame(3.2, 'idle'))

for (const p of ['low', 'high']) {
  for (const a of [0.15, 0.5, 0.9]) {
    snap(`speaking amp=${a} ${p}-heavy`, frame(1.3, 'speaking', a, bands(p, 0.25 + a * 0.65)))
  }
}

snap('listening t=1.0', frame(1.0, 'listening'))
snap('thinking t=0.6', frame(0.6, 'thinking'))
snap('thinking t=1.8', frame(1.8, 'thinking'))

// ---------------------------------------------------------------------------
// perf: 300 renders, average ms/frame
// ---------------------------------------------------------------------------
let avgMs = Infinity
try {
  const m = new AsciiHeadModel({ cols: 64, rows: 32 })
  const bl = bands('low', 0.8)
  m.render(frame(0, 'speaking', 0.5, bl)) // warm up
  const N = 300
  const t0 = process.hrtime.bigint()
  for (let i = 0; i < N; i++) {
    m.render({
      t: i / 60,
      amplitude: (Math.sin(i * 0.31) + 1) / 2,
      bands: bl,
      state: 'speaking',
    })
  }
  avgMs = Number(process.hrtime.bigint() - t0) / 1e6 / N
  console.log(`\nperf: avg ${avgMs.toFixed(3)} ms/frame over ${N} renders (64x32)`)
} catch (err) {
  failed = true
  console.error('perf run THREW:', err)
}

if (failed || avgMs > 8) {
  console.error(`SMOKE FAIL (failed=${failed}, avg=${avgMs.toFixed(3)} ms)`)
  process.exit(1)
}
console.log('SMOKE OK')
