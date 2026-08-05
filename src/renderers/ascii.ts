import type { LipSyncFrame, VoxheadRenderer } from '../types'

export interface AsciiRendererOptions {
  cols?: number
  rows?: number
  color?: string
  background?: string
  /** Luminance ramp, dark → bright. Index 0 is the background character. */
  ramp?: string
  fontSize?: number
}

const DEFAULT_RAMP = " .,:;i+*xX#@"

// ---------------------------------------------------------------------------
// small math helpers (no allocation)
// ---------------------------------------------------------------------------

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

/** Polynomial smooth-min (Inigo Quilez). */
function smin(a: number, b: number, k: number): number {
  const h = clamp01(0.5 + (0.5 * (b - a)) / k)
  return b + (a - b) * h - k * h * (1 - h)
}

function smax(a: number, b: number, k: number): number {
  return -smin(-a, -b, k)
}

/** Cheap ellipsoid distance bound: (|p/r| - 1) * minR. */
function ell(
  px: number, py: number, pz: number,
  cx: number, cy: number, cz: number,
  rx: number, ry: number, rz: number,
  mr: number,
): number {
  const dx = (px - cx) / rx
  const dy = (py - cy) / ry
  const dz = (pz - cz) / rz
  return (Math.sqrt(dx * dx + dy * dy + dz * dz) - 1) * mr
}

// camera constants
const CAM_Y = 0.03
const CAM_Z = 2.9
const FOCAL = 2.2
const VIEW = 0.85
// bounding sphere
const B_CY = 0.02
const B_CZ = 0.05
const B_R = 1.22
// march
const MAX_STEPS = 44
const EPS = 0.012
// blink: period 3.4 s, closing/opening window [3.05, 3.35], fully closed at t % 3.4 === 3.2
const BLINK_PERIOD = 3.4
const BLINK_START = 3.05
const BLINK_DUR = 0.3

// key light (normalized): from viewer's upper-left, slightly in front —
// deliberately lateral so the nose ridge splits into highlight/shadow
const LX = -0.5281
const LY = 0.5082
const LZ = 0.6799

/**
 * Pure, DOM-free head model — renders one frame to a string.
 * A raymarched signed-distance-field head (ellipsoid skull, smooth-blended
 * jaw, nose, brow, carved eye sockets with gaze-able eyeballs, jaw-driven
 * mouth) shaded with a key + rim light and mapped through a character ramp.
 * Facial features are made legible by a material overdraw pass: dark socket
 * rings with bright pupils, state-driven eyebrow arcs (raise/furrow), a lip
 * seam + rim highlight, and a nose ridge highlight with under-tip shadow.
 * Exported for smoke testing. Deterministic: everything derives from frame.t.
 */
export class AsciiHeadModel {
  private readonly cols: number
  private readonly rows: number
  private readonly ramp: string
  /** Dark feature char (brows, lip seam) — safe for 2-char ramps. */
  private readonly dark: string
  private readonly lines: string[]

  // eased state (deterministic given the call sequence; first call snaps)
  private wI = 1
  private wL = 0
  private wT = 0
  private wS = 0
  private lastT: number | null = null
  private amp = 0

  // per-frame pose/feature params (recomputed in setup(), read by dist())
  private t00 = 1; private t01 = 0; private t02 = 0
  private t10 = 0; private t11 = 1; private t12 = 0
  private t20 = 0; private t21 = 0; private t22 = 1
  private bobY = 0
  private jawDrop = 0
  private mouthW = 0.24
  private mouthH = 0.03
  private mouthY = -0.4
  private socketR = 0.155
  private eyeR = 0.125
  private browBase = 0.335
  private browSlope = 0
  private browIn = 0.13
  private gx = 0
  private gy = 0
  private gz = 1
  private bright = 1
  // scratch: last point transformed to head space (set by toHead)
  private hx = 0
  private hy = 0
  private hz = 0

  constructor(opts?: { cols?: number; rows?: number; ramp?: string }) {
    this.cols = Math.max(16, Math.floor(opts?.cols ?? 64))
    this.rows = Math.max(8, Math.floor(opts?.rows ?? 32))
    const ramp = opts?.ramp ?? DEFAULT_RAMP
    this.ramp = ramp.length >= 2 ? ramp : DEFAULT_RAMP
    this.dark = this.ramp.charAt(this.ramp.length > 2 ? 2 : 1)
    this.lines = new Array<string>(this.rows)
  }

