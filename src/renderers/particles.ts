import * as THREE from 'three'
import type { AvatarState, LipSyncFrame, VoxheadRenderer } from '../types'

/**
 * WebGL particle-cloud head. three.js is an optional peer dependency —
 * it may be imported in this module only, never in core.
 *
 * All animation is driven by `frame.t`; home positions are generated with a
 * seeded PRNG so the cloud is fully deterministic frame-to-frame.
 */
export interface ParticlesRendererOptions {
  /** Particle count. Default 3500. */
  count?: number
  /** Particle color (any CSS color three accepts). Default '#4ade80'. */
  color?: string
  /** Particle size in world units. Default 0.05. */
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
/** Base yaw so the head sits in a 3/4 view for a camera on +z. */
const BASE_YAW = -0.45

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

export class ParticlesRenderer implements VoxheadRenderer {
  private readonly count: number
  private readonly color: string
  private readonly size: number
  private readonly background: string | null

  // Precomputed, immutable after construction.
  private readonly homes: Float32Array
  private readonly normals: Float32Array
  private readonly jitter: Float32Array
  private readonly phase: Float32Array
  private readonly mouthW: Float32Array
  private readonly bandIdx: Uint8Array

  // Per-frame scratch state (no per-frame allocations).
  private readonly positions: Float32Array
  private readonly smoothBands = new Float32Array(BAND_COUNT)
  private readonly weights = new Float32Array(4) // idle, listening, thinking, speaking
  private lastT = -1
  private idleYaw = 0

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
    this.count = Math.max(1, Math.floor(opts.count ?? 3500))
    this.color = opts.color ?? '#4ade80'
    this.size = opts.size ?? 0.05
    this.background = opts.background ?? null
    this.weights[0] = 1 // start fully idle

    const n = this.count
    this.homes = new Float32Array(n * 3)
    this.normals = new Float32Array(n * 3)
    this.jitter = new Float32Array(n * 3)
    this.phase = new Float32Array(n)
    this.mouthW = new Float32Array(n)
    this.bandIdx = new Uint8Array(n)
    this.positions = new Float32Array(n * 3)
    this.buildHead()
    this.positions.set(this.homes)
  }

