import * as THREE from 'three'
import type { AvatarState, LipSyncFrame, VoxheadRenderer } from '../types'
import { FACE_TRIS, FACE_VERTS, LM, lm } from './facemesh'

/**
 * WebGL particle-cloud face. three.js is an optional peer dependency —
 * it may be imported in this module only, never in core.
 *
 * Particle homes are sampled on MediaPipe's canonical face model (see
 * facemesh.ts — real human face geometry, Apache-2.0), so the cloud reads
 * unmistakably as a face: lips, nose, eye sockets, brow ridges. On top sits
 * a small procedural expression rig (jaw hinge, smile corners, brows, blinks)
 * driven by LipSyncFrame state + amplitude. All animation derives from
 * `frame.t`; sampling uses a seeded PRNG, so the cloud is deterministic.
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
  private readonly phase: Float32Array
  private readonly bandIdx: Uint8Array
  // Expression-region weights per particle.
  private readonly jawW: Float32Array
  private readonly lipUpW: Float32Array
  private readonly cornerW: Float32Array
  private readonly browW: Float32Array
  private readonly eyeLW: Float32Array
  private readonly eyeRW: Float32Array

  // Feature anchors (from landmarks).
  private readonly eyeLC: [number, number, number]
  private readonly eyeRC: [number, number, number]
  private readonly jawPivotY: number
  private readonly jawPivotZ: number

  /** Static per-particle brightness (rim-light + feature glow), baked once. */
  private readonly colors: Float32Array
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
    this.phase = new Float32Array(n)
    this.bandIdx = new Uint8Array(n)
    this.jawW = new Float32Array(n)
    this.lipUpW = new Float32Array(n)
    this.cornerW = new Float32Array(n)
    this.browW = new Float32Array(n)
    this.eyeLW = new Float32Array(n)
    this.eyeRW = new Float32Array(n)
    this.colors = new Float32Array(n * 3)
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

  /**
   * Sample particle homes on the canonical face mesh: area-weighted triangle
   * pick + uniform barycentric point, jittered slightly along the face normal
   * for shell thickness. Region weights come from landmark-anchored gaussians
   * and a chin-ramp for the jaw.
   */
  private buildFace(): void {
    const rand = mulberry32(0xface5)
    const triCount = FACE_TRIS.length / 3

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

    // Feature score: how "interesting" a point is (lips/eyes/brows/nose).
    // Used to oversample feature triangles and to add a glow bonus.
    const featScore = (x: number, y: number, z: number): number =>
      Math.min(
        1,
        gauss(x - lipUp[0], y - lipUp[1], z - lipUp[2], 0.12) +
          gauss(x - lipLo[0], y - lipLo[1], z - lipLo[2], 0.12) +
          gauss(x - cornerL[0], y - cornerL[1], z - cornerL[2], 0.08) +
          gauss(x - cornerR[0], y - cornerR[1], z - cornerR[2], 0.08) +
          gauss(x - this.eyeLC[0], y - this.eyeLC[1], z - this.eyeLC[2], 0.11) +
          gauss(x - this.eyeRC[0], y - this.eyeRC[1], z - this.eyeRC[2], 0.11) +
          gauss(x - browL[0], y - browL[1], z - browL[2], 0.11) +
          gauss(x - browR[0], y - browR[1], z - browR[2], 0.11) +
          gauss(x - nose[0], y - nose[1], z - nose[2], 0.14),
      )

    // Cumulative triangle weights: area x (1 + 5·feature) — features get
    // several times the particle density of cheeks/forehead.
    const cumArea = new Float64Array(triCount)
    let total = 0
    for (let t = 0; t < triCount; t++) {
      const ia = (FACE_TRIS[t * 3] ?? 0) * 3
      const ib = (FACE_TRIS[t * 3 + 1] ?? 0) * 3
      const ic = (FACE_TRIS[t * 3 + 2] ?? 0) * 3
      const abx = (FACE_VERTS[ib] ?? 0) - (FACE_VERTS[ia] ?? 0)
      const aby = (FACE_VERTS[ib + 1] ?? 0) - (FACE_VERTS[ia + 1] ?? 0)
      const abz = (FACE_VERTS[ib + 2] ?? 0) - (FACE_VERTS[ia + 2] ?? 0)
      const acx = (FACE_VERTS[ic] ?? 0) - (FACE_VERTS[ia] ?? 0)
      const acy = (FACE_VERTS[ic + 1] ?? 0) - (FACE_VERTS[ia + 1] ?? 0)
      const acz = (FACE_VERTS[ic + 2] ?? 0) - (FACE_VERTS[ia + 2] ?? 0)
      const cx = aby * acz - abz * acy
      const cy = abz * acx - abx * acz
      const cz = abx * acy - aby * acx
      const area = Math.sqrt(cx * cx + cy * cy + cz * cz) / 2
      const mx = ((FACE_VERTS[ia] ?? 0) + (FACE_VERTS[ib] ?? 0) + (FACE_VERTS[ic] ?? 0)) / 3
      const my =
        ((FACE_VERTS[ia + 1] ?? 0) + (FACE_VERTS[ib + 1] ?? 0) + (FACE_VERTS[ic + 1] ?? 0)) / 3
      const mz =
        ((FACE_VERTS[ia + 2] ?? 0) + (FACE_VERTS[ib + 2] ?? 0) + (FACE_VERTS[ic + 2] ?? 0)) / 3
      total += area * (1 + 5 * featScore(mx, my, mz))
      cumArea[t] = total
    }

    // Reserve a small quota for explicit iris clusters — the eyes are what
    // makes the cloud read as a face at a glance.
    const irisN = Math.max(24, Math.floor(this.count * 0.015))
    const mainCount = Math.max(0, this.count - irisN * 2)

    let yMin = Infinity
    let yMax = -Infinity
    for (let i = 0; i < mainCount; i++) {
      // Area-weighted triangle pick (binary search in cumulative areas).
      const r = rand() * total
      let lo = 0
      let hi = triCount - 1
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if ((cumArea[mid] ?? 0) < r) lo = mid + 1
        else hi = mid
      }
      const ia = (FACE_TRIS[lo * 3] ?? 0) * 3
      const ib = (FACE_TRIS[lo * 3 + 1] ?? 0) * 3
      const ic = (FACE_TRIS[lo * 3 + 2] ?? 0) * 3

      // Uniform barycentric coordinates.
      let u = rand()
      let v = rand()
      if (u + v > 1) {
        u = 1 - u
        v = 1 - v
      }
      const w = 1 - u - v
      let x = w * (FACE_VERTS[ia] ?? 0) + u * (FACE_VERTS[ib] ?? 0) + v * (FACE_VERTS[ic] ?? 0)
      let y =
        w * (FACE_VERTS[ia + 1] ?? 0) + u * (FACE_VERTS[ib + 1] ?? 0) + v * (FACE_VERTS[ic + 1] ?? 0)
      let z =
        w * (FACE_VERTS[ia + 2] ?? 0) + u * (FACE_VERTS[ib + 2] ?? 0) + v * (FACE_VERTS[ic + 2] ?? 0)

      // Face normal of the picked triangle.
      const abx = (FACE_VERTS[ib] ?? 0) - (FACE_VERTS[ia] ?? 0)
      const aby = (FACE_VERTS[ib + 1] ?? 0) - (FACE_VERTS[ia + 1] ?? 0)
      const abz = (FACE_VERTS[ib + 2] ?? 0) - (FACE_VERTS[ia + 2] ?? 0)
      const acx = (FACE_VERTS[ic] ?? 0) - (FACE_VERTS[ia] ?? 0)
      const acy = (FACE_VERTS[ic + 1] ?? 0) - (FACE_VERTS[ia + 1] ?? 0)
      const acz = (FACE_VERTS[ic + 2] ?? 0) - (FACE_VERTS[ia + 2] ?? 0)
      let nx = aby * acz - abz * acy
      let ny = abz * acx - abx * acz
      let nz = abx * acy - aby * acx
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1
      nx /= nl
      ny /= nl
      nz /= nl
      if (nz < 0) {
        // Faces point outward (+z is toward the viewer for the front shell).
        nx = -nx
        ny = -ny
        nz = -nz
      }

      // Slight shell thickness so the cloud has depth, not a paper surface.
      const shell = (rand() - 0.5) * 0.03
      x += nx * shell
      y += ny * shell
      z += nz * shell

      const i3 = i * 3
      this.homes[i3] = x
      this.homes[i3 + 1] = y
      this.homes[i3 + 2] = z
      this.normals[i3] = nx
      this.normals[i3 + 1] = ny
      this.normals[i3 + 2] = nz
      this.phase[i] = rand() * TWO_PI

      // Rim-light brightness: surfaces curving away from the camera glow;
      // flat cheeks/forehead stay dim. On top: eyes and the mouth slit are
      // DARK holes wrapped in bright rings, brows/lips/nose get a glow boost.
      // Baked as a grayscale vertex color (material color multiplies it).
      const rim = Math.pow(1 - Math.abs(nz), 0.85)
      const eyeLIn = gauss(x - this.eyeLC[0], y - this.eyeLC[1], z - this.eyeLC[2], 0.055)
      const eyeRIn = gauss(x - this.eyeRC[0], y - this.eyeRC[1], z - this.eyeRC[2], 0.055)
      const mouthIn = gauss(x - mouthC[0], y - mouthC[1], z - mouthC[2], 0.045)
      const browB =
        gauss(x - browL[0], y - browL[1], z - browL[2], 0.1) +
        gauss(x - browR[0], y - browR[1], z - browR[2], 0.1)
      const lipB =
        gauss(x - lipUp[0], y - lipUp[1], z - lipUp[2], 0.09) +
        gauss(x - lipLo[0], y - lipLo[1], z - lipLo[2], 0.09)
      const noseB = gauss(x - nose[0], y - nose[1], z - nose[2], 0.12)
      let b = 0.12 + 1.3 * rim + 0.5 * browB + 0.5 * lipB + 0.4 * noseB
      b *= 1 - 0.85 * Math.min(1, eyeLIn + eyeRIn) // dark sockets make the iris pop
      b *= 1 - 0.55 * mouthIn // mouth slit shadow
      b = Math.min(1.4, b + rand() * 0.06)
      this.colors[i3] = b
      this.colors[i3 + 1] = b
      this.colors[i3 + 2] = b

      // --- expression-region weights -----------------------------------
      // Jaw: ramp from just above the upper lip down to the chin.
      const jaw = Math.min(1, Math.max(0, (lipTop + 0.04 - y) / (lipTop + 0.04 - (chinY + 0.05))))
      this.jawW[i] = jaw * jaw * (3 - 2 * jaw) // smoothstep
      this.lipUpW[i] = gauss(x - lipUp[0], y - lipUp[1], z - lipUp[2], 0.09)
      this.cornerW[i] =
        gauss(x - cornerL[0], y - cornerL[1], z - cornerL[2], 0.07) +
        gauss(x - cornerR[0], y - cornerR[1], z - cornerR[2], 0.07)
      this.browW[i] =
        gauss(x - browL[0], y - browL[1], z - browL[2], 0.1) +
        gauss(x - browR[0], y - browR[1], z - browR[2], 0.1)
      this.eyeLW[i] = gauss(x - this.eyeLC[0], y - this.eyeLC[1], z - this.eyeLC[2], 0.1)
      this.eyeRW[i] = gauss(x - this.eyeRC[0], y - this.eyeRC[1], z - this.eyeRC[2], 0.1)

      if (y < yMin) yMin = y
      if (y > yMax) yMax = y
    }

    // Iris clusters: dense bright disks slightly proud of the lid surface.
    for (let k = 0; k < irisN * 2; k++) {
      const i = mainCount + k
      const i3 = i * 3
      const c = k < irisN ? this.eyeLC : this.eyeRC
      const ang = rand() * TWO_PI
      const rad = Math.sqrt(rand()) * 0.042
      const x = c[0] + Math.cos(ang) * rad
      const y = c[1] + Math.sin(ang) * rad * 0.8
      const z = c[2] + 0.03 + rand() * 0.012
      this.homes[i3] = x
      this.homes[i3 + 1] = y
      this.homes[i3 + 2] = z
      this.normals[i3] = 0
      this.normals[i3 + 1] = 0
      this.normals[i3 + 2] = 1
      this.phase[i] = rand() * TWO_PI
      this.jawW[i] = 0
      this.lipUpW[i] = 0
      this.cornerW[i] = 0
      this.browW[i] = 0
      this.eyeLW[i] = k < irisN ? 1 : 0
      this.eyeRW[i] = k < irisN ? 0 : 1
      const b = 1.0 + rand() * 0.3
      this.colors[i3] = b
      this.colors[i3 + 1] = b
      this.colors[i3 + 2] = b
    }

    const ySpan = yMax - yMin || 1
    for (let i = 0; i < this.count; i++) {
      const y = this.homes[i * 3 + 1] ?? 0
      const b = Math.floor(((y - yMin) / ySpan) * BAND_COUNT)
      this.bandIdx[i] = b < 0 ? 0 : b >= BAND_COUNT ? BAND_COUNT - 1 : b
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
    if (!(dt > 0) || dt > 0.25) dt = 1 / 60 // first frame / source restart / tab jank
    this.lastT = t

    // --- eased state weights (no popping) -------------------------------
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

    // --- smoothed bands --------------------------------------------------
    const bands = frame.bands
    const sBands = this.smoothBands
    const kBand = 1 - Math.exp(-dt * 20)
    for (let b = 0; b < BAND_COUNT; b++) {
      const v = bands[b] ?? 0
      const cur = sBands[b] ?? 0
      sBands[b] = cur + (v - cur) * kBand
    }

    const amp = frame.amplitude

    // --- expression channels ---------------------------------------------
    // Jaw hinge angle (radians) — the main speech visual.
    const jawOpen = Math.min(1, amp * 1.5) * (0.1 + 0.9 * wSpeak)
    const jawAngle = jawOpen * 0.32
    const smile = 0.12 * wSpeak + 0.16 * wListen
    const browLift = 0.35 * wListen + 0.06 * Math.sin(t * 0.4) * wIdle
    const browFurrow = 0.55 * wThink
    // Deterministic blink: quick triangular close/open every ~3.8 s.
    const bp = (t + 0.9) % 3.8
    const blink =
      bp > 3.6 ? 1 - Math.abs((bp - 3.6) / 0.1 - 1) : 0

    // --- head motion (no turntable — a face should face you) -------------
    points.rotation.y =
      0.09 * Math.sin(t * 0.33) * wIdle + wThink * (0.16 + 0.05 * Math.sin(t * 0.45))
    points.rotation.x =
      0.03 * Math.sin(t * 0.5) * wIdle -
      0.05 * wListen -
      0.07 * wThink +
      amp * 0.03 * wSpeak
    points.rotation.z = 0.05 * wListen + 0.04 * Math.sin(t * 0.31) * wThink
    points.scale.setScalar(1 + amp * 0.015 * wSpeak)

    // --- per-particle -----------------------------------------------------
    const n = this.count
    const homes = this.homes
    const normals = this.normals
    const phase = this.phase
    const bandIdx = this.bandIdx
    const jawWArr = this.jawW
    const lipUpArr = this.lipUpW
    const cornerArr = this.cornerW
    const browArr = this.browW
    const eyeLArr = this.eyeLW
    const eyeRArr = this.eyeRW
    const pos = this.positions

    const bandGain = 0.015 + 0.05 * wSpeak + 0.02 * wThink
    const shimmerGain = 0.01 * wIdle + 0.006 * wThink
    const rippleGain = 0.018 * wListen
    const browDy = browLift * 0.07 - browFurrow * 0.045
    const eyeLCy = this.eyeLC[1]
    const eyeRCy = this.eyeRC[1]
    const pivotY = this.jawPivotY
    const pivotZ = this.jawPivotZ

    for (let i = 0; i < n; i++) {
      const i3 = i * 3
      const hx = homes[i3] ?? 0
      const hy = homes[i3 + 1] ?? 0
      const hz = homes[i3 + 2] ?? 0
      const ph = phase[i] ?? 0
      const band = sBands[bandIdx[i] ?? 0] ?? 0

      // Texture: band energy + gentle shimmer along the outward normal.
      const d =
        band * bandGain +
        shimmerGain * Math.sin(t * 1.7 + ph) +
        rippleGain * Math.sin(t * 4.0 - (hy + 0.9) * 3.0)

      let px = hx + (normals[i3] ?? 0) * d
      let py = hy + (normals[i3 + 1] ?? 0) * d
      let pz = hz + (normals[i3 + 2] ?? 0) * d

      // Brows: raise / furrow (furrow also pulls inward).
      const bw = browArr[i] ?? 0
      if (bw > 0) {
        py += browDy * bw
        px -= Math.sign(hx) * browFurrow * 0.03 * bw
      }

      // Smile: mouth corners out and up.
      const cw = cornerArr[i] ?? 0
      if (cw > 0) {
        px += Math.sign(hx) * smile * 0.05 * cw
        py += smile * 0.06 * cw
      }

      // Upper lip lifts slightly as the jaw opens.
      const lu = lipUpArr[i] ?? 0
      if (lu > 0) py += jawAngle * 0.06 * lu

      // Blink: squeeze eye-region particles toward the lid line.
      if (blink > 0) {
        const elw = eyeLArr[i] ?? 0
        if (elw > 0) py = py + (eyeLCy - py) * 0.75 * blink * elw
        const erw = eyeRArr[i] ?? 0
        if (erw > 0) py = py + (eyeRCy - py) * 0.75 * blink * erw
      }

      // Jaw: hinge rotation around the ear axis, weighted per particle.
      const jw = jawWArr[i] ?? 0
      if (jw > 0 && jawAngle > 0.001) {
        const a = jawAngle * jw
        const ca = Math.cos(a)
        const sa = Math.sin(a)
        const ry = py - pivotY
        const rz = pz - pivotZ
        py = pivotY + ry * ca - rz * sa * 0.6 // damp z-coupling a little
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
