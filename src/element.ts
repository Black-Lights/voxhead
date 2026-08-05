import type { AvatarState, FrameSource, LipSyncFrame, VoxheadRenderer } from './types'
import { AnalyserSource } from './audio'
import { Voxhead } from './core'
import { AsciiRenderer } from './renderers/ascii'

const STATES: readonly string[] = ['idle', 'listening', 'thinking', 'speaking']

function isAvatarState(v: string | null): v is AvatarState {
  return v !== null && STATES.includes(v)
}

function intAttr(el: HTMLElement, name: string): number | undefined {
  const raw = el.getAttribute(name)
  if (raw === null) return undefined
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/**
 * Frame source owned by the element: emits silent frames (idle animation still
 * runs) until audio is connected, then delegates to the AnalyserSource while
 * keeping the element's state synced onto it.
 */
class ElementSource implements FrameSource {
  state: AvatarState = 'idle'
  inner?: AnalyserSource

  private readonly silence = new Float32Array(16)
  private readonly t0 = performance.now() / 1000
  /** Synthetic amplitude for audio-less hosts — spiked by pulse(), decays here. */
  private level = 0
  private lastT = 0

  pulse(strength: number): void {
    this.level = Math.max(this.level, strength)
  }

  sample(): LipSyncFrame {
    const inner = this.inner
    if (inner) {
      inner.state = this.state
      return inner.sample()
    }
    const t = performance.now() / 1000 - this.t0
    const dt = Math.min(0.25, Math.max(0, t - this.lastT))
    this.lastT = t
    this.level *= Math.exp(-dt * 6)
    if (this.level < 0.01) this.level = 0
    return {
      t,
      amplitude: this.level,
      bands: this.silence,
      state: this.state,
    }
  }

  /** No-op: the element owns the AnalyserSource lifetime (survives DOM detach). */
  dispose(): void {}
}

// SSR-safe base: evaluating this module must not throw where HTMLElement is absent.
const Base: typeof HTMLElement =
  typeof HTMLElement !== 'undefined'
    ? HTMLElement
    : (class {} as unknown as typeof HTMLElement)

/**
 * `<vox-head>` — embeddable talking head.
 *
 * Attributes: `renderer` ('ascii' | 'particles', default 'ascii'), `state`
 * (avatar state, reflected both ways), `cols` / `rows` / `color` / `font-size`
 * (forwarded to the renderer). The head animates from the moment it is
 * attached; call `connect(input)` from a user gesture to drive it with real
 * audio, or `pulse()` per streamed token when the host has no audio.
 */
export class VoxheadElement extends Base {
  static readonly observedAttributes = [
    'state',
    'renderer',
    'cols',
    'rows',
    'color',
    'font-size',
  ] as const

  private readonly frames = new ElementSource()
  private analyser?: AnalyserSource
  private container?: HTMLDivElement
  private loop?: Voxhead
  private renderer?: VoxheadRenderer
  private observer?: ResizeObserver
  /** Mount generation: bumped on every (re)mount and on detach so stale async mounts never win. */
  private generation = 0

  get state(): AvatarState {
    return this.frames.state
  }

  set state(s: AvatarState) {
    this.frames.state = s
    if (this.getAttribute('state') !== s) this.setAttribute('state', s)
  }

  setState(s: AvatarState): void {
    this.state = s
  }

  /** The audio analyser, once `connect()` has been called. */
  get source(): AnalyserSource | undefined {
    return this.analyser
  }

  /**
   * Drive the mouth without audio: spike the synthetic amplitude, which
   * decays over ~a quarter second. Call once per streamed token/word while
   * in the 'speaking' state. Ignored while real audio is connected.
   */
  pulse(strength = 0.85): void {
    this.frames.pulse(Math.min(1, Math.max(0, strength)))
  }

  /**
   * Lazily creates the AnalyserSource (call from a user gesture), resumes the
   * AudioContext, and connects the input. Reconnecting replaces the input.
   */
  async connect(input: MediaStream | HTMLMediaElement | AudioNode): Promise<void> {
    this.analyser ??= new AnalyserSource()
    await this.analyser.resume()
    this.analyser.connect(input)
    this.analyser.state = this.frames.state
    this.frames.inner = this.analyser
  }

  connectedCallback(): void {
    if (!this.shadowRoot) {
      const root = this.attachShadow({ mode: 'open' })
      const style = document.createElement('style')
      style.textContent = ':host{display:inline-block}div{width:100%;height:100%}'
      const div = document.createElement('div')
      root.append(style, div)
      this.container = div
    }
    void this.mountRenderer()
  }

  disconnectedCallback(): void {
    this.generation++ // cancel any in-flight mount
    this.unmountRenderer()
    // Keep this.analyser: re-attaching the element must not kill audio.
  }

  attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void {
    if (oldValue === newValue) return
    if (name === 'state') {
      this.frames.state = isAvatarState(newValue) ? newValue : 'idle'
      return
    }
    // renderer / cols / rows / color: re-mount the renderer with new options.
    if (this.isConnected && this.container) void this.mountRenderer()
  }

  private unmountRenderer(): void {
    this.observer?.disconnect()
    this.observer = undefined
    this.loop?.dispose() // stops the loop + disposes renderer; ElementSource.dispose is a no-op
    this.loop = undefined
    this.renderer = undefined
  }

  private async mountRenderer(): Promise<void> {
    const token = ++this.generation
    this.unmountRenderer()
    const container = this.container
    if (!container || !this.isConnected) return

    let renderer = await this.createRenderer()
    // Stale (newer mount started or element detached)? Renderer was never
    // inited, so there is nothing to dispose — just drop it.
    if (token !== this.generation || !this.isConnected) return

    let loop = new Voxhead(this.frames, renderer)
    try {
      await loop.mount(container)
    } catch (err) {
      // Renderer init failed at runtime (e.g. WebGL unavailable): fall back
      // to ascii, mirroring the dynamic-import failure path.
      loop.dispose()
      if (token !== this.generation || !this.isConnected) return
      if (renderer instanceof AsciiRenderer) throw err
      console.error('voxhead: renderer failed to initialize — falling back to ascii', err)
      renderer = new AsciiRenderer(this.asciiOptions())
      loop = new Voxhead(this.frames, renderer)
      await loop.mount(container)
    }
    if (token !== this.generation) {
      loop.dispose() // stale after init — clean up fully
      return
    }

    this.loop = loop
    this.renderer = renderer
    if (typeof ResizeObserver !== 'undefined' && renderer.resize) {
      this.observer = new ResizeObserver(() => {
        const w = container.clientWidth
        const h = container.clientHeight
        if (w > 0 && h > 0) renderer.resize?.(w, h)
      })
      this.observer.observe(container)
    }
  }

  private async createRenderer(): Promise<VoxheadRenderer> {
    const color = this.getAttribute('color')
    if (this.getAttribute('renderer') === 'particles') {
      try {
        // Dynamic import keeps three.js out of the core path (arch decision #4).
        const mod = await import('./renderers/particles')
        // Documented ParticlesRenderer constructor contract (voxhead/particles).
        const Particles = mod.ParticlesRenderer as new (opts?: {
          count?: number
          color?: string
          size?: number
          background?: string | null
        }) => VoxheadRenderer
        return new Particles(color ? { color } : {})
      } catch {
        console.error(
          "voxhead: 'particles' renderer needs the optional peer dependency three — falling back to ascii",
        )
      }
    }
    return new AsciiRenderer(this.asciiOptions())
  }

  private asciiOptions(): { cols?: number; rows?: number; color?: string; fontSize?: number } {
    const opts: { cols?: number; rows?: number; color?: string; fontSize?: number } = {}
    const cols = intAttr(this, 'cols')
    if (cols !== undefined) opts.cols = cols
    const rows = intAttr(this, 'rows')
    if (rows !== undefined) opts.rows = rows
    const color = this.getAttribute('color')
    if (color) opts.color = color
    const fontSize = intAttr(this, 'font-size')
    if (fontSize !== undefined) opts.fontSize = fontSize
    return opts
  }
}

/** Registers `<vox-head>` (or a custom tag). Idempotent; safe to call in SSR. */
export function defineVoxhead(tagName = 'vox-head'): void {
  if (typeof customElements === 'undefined') return
  if (!customElements.get(tagName)) customElements.define(tagName, VoxheadElement)
}

defineVoxhead()
