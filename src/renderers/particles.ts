import * as THREE from 'three'
import type { AvatarState, LipSyncFrame, VoxheadRenderer } from '../types'
import { CURVES, FACE_TRIS, FACE_VERTS, LM, lm } from './facemesh'

/**
 * WebGL particle-cloud face. three.js is an optional peer dependency —
 * it may be imported in this module only, never in core.
 *
 * Anatomy comes from MediaPipe's canonical face model (facemesh.ts,
 * Apache-2.0): most particles are surface samples, plus explicit "stroke"
 * particles along landmark curves (brows, eyelid rims, inner+outer lips,
 * nose) and bright iris clusters, so the features read at a glance.
 * A small muscle rig (jaw hinge, per-side mouth corners, brows, lids,
 * cheeks) drives expressions; every muscle uses a smooth spatial falloff and
 * ambient motion is spatially coherent and damped at the silhouette, so the
 * surface moves like connected skin instead of independent points.
 * All animation derives from `frame.t`; sampling uses a seeded PRNG.
 */
export interface ParticlesRendererOptions {
  /** Particle count. Default 9000. */
  count?: number
  /** Particle color (any CSS color three accepts). Default '#4ade80'. */
  color?: string
  /** Particle size in world units. Default 0.026. */
  size?: number
  /** Canvas clear color; null = transparent. Default null. */
  background?: string | null
}

const STATE_INDEX: Record<AvatarState, number> = {
  idle: 0,
  listening: 1,
  thinking: 2,
  speaking: 3,
}

const BAND_COUNT = 16
const TWO_PI = Math.PI * 2