  render(frame: LipSyncFrame): string {
    this.setup(frame)
    const { cols, rows, lines } = this
    const aspect = (cols * 0.5) / rows
    for (let y = 0; y < rows; y++) {
      const v = (1 - (2 * (y + 0.5)) / rows) * VIEW
      let line = ''
      for (let x = 0; x < cols; x++) {
        const u = ((2 * (x + 0.5)) / cols - 1) * aspect * VIEW
        line += this.cell(u, v)
      }
      lines[y] = line
    }
    return lines.join('\n')
  }

  // -------------------------------------------------------------------------
  // per-frame parameter derivation
  // -------------------------------------------------------------------------

  private setup(f: LipSyncFrame): void {
    const t = f.t
    let dt: number
    if (this.lastT === null) {
      dt = 1e6 // first frame: snap all easing to targets
    } else {
      dt = t - this.lastT
      if (dt < 0) dt = 0
      else if (dt > 0.1) dt = 0.1
    }
    this.lastT = t

    // state weights ease toward the active state (sum stays 1)
    const e = 1 - Math.exp(-7 * dt)
    this.wI += ((f.state === 'idle' ? 1 : 0) - this.wI) * e
    this.wL += ((f.state === 'listening' ? 1 : 0) - this.wL) * e
    this.wT += ((f.state === 'thinking' ? 1 : 0) - this.wT) * e
    this.wS += ((f.state === 'speaking' ? 1 : 0) - this.wS) * e
    const wI = this.wI, wL = this.wL, wT = this.wT, wS = this.wS

    // amplitude: fast attack, slower release
    const a = clamp01(f.amplitude)
    this.amp += (a - this.amp) * (1 - Math.exp(-(a > this.amp ? 24 : 10) * dt))
    const amp = this.amp

    // spectral balance: low-heavy → taller/rounder mouth, high-heavy → wider
    const b = f.bands
    let lo = 0
    let hi = 0
    for (let i = 0; i < 6; i++) lo += b[i] ?? 0
    for (let i = 10; i < 16; i++) hi += b[i] ?? 0
    lo /= 6
    hi /= 6
    const tilt = (hi - lo) / (hi + lo + 0.03) // -1 (low-heavy) .. 1 (high-heavy)

    // blink (deterministic triangle pulse, smoothstepped)
    const cyc = t % BLINK_PERIOD
    const bu = (cyc - BLINK_START) / BLINK_DUR
    let blink = bu > 0 && bu < 1 ? 1 - Math.abs(2 * bu - 1) : 0
    blink = blink * blink * (3 - 2 * blink)

    // pose: yaw/pitch/roll blended across states
    const yaw =
      wI * Math.sin(t * 0.32) * 0.3 +
      wL * Math.sin(t * 0.45) * 0.05 +
      wT * (0.22 + Math.sin(t * 0.35) * 0.06) +
      wS * Math.sin(t * 0.7) * 0.05
    const pitch =
      wI * Math.sin(t * 0.23 + 1.2) * 0.08 +
      wL * (-0.05 + Math.sin(t * 1.9) * 0.05) + // subtle attentive nod
      wT * 0.1 +
      wS * (amp * 0.1 - 0.02) // dip into loud syllables
    const roll =
      wI * Math.sin(t * 0.19 + 0.6) * 0.05 +
      wL * 0.12 +
      wT * -0.09
    this.bobY =
      (wI + wL * 0.5) * Math.sin(t * 1.1) * 0.02 + // breathing
      wS * amp * 0.045 // head bob on peaks

    // gaze (world direction the pupils point at, z forward)
    const rgx =
      wI * Math.sin(t * 0.4) * 0.3 + wT * 0.5 + wS * Math.sin(t * 0.5) * 0.1
    const rgy = wI * Math.sin(t * 0.27 + 2) * 0.15 + wL * 0.05 + wT * 0.45
    const gl = 1 / Math.sqrt(rgx * rgx + rgy * rgy + 1)
    this.gx = rgx * gl
    this.gy = rgy * gl
    this.gz = gl

    // eyes: wider when listening, closed by blink
    const wide = 1 + wL * 0.15
    this.eyeR = 0.125 * wide * (1 - 0.9 * blink)
    this.socketR = 0.155 * wide * (1 - 0.4 * blink)

    // brows: raised when listening, furrowed (inner ends down + in) when
    // thinking — drawn as material overdraw in cell(), not SDF geometry
    this.browBase = 0.335 + wL * 0.07 - wT * 0.015
    this.browSlope = wT * 0.5
    this.browIn = 0.13 - wT * 0.045

    // mouth: jaw drop + cavity shaped by spectral tilt
    this.jawDrop = amp * 0.2 * (0.35 + 0.65 * wS)
    const wFac = 1 + 0.5 * Math.max(0, tilt) - 0.25 * Math.max(0, -tilt)
    const hFac = 1 + 0.5 * Math.max(0, -tilt)
    this.mouthW = 0.17 * wFac * (1 + amp * 0.5)
    this.mouthH = 0.03 + amp * 0.22 * hFac * (0.35 + 0.65 * wS)
    this.mouthY = -0.4 - this.jawDrop * 0.5

    // thinking: subdued slow brightness pulse
    this.bright = 1 - wT * (0.12 + 0.12 * (0.5 + 0.5 * Math.sin(t * 1.6)))

    // world→head rotation: transpose of R = Ry(yaw)·Rx(pitch)·Rz(roll)
    const ca = Math.cos(yaw), sa = Math.sin(yaw)
    const cb = Math.cos(pitch), sb = Math.sin(pitch)
    const cc = Math.cos(roll), sc = Math.sin(roll)
    const r00 = ca * cc + sa * sb * sc
    const r01 = -ca * sc + sa * sb * cc
    const r02 = sa * cb
    const r10 = cb * sc
    const r11 = cb * cc
    const r12 = -sb
    const r20 = -sa * cc + ca * sb * sc
    const r21 = sa * sc + ca * sb * cc
    const r22 = ca * cb
    this.t00 = r00; this.t01 = r10; this.t02 = r20
    this.t10 = r01; this.t11 = r11; this.t12 = r21
    this.t20 = r02; this.t21 = r12; this.t22 = r22
  }

