import type { AvatarState, FrameSource, LipSyncFrame } from './types'

export interface AnalyserSourceOptions {
  /** FFT size (power of 2). Default 1024. */
  fftSize?: number
  /** Number of frequency bands exposed on frames. Default 16. */
  bandCount?: number
  /** Amplitude smoothing 0..1 (higher = smoother). Default 0.7. */
  smoothing?: number
  /** Reuse an existing AudioContext instead of creating one. */
  context?: AudioContext
}

/**
 * Analysis-driven frame source: taps any MediaStream, HTMLMediaElement, or
 * AudioNode with a Web Audio AnalyserNode. Works with any agent backend —
 * no provider integration required.
 */
export class AnalyserSource implements FrameSource {
  state: AvatarState = 'idle'

  private ctx: AudioContext
  private ownsCtx: boolean
  private analyser: AnalyserNode
  private freq: Uint8Array<ArrayBuffer>
  private bands: Float32Array
  private amplitude = 0
  private t0: number
  private smoothing: number
  private inputNode?: AudioNode
  /** True when we created inputNode ourselves (stream/media sources). */
  private ownsInputNode = false
  /** A media element may be passed to createMediaElementSource only once — ever. */
  private mediaSources = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>()

  constructor(opts: AnalyserSourceOptions = {}) {
    this.ownsCtx = !opts.context
    this.ctx = opts.context ?? new AudioContext()
    this.analyser = this.ctx.createAnalyser()
    this.analyser.fftSize = opts.fftSize ?? 1024
    this.analyser.smoothingTimeConstant = 0.5
    this.freq = new Uint8Array(this.analyser.frequencyBinCount)
    this.bands = new Float32Array(Math.max(1, Math.floor(opts.bandCount ?? 16)))
    this.smoothing = opts.smoothing ?? 0.7
    // performance.now, not ctx.currentTime — a suspended context (pre-gesture)
    // freezes currentTime, which would freeze idle animation on page load.
    this.t0 = performance.now() / 1000
  }

  /**
   * Connect an audio input. Media elements are routed on through to the
   * speakers; streams and nodes are analysis-only, so mic input never echoes.
   * Reconnecting replaces the previous input.
   */
  connect(input: MediaStream | HTMLMediaElement | AudioNode): this {
    this.detachInput()
    // Undo any analyser→destination routing from a previous media element —
    // otherwise a mic stream connected later would feed the speakers (echo).
    this.analyser.disconnect()
    if (input instanceof MediaStream) {
      this.inputNode = this.ctx.createMediaStreamSource(input)
      this.ownsInputNode = true
      this.inputNode.connect(this.analyser)
    } else if (input instanceof AudioNode) {
      this.inputNode = input
      this.ownsInputNode = false
      input.connect(this.analyser)
    } else {
      let node = this.mediaSources.get(input)
      if (!node) {
        node = this.ctx.createMediaElementSource(input)
        this.mediaSources.set(input, node)
      }
      this.inputNode = node
      this.ownsInputNode = true
      node.connect(this.analyser)
      this.analyser.connect(this.ctx.destination)
    }
    return this
  }

  /**
   * Nodes we created are fully disconnected; a caller-owned AudioNode loses
   * only its edge into the analyser — its other routing (e.g. → destination)
   * belongs to the host. Same reason we never stop MediaStream tracks.
   */
  private detachInput(): void {
    const node = this.inputNode
    if (!node) return
    try {
      if (this.ownsInputNode) node.disconnect()
      else node.disconnect(this.analyser)
    } catch {
      // already disconnected by the host — nothing to detach
    }
    this.inputNode = undefined
    this.ownsInputNode = false
  }

  /** Call from a user gesture — browsers keep the AudioContext suspended until one. */
  async resume(): Promise<void> {
    if (this.ctx.state === 'suspended') await this.ctx.resume()
  }

  sample(): LipSyncFrame {
    this.analyser.getByteFrequencyData(this.freq)
    const bins = this.freq.length
    const n = this.bands.length
    let sum = 0
    for (let b = 0; b < n; b++) {
      const start = Math.floor((bins * b) / n)
      const end = Math.max(start + 1, Math.floor((bins * (b + 1)) / n))
      let acc = 0
      for (let i = start; i < end; i++) acc += this.freq[i] ?? 0
      const v = acc / (end - start) / 255
      this.bands[b] = v
      sum += v
    }
    const raw = Math.min(1, (sum / n) * 2.5)
    this.amplitude = this.amplitude * this.smoothing + raw * (1 - this.smoothing)
    return {
      t: performance.now() / 1000 - this.t0,
      amplitude: this.amplitude,
      bands: this.bands,
      state: this.state,
    }
  }

  dispose(): void {
    this.detachInput()
    this.analyser.disconnect()
    if (this.ownsCtx) void this.ctx.close()
  }
}