/** Deterministic PRNG (mulberry32). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function gauss(dx: number, dy: number, dz: number, sigma: number): number {
  const w = Math.exp(-(dx * dx + dy * dy + dz * dz) / (2 * sigma * sigma))
  return w < 0.02 ? 0 : w
}

export class ParticlesRenderer implements VoxheadRenderer {
  private readonly count: number
  private readonly color: string
  private readonly size: number
  private readonly background: string | null

  // Precomputed, immutable after construction.
  private readonly homes: Float32Array
  private readonly normals: Float32Array
  private readonly colors: Float32Array
  /** Continuous FFT-band coordinate (fractional index) — no banding steps. */
  private readonly bandF: Float32Array
  /** Silhouette damping: ambient displacement fades where normals go lateral. */
  private readonly nzDamp: Float32Array
  /** Small per-particle detune so coherent waves stay organic. */
  private readonly detune: Float32Array
  // Muscle weights (smooth spatial falloffs).
  private readonly jawW: Float32Array
  private readonly lipUpW: Float32Array
  private readonly lipLoW: Float32Array
  private readonly cornerLW: Float32Array
  private readonly cornerRW: Float32Array
  private readonly browLW: Float32Array
  private readonly browRW: Float32Array
  private readonly lidLW: Float32Array
  private readonly lidRW: Float32Array
  private readonly cheekW: Float32Array

  // Feature anchors (from landmarks).
  private readonly eyeLC: [number, number, number]
  private readonly eyeRC: [number, number, number]
  private readonly jawPivotY: number
  private readonly jawPivotZ: number

  // Per-frame scratch state (no per-frame allocations).
  private readonly positions: Float32Array
  private readonly smoothBands = new Float32Array(BAND_COUNT)
  private readonly weights = new Float32Array(4) // idle, listening, thinking, speaking
  private lastT = -1

  // three lifecycle (null until init).
  private renderer: THREE.WebGLRenderer | null = null
  private scene: THREE.Scene | null = null
  private camera: THREE.PerspectiveCamera | null = null
  private points: THREE.Points | null = null
  private geometry: THREE.BufferGeometry | null = null
  private material: THREE.PointsMaterial | null = null
  private texture: THREE.CanvasTexture | null = null
  private observer: ResizeObserver | null = null

  constructor(opts: ParticlesRendererOptions = {}) {
    this.count = Math.max(1, Math.floor(opts.count ?? 9000))
    this.color = opts.color ?? '#4ade80'
    this.size = opts.size ?? 0.026
    this.background = opts.background ?? null
    this.weights[0] = 1 // start fully idle

    const n = this.count
    this.homes = new Float32Array(n * 3)
    this.normals = new Float32Array(n * 3)
    this.colors = new Float32Array(n * 3)
    this.bandF = new Float32Array(n)
    this.nzDamp = new Float32Array(n)
    this.detune = new Float32Array(n)
    this.jawW = new Float32Array(n)
    this.lipUpW = new Float32Array(n)
    this.lipLoW = new Float32Array(n)
    this.cornerLW = new Float32Array(n)
    this.cornerRW = new Float32Array(n)
    this.browLW = new Float32Array(n)
    this.browRW = new Float32Array(n)
    this.lidLW = new Float32Array(n)
    this.lidRW = new Float32Array(n)
    this.cheekW = new Float32Array(n)
    this.positions = new Float32Array(n * 3)

    const eu = lm(LM.eyeUpperL)
    const el = lm(LM.eyeLowerL)
    this.eyeLC = [(eu[0] + el[0]) / 2, (eu[1] + el[1]) / 2, (eu[2] + el[2]) / 2]
    const ru = lm(LM.eyeUpperR)
    const rl = lm(LM.eyeLowerR)
    this.eyeRC = [(ru[0] + rl[0]) / 2, (ru[1] + rl[1]) / 2, (ru[2] + rl[2]) / 2]
    const ear = lm(LM.earL)
    this.jawPivotY = ear[1]
    this.jawPivotZ = ear[2]

    this.buildFace()
    this.positions.set(this.homes)
  }

  private buildFace(): void {
    const rand = mulberry32(0xface5)
    const triCount = FACE_TRIS.length / 3
    const V = FACE_VERTS
    const T = FACE_TRIS

    const lipTop = lm(LM.upperLipOuter)[1]
    const chinY = lm(LM.chin)[1]
    const cornerL = lm(LM.mouthCornerL)
    const cornerR = lm(LM.mouthCornerR)
    const browL = lm(LM.browL)
    const browR = lm(LM.browR)
    const lipUp = lm(LM.upperLipOuter)
    const lipLo = lm(LM.lowerLipOuter)
    const nose = lm(LM.noseTip)
    const li = lm(LM.upperLipInner)
    const lo = lm(LM.lowerLipInner)
    const mouthC = [(li[0] + lo[0]) / 2, (li[1] + lo[1]) / 2, (li[2] + lo[2]) / 2] as const
    const earL = lm(LM.earL)
    const earR = lm(LM.earR)
    const cheekLC = [
      (cornerL[0] + earL[0]) / 2,
      (cornerL[1] + earL[1]) / 2 + 0.1,
      (cornerL[2] + earL[2]) / 2,
    ] as const
    const cheekRC = [
      (cornerR[0] + earR[0]) / 2,
      (cornerR[1] + earR[1]) / 2 + 0.1,
      (cornerR[2] + earR[2]) / 2,
    ] as const
    const eyeLC = this.eyeLC
    const eyeRC = this.eyeRC

    /** Muscle weights from anatomy — one smooth falloff per muscle. */
    const assignWeights = (i: number, x: number, y: number, z: number): void => {
      const jaw = Math.min(1, Math.max(0, (lipTop + 0.04 - y) / (lipTop + 0.04 - (chinY + 0.05))))
      this.jawW[i] = jaw * jaw * (3 - 2 * jaw)
      this.lipUpW[i] = gauss(x - lipUp[0], y - lipUp[1], z - lipUp[2], 0.09)
      this.lipLoW[i] = gauss(x - lipLo[0], y - lipLo[1], z - lipLo[2], 0.09)
      this.cornerLW[i] = gauss(x - cornerL[0], y - cornerL[1], z - cornerL[2], 0.08)
      this.cornerRW[i] = gauss(x - cornerR[0], y - cornerR[1], z - cornerR[2], 0.08)
      this.browLW[i] = gauss(x - browL[0], y - browL[1], z - browL[2], 0.11)
      this.browRW[i] = gauss(x - browR[0], y - browR[1], z - browR[2], 0.11)
      this.lidLW[i] = gauss(x - eyeLC[0], y - eyeLC[1], z - eyeLC[2], 0.1)
      this.lidRW[i] = gauss(x - eyeRC[0], y - eyeRC[1], z - eyeRC[2], 0.1)
      this.cheekW[i] =
        gauss(x - cheekLC[0], y - cheekLC[1], z - cheekLC[2], 0.14) +
        gauss(x - cheekRC[0], y - cheekRC[1], z - cheekRC[2], 0.14)
    }

    const store = (
      i: number,
      x: number,
      y: number,
      z: number,
      nx: number,
      ny: number,
      nz: number,
      bright: number,
    ): void => {
      const i3 = i * 3
      this.homes[i3] = x
      this.homes[i3 + 1] = y
      this.homes[i3 + 2] = z
      this.normals[i3] = nx
      this.normals[i3 + 1] = ny
      this.normals[i3 + 2] = nz
      this.nzDamp[i] = 0.22 + 0.78 * nz * nz
      this.detune[i] = (rand() - 0.5) * 0.7
      this.colors[i3] = bright
      this.colors[i3 + 1] = bright
      this.colors[i3 + 2] = bright
      assignWeights(i, x, y, z)
    }

    // Feature score for sampling density (features get ~6x cheek density).
    const featScore = (x: number, y: number, z: number): number =>
      Math.min(
        1,
        gauss(x - lipUp[0], y - lipUp[1], z - lipUp[2], 0.12) +
          gauss(x - lipLo[0], y - lipLo[1], z - lipLo[2], 0.12) +
          gauss(x - cornerL[0], y - cornerL[1], z - cornerL[2], 0.08) +
          gauss(x - cornerR[0], y - cornerR[1], z - cornerR[2], 0.08) +
          gauss(x - eyeLC[0], y - eyeLC[1], z - eyeLC[2], 0.11) +
          gauss(x - eyeRC[0], y - eyeRC[1], z - eyeRC[2], 0.11) +
          gauss(x - browL[0], y - browL[1], z - browL[2], 0.11) +
          gauss(x - browR[0], y - browR[1], z - browR[2], 0.11) +
          gauss(x - nose[0], y - nose[1], z - nose[2], 0.14),
      )

    // Cumulative triangle weights (area x feature emphasis).
    const cumArea = new Float64Array(triCount)
    let total = 0
    for (let t = 0; t < triCount; t++) {
      const ia = (T[t * 3] ?? 0) * 3
      const ib = (T[t * 3 + 1] ?? 0) * 3
      const ic = (T[t * 3 + 2] ?? 0) * 3
      const abx = (V[ib] ?? 0) - (V[ia] ?? 0)
      const aby = (V[ib + 1] ?? 0) - (V[ia + 1] ?? 0)
      const abz = (V[ib + 2] ?? 0) - (V[ia + 2] ?? 0)
      const acx = (V[ic] ?? 0) - (V[ia] ?? 0)
      const acy = (V[ic + 1] ?? 0) - (V[ia + 1] ?? 0)
      const acz = (V[ic + 2] ?? 0) - (V[ia + 2] ?? 0)
      const cx = aby * acz - abz * acy
      const cy = abz * acx - abx * acz
      const cz = abx * acy - aby * acx
      const area = Math.sqrt(cx * cx + cy * cy + cz * cz) / 2
      const mx = ((V[ia] ?? 0) + (V[ib] ?? 0) + (V[ic] ?? 0)) / 3
      const my = ((V[ia + 1] ?? 0) + (V[ib + 1] ?? 0) + (V[ic + 1] ?? 0)) / 3
      const mz = ((V[ia + 2] ?? 0) + (V[ib + 2] ?? 0) + (V[ic + 2] ?? 0)) / 3
      total += area * (1 + 5 * featScore(mx, my, mz))
      cumArea[t] = total
    }

    // Particle budget: surface samples + feature strokes + iris clusters.
    const irisN = Math.max(24, Math.floor(this.count * 0.015))
    const strokeN = Math.floor(this.count * 0.14)
    const meshN = Math.max(0, this.count - irisN * 2 - strokeN)

    // --- surface samples -------------------------------------------------
    for (let i = 0; i < meshN; i++) {
      const r = rand() * total
      let loI = 0
      let hiI = triCount - 1
      while (loI < hiI) {
        const mid = (loI + hiI) >> 1
        if ((cumArea[mid] ?? 0) < r) loI = mid + 1
        else hiI = mid
      }
      const ia = (T[loI * 3] ?? 0) * 3
      const ib = (T[loI * 3 + 1] ?? 0) * 3
      const ic = (T[loI * 3 + 2] ?? 0) * 3

      let u = rand()
      let v = rand()
      if (u + v > 1) {
        u = 1 - u
        v = 1 - v
      }
      const w = 1 - u - v
      let x = w * (V[ia] ?? 0) + u * (V[ib] ?? 0) + v * (V[ic] ?? 0)
      let y = w * (V[ia + 1] ?? 0) + u * (V[ib + 1] ?? 0) + v * (V[ic + 1] ?? 0)
      let z = w * (V[ia + 2] ?? 0) + u * (V[ib + 2] ?? 0) + v * (V[ic + 2] ?? 0)

      const abx = (V[ib] ?? 0) - (V[ia] ?? 0)
      const aby = (V[ib + 1] ?? 0) - (V[ia + 1] ?? 0)
      const abz = (V[ib + 2] ?? 0) - (V[ia + 2] ?? 0)
      const acx = (V[ic] ?? 0) - (V[ia] ?? 0)
      const acy = (V[ic + 1] ?? 0) - (V[ia + 1] ?? 0)
      const acz = (V[ic + 2] ?? 0) - (V[ia + 2] ?? 0)
      let nx = aby * acz - abz * acy
      let ny = abz * acx - abx * acz
      let nz = abx * acy - aby * acx
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1
      nx /= nl
      ny /= nl
      nz /= nl
      if (nz < 0) {
        nx = -nx
        ny = -ny
        nz = -nz
      }

      // Shell thickness + real 3D eye-socket depression.
      const shell = (rand() - 0.5) * 0.03
      const socket =
        gauss(x - eyeLC[0], y - eyeLC[1], z - eyeLC[2], 0.09) +
        gauss(x - eyeRC[0], y - eyeRC[1], z - eyeRC[2], 0.09)
      x += nx * shell
      y += ny * shell
      z += nz * shell - 0.06 * Math.min(1, socket)

      // Brightness: directional key light (form: forehead/cheekbone/nose-
      // flank gradients) + soft rim, dark sockets and mouth slit. Shading
      // does the realism; feature strokes only assist.
      const lambert = Math.max(0, nx * -0.38 + ny * 0.42 + nz * 0.82)
      const rim = Math.pow(1 - Math.abs(nz), 1.2)
      const eyeIn =
        gauss(x - eyeLC[0], y - eyeLC[1], z - eyeLC[2], 0.055) +
        gauss(x - eyeRC[0], y - eyeRC[1], z - eyeRC[2], 0.055)
      const mouthIn = gauss(x - mouthC[0], y - mouthC[1], z - mouthC[2], 0.045)
      const lipB =
        gauss(x - lipUp[0], y - lipUp[1], z - lipUp[2], 0.09) +
        gauss(x - lipLo[0], y - lipLo[1], z - lipLo[2], 0.09)
      const noseB = gauss(x - nose[0], y - nose[1], z - nose[2], 0.12)
      let b = 0.08 + 0.62 * lambert + 0.5 * rim + 0.22 * lipB + 0.24 * noseB
      b *= 1 - 0.85 * Math.min(1, eyeIn)
      b *= 1 - 0.55 * mouthIn
      b = Math.min(1.3, b + rand() * 0.05)

      store(i, x, y, z, nx, ny, nz, b)
    }

    // --- feature strokes -------------------------------------------------
    // Bright particle chains along landmark curves; they inherit muscle
    // weights from their position, with per-feature floors so brows/lids/
    // lips always follow their muscle fully.
    // Strokes are soft assists, not outlines: dimmed, fuzzed, brightness-
    // varied along their length, and tapered at the ends where flesh blends.
    type Stroke = {
      pts: readonly number[]
      share: number
      bright: number
      lift: number
      fuzz: number
      taper?: boolean
      boost?: (i: number) => void
    }
    const strokes: Stroke[] = [
      { pts: CURVES.lipsOuterTop, share: 0.13, bright: 0.78, lift: 0.008, fuzz: 0.011, taper: true, boost: (i) => (this.lipUpW[i] = Math.max(this.lipUpW[i] ?? 0, 1)) },
      { pts: CURVES.lipsOuterBottom, share: 0.13, bright: 0.78, lift: 0.008, fuzz: 0.011, taper: true, boost: (i) => (this.lipLoW[i] = Math.max(this.lipLoW[i] ?? 0, 1)) },
      { pts: CURVES.lipsInnerTop, share: 0.1, bright: 0.6, lift: 0.006, fuzz: 0.009, taper: true, boost: (i) => (this.lipUpW[i] = Math.max(this.lipUpW[i] ?? 0, 1)) },
      { pts: CURVES.lipsInnerBottom, share: 0.1, bright: 0.6, lift: 0.006, fuzz: 0.009, taper: true, boost: (i) => (this.lipLoW[i] = Math.max(this.lipLoW[i] ?? 0, 1)) },
      { pts: CURVES.eyeL, share: 0.09, bright: 0.66, lift: 0.008, fuzz: 0.008, boost: (i) => (this.lidLW[i] = 1) },
      { pts: CURVES.eyeR, share: 0.09, bright: 0.66, lift: 0.008, fuzz: 0.008, boost: (i) => (this.lidRW[i] = 1) },
      { pts: CURVES.browLLower, share: 0.055, bright: 0.82, lift: 0.01, fuzz: 0.016, taper: true, boost: (i) => (this.browLW[i] = 1) },
      { pts: CURVES.browLUpper, share: 0.055, bright: 0.62, lift: 0.01, fuzz: 0.018, taper: true, boost: (i) => (this.browLW[i] = 1) },
      { pts: CURVES.browRLower, share: 0.055, bright: 0.82, lift: 0.01, fuzz: 0.016, taper: true, boost: (i) => (this.browRW[i] = 1) },
      { pts: CURVES.browRUpper, share: 0.055, bright: 0.62, lift: 0.01, fuzz: 0.018, taper: true, boost: (i) => (this.browRW[i] = 1) },
      { pts: CURVES.noseRidge, share: 0.06, bright: 0.68, lift: 0.01, fuzz: 0.013, taper: true },
      { pts: CURVES.noseBase, share: 0.055, bright: 0.58, lift: 0.008, fuzz: 0.012, taper: true },
    ]
    let strokeI = meshN
    const strokeEnd = meshN + strokeN
    for (const s of strokes) {
      const quota = Math.min(strokeEnd - strokeI, Math.round(strokeN * s.share))
      const segs = s.pts.length - 1
      for (let k = 0; k < quota; k++) {
        const u = (k + rand() * 0.8) / quota
        const f = Math.min(segs - 1e-4, u * segs)
        const si = Math.floor(f)
        const ft = f - si
        const a = lm(s.pts[si] ?? 0)
        const bpt = lm(s.pts[si + 1] ?? 0)
        const x = a[0] + (bpt[0] - a[0]) * ft + (rand() - 0.5) * s.fuzz
        const y = a[1] + (bpt[1] - a[1]) * ft + (rand() - 0.5) * s.fuzz
        const z = a[2] + (bpt[2] - a[2]) * ft + s.lift + rand() * 0.006
        const i = strokeI++
        const along = 0.8 + 0.2 * Math.sin(u * 9 + k)
        const taper = s.taper ? 0.5 + 0.5 * Math.sin(Math.PI * u) : 1
        store(i, x, y, z, 0, 0, 1, s.bright * along * taper + rand() * 0.08)
        s.boost?.(i)
      }
    }

    // --- iris clusters ---------------------------------------------------
    // Soft round iris + a small off-center catchlight (the realism tell).
    for (let k = strokeI; k < this.count; k++) {
      const left = k - strokeI < Math.floor((this.count - strokeI) / 2)
      const c = left ? eyeLC : eyeRC
      const spec = rand() < 0.18
      const ang = rand() * TWO_PI
      const rad = Math.sqrt(rand()) * (spec ? 0.009 : 0.033)
      const x = c[0] + Math.cos(ang) * rad + (spec ? -0.011 : 0)
      const y = c[1] + Math.sin(ang) * rad * 0.85 + (spec ? 0.011 : 0)
      const z = c[2] + 0.024 + rand() * 0.01
      store(k, x, y, z, 0, 0, 1, spec ? 1.3 : 0.75 + rand() * 0.25)
      // Irises belong to the lids' muscle only.
      this.jawW[k] = 0
      this.lipUpW[k] = 0
      this.lipLoW[k] = 0
      this.cornerLW[k] = 0
      this.cornerRW[k] = 0
      this.browLW[k] = 0
      this.browRW[k] = 0
      this.cheekW[k] = 0
      this.lidLW[k] = left ? 1 : 0
      this.lidRW[k] = left ? 0 : 1
    }

    // Continuous band coordinate by height (bass at the jaw, treble at top).
    let yMin = Infinity
    let yMax = -Infinity
    for (let i = 0; i < this.count; i++) {
      const y = this.homes[i * 3 + 1] ?? 0
      if (y < yMin) yMin = y
      if (y > yMax) yMax = y
    }
    const ySpan = yMax - yMin || 1
    for (let i = 0; i < this.count; i++) {
      const y = this.homes[i * 3 + 1] ?? 0
      this.bandF[i] = Math.min(BAND_COUNT - 1.001, ((y - yMin) / ySpan) * (BAND_COUNT - 1))
    }
  }

  init(container: HTMLElement): void {
    if (this.renderer) return

    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    if (this.background) {
      renderer.setClearColor(new THREE.Color(this.background), 1)
    } else {
      renderer.setClearColor(0x000000, 0)
    }

    const w = container.clientWidth || 480
    const h = container.clientHeight || 360
    renderer.setSize(w, h)
    container.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    const camera = new THREE.PerspectiveCamera(38, w / h, 0.1, 100)
    camera.position.set(0, 0.02, 3.4)
    camera.lookAt(0, 0, 0)

    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3))
    geometry.setAttribute('color', new THREE.BufferAttribute(this.colors, 3))

    // Soft radial sprite so points glow instead of rendering as squares.
    const spriteCanvas = document.createElement('canvas')
    spriteCanvas.width = 64
    spriteCanvas.height = 64
    const ctx = spriteCanvas.getContext('2d')
    let texture: THREE.CanvasTexture | null = null
    if (ctx) {
      const grad = ctx.createRadialGradient(32, 32, 0, 32, 32, 32)
      grad.addColorStop(0, 'rgba(255,255,255,1)')
      grad.addColorStop(0.35, 'rgba(255,255,255,0.7)')
      grad.addColorStop(1, 'rgba(255,255,255,0)')
      ctx.fillStyle = grad
      ctx.fillRect(0, 0, 64, 64)
      texture = new THREE.CanvasTexture(spriteCanvas)
    }

    const material = new THREE.PointsMaterial({
      color: new THREE.Color(this.color),
      size: this.size,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexColors: true,
    })
    if (texture) material.map = texture

    const points = new THREE.Points(geometry, material)
    points.frustumCulled = false
    scene.add(points)

    this.renderer = renderer
    this.scene = scene
    this.camera = camera
    this.points = points
    this.geometry = geometry
    this.material = material
    this.texture = texture

    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => {
        const cw = container.clientWidth
        const ch = container.clientHeight
        if (cw > 0 && ch > 0) this.resize(cw, ch)
      })
      this.observer.observe(container)
    }
  }

  resize(width: number, height: number): void {
    if (!this.renderer || !this.camera) return
    if (width <= 0 || height <= 0) return
    this.renderer.setSize(width, height)
    this.camera.aspect = width / height
    this.camera.updateProjectionMatrix()
  }

  onFrame(frame: LipSyncFrame): void {
    const renderer = this.renderer
    const scene = this.scene
    const camera = this.camera
    const points = this.points
    const geometry = this.geometry
    if (!renderer || !scene || !camera || !points || !geometry) return

    const t = frame.t
    let dt = t - this.lastT
    if (!(dt > 0) || dt > 0.25) dt = 1 / 60
    this.lastT = t

    // --- eased state weights ---------------------------------------------
    const weights = this.weights
    const active = STATE_INDEX[frame.state]
    const kState = 1 - Math.exp(-dt * 6)
    for (let s = 0; s < 4; s++) {
      const w = weights[s] ?? 0
      weights[s] = w + ((s === active ? 1 : 0) - w) * kState
    }
    const wIdle = weights[0] ?? 0
    const wListen = weights[1] ?? 0
    const wThink = weights[2] ?? 0
    const wSpeak = weights[3] ?? 0

    // --- smoothed bands ---------------------------------------------------
    const bands = frame.bands
    const sBands = this.smoothBands
    const kBand = 1 - Math.exp(-dt * 20)
    for (let b = 0; b < BAND_COUNT; b++) {
      const v = bands[b] ?? 0
      const cur = sBands[b] ?? 0
      sBands[b] = cur + (v - cur) * kBand
    }

    const amp = frame.amplitude

    // --- muscle channels --------------------------------------------------
    const jawOpen = Math.min(1, amp * 1.5) * (0.1 + 0.9 * wSpeak)
    const jawAngle = jawOpen * 0.38
    const smile = Math.max(0, 0.1 * wSpeak + 0.18 * wListen + 0.04 * Math.sin(t * 0.21) * wIdle)
    const browRaiseL = 0.35 * wListen + 0.05 * Math.sin(t * 0.4) * wIdle
    const browRaiseR = 0.35 * wListen + 0.05 * Math.sin(t * 0.4 + 1.7) * wIdle
    const browFurrow = 0.55 * wThink
    const cheekLift = smile * 0.6
    const bp = (t + 0.9) % 3.8
    const blink = bp > 3.6 ? 1 - Math.abs((bp - 3.6) / 0.1 - 1) : 0

    // --- head motion (parallax sells the 3D; no turntable) ----------------
    points.rotation.y =
      0.12 * Math.sin(t * 0.31) * wIdle + wThink * (0.16 + 0.05 * Math.sin(t * 0.45))
    points.rotation.x =
      0.035 * Math.sin(t * 0.47) * wIdle - 0.05 * wListen - 0.07 * wThink + amp * 0.03 * wSpeak
    points.rotation.z = 0.05 * wListen + 0.04 * Math.sin(t * 0.31) * wThink
    points.scale.setScalar(1 + amp * 0.015 * wSpeak)

    // --- per-particle -----------------------------------------------------
    const n = this.count
    const homes = this.homes
    const normals = this.normals
    const bandF = this.bandF
    const nzDamp = this.nzDamp
    const detune = this.detune
    const jawWArr = this.jawW
    const lipUpArr = this.lipUpW
    const lipLoArr = this.lipLoW
    const cornerLArr = this.cornerLW
    const cornerRArr = this.cornerRW
    const browLArr = this.browLW
    const browRArr = this.browRW
    const lidLArr = this.lidLW
    const lidRArr = this.lidRW
    const cheekArr = this.cheekW
    const pos = this.positions

    const bandGain = 0.012 + 0.04 * wSpeak + 0.014 * wThink
    const shimmerGain = 0.011 * wIdle + 0.007 * wThink
    const rippleGain = 0.016 * wListen
    const eyeLCy = this.eyeLC[1]
    const eyeRCy = this.eyeRC[1]
    const pivotY = this.jawPivotY
    const pivotZ = this.jawPivotZ
    const browLDy = browRaiseL * 0.06 - browFurrow * 0.045
    const browRDy = browRaiseR * 0.06 - browFurrow * 0.045

    for (let i = 0; i < n; i++) {
      const i3 = i * 3
      const hx = homes[i3] ?? 0
      const hy = homes[i3 + 1] ?? 0
      const hz = homes[i3 + 2] ?? 0

      // Continuous band energy — neighbors always get near-equal force.
      const bf = bandF[i] ?? 0
      const b0 = bf | 0
      const bfr = bf - b0
      const energy = (sBands[b0] ?? 0) * (1 - bfr) + (sBands[b0 + 1] ?? 0) * bfr

      // Spatially coherent ambient waves (skin, not twinkle), damped at the
      // silhouette so the outline never tears.
      const d =
        (energy * bandGain +
          shimmerGain * Math.sin(t * 1.6 + hx * 2.8 + hy * 2.2 + (detune[i] ?? 0)) +
          rippleGain * Math.sin(t * 4.0 - hy * 3.0)) *
        (nzDamp[i] ?? 1)

      let px = hx + (normals[i3] ?? 0) * d
      let py = hy + (normals[i3 + 1] ?? 0) * d
      let pz = hz + (normals[i3 + 2] ?? 0) * d

      // Brows (per side): raise / furrow, furrow pulls inward.
      const bl = browLArr[i] ?? 0
      const br = browRArr[i] ?? 0
      if (bl > 0) {
        py += browLDy * bl
        px -= Math.sign(hx) * browFurrow * 0.03 * bl
      }
      if (br > 0) {
        py += browRDy * br
        px -= Math.sign(hx) * browFurrow * 0.03 * br
      }

      // Mouth corners + cheek lift (smile bulges the cheek forward — 3D).
      const cl = cornerLArr[i] ?? 0
      const cr = cornerRArr[i] ?? 0
      if (cl > 0) {
        px += Math.sign(hx) * smile * 0.05 * cl
        py += smile * 0.06 * cl
      }
      if (cr > 0) {
        px += Math.sign(hx) * smile * 0.05 * cr
        py += smile * 0.06 * cr
      }
      const ck = cheekArr[i] ?? 0
      if (ck > 0) {
        py += cheekLift * 0.03 * ck
        pz += cheekLift * 0.02 * ck
      }

      // Lips: upper lifts slightly, lower drops extra — a readable aperture.
      const lu = lipUpArr[i] ?? 0
      if (lu > 0) py += jawAngle * 0.05 * lu
      const ll = lipLoArr[i] ?? 0
      if (ll > 0) py -= jawAngle * 0.09 * ll

      // Blink: lids and iris close toward the lid line.
      if (blink > 0) {
        const ldl = lidLArr[i] ?? 0
        if (ldl > 0) py += (eyeLCy - py) * 0.78 * blink * ldl
        const ldr = lidRArr[i] ?? 0
        if (ldr > 0) py += (eyeRCy - py) * 0.78 * blink * ldr
      }

      // Jaw: hinge rotation around the ear axis.
      const jw = jawWArr[i] ?? 0
      if (jw > 0 && jawAngle > 0.001) {
        const a = jawAngle * jw
        const ca = Math.cos(a)
        const sa = Math.sin(a)
        const ry = py - pivotY
        const rz = pz - pivotZ
        py = pivotY + ry * ca - rz * sa * 0.6
        pz = pivotZ + ry * sa + rz * ca
      }

      pos[i3] = px
      pos[i3 + 1] = py
      pos[i3 + 2] = pz
    }

    const attr = geometry.getAttribute('position') as THREE.BufferAttribute
    attr.needsUpdate = true

    renderer.render(scene, camera)
  }

  dispose(): void {
    this.observer?.disconnect()
    this.observer = null
    this.geometry?.dispose()
    this.geometry = null
    this.texture?.dispose()
    this.texture = null
    this.material?.dispose()
    this.material = null
    const canvas = this.renderer?.domElement
    this.renderer?.dispose()
    canvas?.parentNode?.removeChild(canvas)
    this.renderer = null
    this.scene = null
    this.camera = null
    this.points = null
  }
}