  // -------------------------------------------------------------------------
  // SDF
  // -------------------------------------------------------------------------

  /** Transform a world point into head space; result in this.hx/hy/hz. */
  private toHead(px: number, py: number, pz: number): void {
    const y = py - this.bobY
    this.hx = this.t00 * px + this.t01 * y + this.t02 * pz
    this.hy = this.t10 * px + this.t11 * y + this.t12 * pz
    this.hz = this.t20 * px + this.t21 * y + this.t22 * pz
  }

  private dist(px: number, py: number, pz: number): number {
    this.toHead(px, py, pz)
    const qx = this.hx, qy = this.hy, qz = this.hz

    // base skull + jaw
    const skull = ell(qx, qy, qz, 0, 0.16, 0, 0.7, 0.82, 0.74, 0.7)
    const jaw = ell(qx, qy, qz, 0, -0.46 - this.jawDrop, 0.1, 0.44, 0.4, 0.46, 0.4)
    let d = smin(skull, jaw, 0.3)

    // far away: features can't matter. The margin (0.19) exceeds the largest
    // feature protrusion beyond the base skull (nose tip ~0.185 incl. blend),
    // so d - 0.19 never overestimates the true distance.
    if (d > 0.37) return d - 0.19
    // all facial features live at qz > ~0.38 and camera rays travel toward -z,
    // so behind this plane the base skull/jaw term is an accurate-enough bound
    // (carve skips only shrink d; union surfaces were already passed)
    if (qz < 0.2) return d

    const ax = qx < 0 ? -qx : qx

    // nose (spans the mid-face, always evaluated in the frontal zone)
    d = smin(d, ell(qx, qy, qz, 0, -0.06, 0.7, 0.125, 0.28, 0.2, 0.125), 0.07)

    if (qy > -0.08) {
      // upper face: brow ridge, carved sockets, eyeballs
      d = smin(d, ell(qx, qy, qz, 0, 0.3, 0.58, 0.46, 0.12, 0.2, 0.12), 0.14)
      const sdx = ax - 0.28, sdy = qy - 0.2, sdz = qz - 0.6
      const socket = Math.sqrt(sdx * sdx + sdy * sdy + sdz * sdz) - this.socketR
      d = smax(d, -socket, 0.1)
      // eyeballs sit fully inside the base skull, so for exterior points the
      // skull term already lower-bounds their distance → skipping is safe
      if (this.eyeR > 0.02) {
        const edx = ax - 0.28, edy = qy - 0.19, edz = qz - 0.5
        const eye = Math.sqrt(edx * edx + edy * edy + edz * edz) - this.eyeR
        if (eye < d) d = eye
      }
    }

    if (qy < -0.05) {
      // lower face: mouth cavity (carve — skipping it above only shrinks d)
      const mc = ell(
        qx, qy, qz,
        0, this.mouthY, 0.55,
        this.mouthW, this.mouthH, 0.3,
        this.mouthH < this.mouthW ? this.mouthH : this.mouthW,
      )
      d = smax(d, -mc, 0.06)
    }

    return d
  }

