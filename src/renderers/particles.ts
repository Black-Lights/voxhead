import type { LipSyncFrame, VoxheadRenderer } from '../types'

/**
 * TODO(v0): three.js particle cloud reacting to FFT bands (see CLAUDE.md MVP
 * checklist). three is an optional peer dependency — import it only here,
 * never in core.
 */
export class ParticlesRenderer implements VoxheadRenderer {
  init(): void {
    throw new Error('voxhead/particles is not implemented yet — see CLAUDE.md MVP checklist')
  }

  onFrame(_frame: LipSyncFrame): void {}

  dispose(): void {}
}
