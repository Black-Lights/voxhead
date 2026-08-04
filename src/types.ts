/** Agent presence state, set by the host app. Drives idle/thinking animations. */
export type AvatarState = 'idle' | 'listening' | 'thinking' | 'speaking'

/** Oculus 15-viseme set — canonical IDs for viseme-driven sources (v2). */
export type Viseme =
  | 'sil' | 'PP' | 'FF' | 'TH' | 'DD' | 'kk' | 'CH' | 'SS'
  | 'nn' | 'RR' | 'aa' | 'E' | 'ih' | 'oh' | 'ou'

/** One animation frame of audio-derived data. Produced by a source, consumed by a renderer. */
export interface LipSyncFrame {
  /** Seconds since the source started. */
  t: number
  /** Smoothed overall loudness, 0..1. */
  amplitude: number
  /** Normalized FFT bands, low→high frequency, each 0..1. */
  bands: Float32Array
  /** Viseme weights 0..1; only present with viseme-driven sources (v2). */
  visemes?: Partial<Record<Viseme, number>>
  state: AvatarState
}

/** Anything that produces LipSyncFrames when polled once per animation frame. */
export interface FrameSource {
  state: AvatarState
  sample(): LipSyncFrame
  dispose(): void
}

/** Visual layer. Renderers must not know where the audio comes from. */
export interface VoxheadRenderer {
  init(container: HTMLElement): void | Promise<void>
  /** Called once per animation frame, including during silence (amplitude ~0). */
  onFrame(frame: LipSyncFrame): void
  resize?(width: number, height: number): void
  dispose(): void
}