  /**
   * Slim SDF for normal estimation: base skull/jaw/nose/brow only. Carves and
   * eyeballs are omitted — their look is carried by material shading (socket
   * depth darkening, mouth rim/hole, sclera/pupil), so normals stay cheap.
   */
  private distN(px: number, py: number, pz: number): number {
    this.toHead(px, py, pz)
    const qx = this.hx, qy = this.hy, qz = this.hz
    const skull = ell(qx, qy, qz, 0, 0.16, 0, 0.7, 0.82, 0.74, 0.7)
    const jaw = ell(qx, qy, qz, 0, -0.46 - this.jawDrop, 0.1, 0.44, 0.4, 0.46, 0.4)
    let d = smin(skull, jaw, 0.3)
    if (qz < 0.2) return d
    d = smin(d, ell(qx, qy, qz, 0, -0.06, 0.7, 0.125, 0.28, 0.2, 0.125), 0.07)
    if (qy > 0.05) {
      d = smin(d, ell(qx, qy, qz, 0, 0.3, 0.58, 0.46, 0.12, 0.2, 0.12), 0.14)
    }
    return d
  }

  // -------------------------------------------------------------------------
  // per-cell: ray → march → shade → char
  // -------------------------------------------------------------------------

  private cell(u: number, v: number): string {
    // ray
    const il = 1 / Math.sqrt(u * u + v * v + FOCAL * FOCAL)
    const dx = u * il
    const dy = v * il
    const dz = -FOCAL * il

    // analytic bounding sphere: reject background cells cheaply
    const ocy = CAM_Y - B_CY
    const ocz = CAM_Z - B_CZ
    const bb = ocy * dy + ocz * dz
    const bc = ocy * ocy + ocz * ocz - B_R * B_R
    const disc = bb * bb - bc
    if (disc <= 0) return ' '
    const sq = Math.sqrt(disc)
    const tFar = -bb + sq
    let t = -bb - sq
    if (t < 0) t = 0

    // sphere-trace
    let hit = false
    let px = 0, py = 0, pz = 0
    for (let i = 0; i < MAX_STEPS; i++) {
      px = dx * t
      py = CAM_Y + dy * t
      pz = CAM_Z + dz * t
      const d = this.dist(px, py, pz)
      if (d < EPS) {
        hit = true
        break
      }
      t += d
      if (t > tFar) break
    }
    if (!hit) return ' '

    // head-space hit point: the last dist() call was at (px,py,pz)
    const hx = this.hx, hy = this.hy, hz = this.hz
    const axm = hx < 0 ? -hx : hx

    // mouth interior first — it's dark, so skip normal/lighting entirely
    const mr = this.mouthH < this.mouthW ? this.mouthH : this.mouthW
    const mD = ell(hx, hy, hz, 0, this.mouthY, 0.55, this.mouthW, this.mouthH, 0.3, mr)
    const open = this.mouthH > 0.055
    if (mD < 0.006) {
      // closed: the shallow cut is the lip seam — draw it as a firm dark line.
      // open: deep cavity hits (back wall) are a real hole; the cut-rim keeps
      // a dark char so the opening has an inner edge
      if (!open) return this.dark
      return hz < 0.42 ? ' ' : this.ramp.charAt(1)
    }
    // lips: when open, a bright rim ring makes the opening crisp; when closed,
    // a dark seam line + lower-lip catch light keep the mouth readable
    let lipHi = false
    if (open) {
      if (mD < 0.045 && hz > 0.45) lipHi = true
    } else if (hy < -0.2 && hz > 0.45) {
      const lw = this.mouthW + 0.05
      if (axm < lw) {
        const sy = hy - this.mouthY
        const th = 0.009 + 0.024 * (1 - (axm * axm) / (lw * lw))
        if (sy > -th && sy < th) return this.dark // seam
        if (sy <= -th && sy > -0.075 && axm < lw * 0.6) lipHi = true
      }
    }

    // eyebrows: two short crisp dark arcs above the sockets (material overdraw)
    if (hy > 0.2 && hz > 0.42 && axm > this.browIn && axm < 0.38) {
      const arch = axm - 0.28
      const by = this.browBase - 0.6 * arch * arch + this.browSlope * arch
      const bd = hy - by
      if (bd > -0.028 && bd < 0.032) return this.dark
    }

    // eye check next: pupils overdraw bright — no lighting needed for them
    let onEye = false
    const edx = axm - 0.28, edy = hy - 0.19, edz = hz - 0.5
    const eyeD = Math.sqrt(edx * edx + edy * edy + edz * edz) - this.eyeR
    if (this.eyeR > 0.03 && eyeD < 0.035) {
      onEye = true
      let ex = hx < 0 ? hx + 0.28 : hx - 0.28
      let ey = edy, ez = edz
      const eln = 1 / (Math.sqrt(ex * ex + ey * ey + ez * ez) + 1e-9)
      ex *= eln; ey *= eln; ez *= eln
      const look = ex * this.gx + ey * this.gy + ez * this.gz
      // pupil: compact bright cluster — the anchor that survives small sizes
      if (look > 0.95) return this.ramp.charAt(this.ramp.length - 1)
    }

    // normal (forward differences on the slim SDF — 3 cheap taps)
    const ne = 0.014
    const n0 = this.distN(px, py, pz)
    let nx = this.distN(px + ne, py, pz) - n0
    let ny = this.distN(px, py + ne, pz) - n0
    let nz = this.distN(px, py, pz + ne) - n0
    const nl = 1 / (Math.sqrt(nx * nx + ny * ny + nz * nz) + 1e-9)
    nx *= nl; ny *= nl; nz *= nl

    // lighting: key lambert + rim
    let lambert = nx * LX + ny * LY + nz * LZ
    if (lambert < 0) lambert = 0
    let rim = 1 + (nx * dx + ny * dy + nz * dz) // 1 - dot(n, view)
    if (rim < 0) rim = 0
    rim = rim * rim * rim * 0.25

    let lum: number
    if (onEye) {
      lum = 0.45 + 0.25 * lambert // sclera: mid ring so the pupil stays king
    } else {
      lum = 0.24 + 0.66 * lambert + rim
      // hollow of the socket: hard flat darkening (normals don't see the
      // carve) — the dark ring is what makes the bright eyeball read
      const sdx = axm - 0.28, sdy = hy - 0.2, sdz = hz - 0.6
      const sD = Math.sqrt(sdx * sdx + sdy * sdy + sdz * sdz) - this.socketR
      if (sD < 0.02) lum *= 0.22
      else if (sD < 0.06) lum *= 0.5
      // nose: bright ridge line + shadow band under the tip
      if (hz > 0.6) {
        if (axm < 0.03 && hy > -0.28 && hy < 0.1 && hz > 0.7) {
          if (lum < 0.8) lum = 0.8
        } else if (axm < 0.11 && hy > -0.37 && hy < -0.28) {
          lum *= 0.3
        }
        // nostrils: two dark dots under the nose (squared distance, no sqrt)
        const ndx = axm - 0.06, ndy = hy + 0.27, ndz = hz - 0.7
        if (ndx * ndx + ndy * ndy + ndz * ndz < 0.005) lum *= 0.4
      }
      if (lipHi && lum < 0.72) lum = 0.72
    }

    lum = clamp01(lum * this.bright)
    const idx = 1 + Math.round(lum * (this.ramp.length - 2))
    return this.ramp.charAt(idx)
  }
}