  /**
   * Head silhouette: an ellipsoid skull plus a smaller lower-front jaw/chin
   * ellipsoid. Particles sit on slightly jittered shells; each stores its
   * outward normal, a deterministic scatter direction, an animation phase,
   * a gaussian "mouth" weight, and an FFT band assigned by height (bass at
   * the jaw, treble at the crown).
   */
  private buildHead(): void {
    const rand = mulberry32(0x51e5)
    const n = this.count
    const skullCount = Math.floor(n * 0.78)

    // center x/y/z, radii x/y/z
    const skull = [0, 0.28, 0, 0.72, 0.86, 0.8] as const
    const jaw = [0, -0.52, 0.3, 0.44, 0.46, 0.5] as const
    const mouthX = 0
    const mouthY = -0.42
    const mouthZ = 0.66
    const mouthSigma2 = 2 * 0.3 * 0.3

    let yMin = Infinity
    let yMax = -Infinity
    for (let i = 0; i < n; i++) {
      const e = i < skullCount ? skull : jaw
      // Uniform direction on the unit sphere.
      const u = rand() * 2 - 1
      const a = rand() * TWO_PI
      const s = Math.sqrt(Math.max(0, 1 - u * u))
      const dx = s * Math.cos(a)
      const dy = u
      const dz = s * Math.sin(a)
      const shell = 0.88 + rand() * 0.14

      const x = e[0] + dx * e[3] * shell
      const y = e[1] + dy * e[4] * shell
      const z = e[2] + dz * e[5] * shell
      const i3 = i * 3
      this.homes[i3] = x
      this.homes[i3 + 1] = y
      this.homes[i3 + 2] = z

      // Stylized outward normal: radial from the ellipsoid center.
      const ox = x - e[0]
      const oy = y - e[1]
      const oz = z - e[2]
      const ol = Math.sqrt(ox * ox + oy * oy + oz * oz) || 1
      this.normals[i3] = ox / ol
      this.normals[i3 + 1] = oy / ol
      this.normals[i3 + 2] = oz / ol

      // Deterministic scatter direction (unit-ish vector).
      const jx = rand() * 2 - 1
      const jy = rand() * 2 - 1
      const jz = rand() * 2 - 1
      const jl = Math.sqrt(jx * jx + jy * jy + jz * jz) || 1
      this.jitter[i3] = jx / jl
      this.jitter[i3 + 1] = jy / jl
      this.jitter[i3 + 2] = jz / jl

      this.phase[i] = rand() * TWO_PI

      const mx = x - mouthX
      const my = y - mouthY
      const mz = z - mouthZ
      const mw = Math.exp(-(mx * mx + my * my + mz * mz) / mouthSigma2)
      this.mouthW[i] = mw < 0.02 ? 0 : mw

      if (y < yMin) yMin = y
      if (y > yMax) yMax = y
    }

    const ySpan = yMax - yMin || 1
    for (let i = 0; i < n; i++) {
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
    const camera = new THREE.PerspectiveCamera(40, w / h, 0.1, 100)
    camera.position.set(0, 0.15, 3.6)
    camera.lookAt(0, 0.05, 0)

    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3))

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
      opacity: 0.85,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    })
    if (texture) material.map = texture

    const points = new THREE.Points(geometry, material)
    points.frustumCulled = false
    points.rotation.y = BASE_YAW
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

    // --- group motion ----------------------------------------------------
    // Idle: slow turntable. Leaving idle, the yaw relaxes back to facing
    // front (nearest full turn) so the head never speaks over its shoulder.
    this.idleYaw += dt * 0.25 * wIdle
    if (wIdle < 0.98) {
      const home = Math.round(this.idleYaw / TWO_PI) * TWO_PI
      this.idleYaw += (home - this.idleYaw) * (1 - Math.exp(-dt * 1.8)) * (1 - wIdle)
    }
    points.rotation.y = BASE_YAW + this.idleYaw
    points.rotation.x =
      wIdle * 0.03 * Math.sin(t * 0.45) + // gentle idle nod
      wListen * -0.06 + // attentive forward tilt
      wThink * 0.05 * Math.sin(t * 0.27)
    points.rotation.z = wThink * 0.06 * Math.sin(t * 0.35)
    points.scale.setScalar(1 + amp * (0.02 + 0.05 * wSpeak)) // global pulse

    // --- per-particle displacement --------------------------------------
    const n = this.count
    const homes = this.homes
    const normals = this.normals
    const jitter = this.jitter
    const phase = this.phase
    const mouthWArr = this.mouthW
    const bandIdx = this.bandIdx
    const pos = this.positions

    const bandGain = 0.06 + 0.34 * wSpeak + 0.1 * wThink + 0.05 * wListen
    const mouthGain = amp * (0.18 + 0.65 * wSpeak)
    const scatterGain = mouthGain * 0.9 * wSpeak
    const shimmerGain = wIdle * 0.022
    const rippleGain = wListen * 0.04
    const swirlGain = wThink * 0.3
    const pulse = amp * 0.05

    for (let i = 0; i < n; i++) {
      const i3 = i * 3
      const hx = homes[i3] ?? 0
      const hy = homes[i3 + 1] ?? 0
      const hz = homes[i3 + 2] ?? 0
      const ph = phase[i] ?? 0
      const mw = mouthWArr[i] ?? 0
      const band = sBands[bandIdx[i] ?? 0] ?? 0

      // Radial displacement along the outward normal.
      const d =
        band * bandGain +
        pulse +
        mw * mouthGain +
        shimmerGain * Math.sin(t * 1.6 + ph) -
        rippleGain * Math.sin(t * 4.2 - (hy + 1.1) * 2.6)

      const scatter = mw * scatterGain
      let px = hx + (normals[i3] ?? 0) * d + (jitter[i3] ?? 0) * scatter
      let py =
        hy +
        (normals[i3 + 1] ?? 0) * d +
        (jitter[i3 + 1] ?? 0) * scatter -
        mw * amp * 0.15 * wSpeak // jaw drop
      const pz = hz + (normals[i3 + 2] ?? 0) * d + (jitter[i3 + 2] ?? 0) * scatter

      // Thinking: slow orbital swirl — height-staggered rotation around Y.
      if (swirlGain > 0.001) {
        const theta = swirlGain * (Math.sin(t * 0.5 + hy * 1.7) + 0.5 * Math.sin(t * 0.23 + ph))
        const c = Math.cos(theta)
        const si = Math.sin(theta)
        const rx = px * c + pz * si
        const rz = -px * si + pz * c
        pos[i3] = rx
        pos[i3 + 1] = py
        pos[i3 + 2] = rz
      } else {
        pos[i3] = px
        pos[i3 + 1] = py
        pos[i3 + 2] = pz
      }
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
