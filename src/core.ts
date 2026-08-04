import type { AvatarState, FrameSource, VoxheadRenderer } from './types'

/** Ties a frame source to a renderer with a requestAnimationFrame loop. */
export class Voxhead {
  private raf = 0
  private running = false

  constructor(
    private source: FrameSource,
    private renderer: VoxheadRenderer,
  ) {}

  async mount(container: HTMLElement): Promise<this> {
    await this.renderer.init(container)
    this.running = true
    const tick = () => {
      if (!this.running) return
      this.renderer.onFrame(this.source.sample())
      this.raf = requestAnimationFrame(tick)
    }
    this.raf = requestAnimationFrame(tick)
    return this
  }

  setState(state: AvatarState): void {
    this.source.state = state
  }

  dispose(): void {
    this.running = false
    cancelAnimationFrame(this.raf)
    this.renderer.dispose()
    this.source.dispose()
  }
}