/**
 * Signature ASCII terminal head — thin DOM wrapper over AsciiHeadModel.
 * A raymarched 3D head rasterized to a character luminance ramp in a <pre>.
 * No dependencies (CLAUDE.md decision #4).
 */
export class AsciiRenderer implements VoxheadRenderer {
  private el: HTMLPreElement | null = null
  private readonly model: AsciiHeadModel
  private readonly color: string
  private readonly background: string
  private readonly fontSize: number

  constructor(opts: AsciiRendererOptions = {}) {
    this.model = new AsciiHeadModel({
      cols: opts.cols ?? 64,
      rows: opts.rows ?? 32,
      ramp: opts.ramp,
    })
    this.color = opts.color ?? '#4ade80'
    this.background = opts.background ?? '#000'
    this.fontSize = opts.fontSize ?? 12
  }

  init(container: HTMLElement): void {
    this.el = document.createElement('pre')
    this.el.style.cssText =
      `margin:0;padding:0;font:${this.fontSize}px/1.05 ui-monospace,Menlo,Consolas,monospace;` +
      `user-select:none;color:${this.color};background:${this.background}`
    container.appendChild(this.el)
  }

  onFrame(frame: LipSyncFrame): void {
    if (this.el) this.el.textContent = this.model.render(frame)
  }

  dispose(): void {
    this.el?.remove()
    this.el = null
  }
}
