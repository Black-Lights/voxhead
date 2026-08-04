import type { LipSyncFrame, VoxheadRenderer } from '../types'

export interface AsciiRendererOptions {
  cols?: number
  rows?: number
  color?: string
  background?: string
}

/**
 * Signature ASCII terminal head.
 *
 * TODO(v0): replace this placeholder with a real 3D head rasterized to a
 * character luminance ramp (own tiny rasterizer — no three.js in this
 * renderer, see CLAUDE.md decision #4). The placeholder draws a schematic
 * char-grid face with an amplitude-driven mouth so the whole pipeline is
 * testable end to end today.
 */
export class AsciiRenderer implements VoxheadRenderer {
  private el!: HTMLPreElement
  private cols: number
  private rows: number
  private color: string
  private background: string

  constructor(opts: AsciiRendererOptions = {}) {
    this.cols = opts.cols ?? 48
    this.rows = opts.rows ?? 24
    this.color = opts.color ?? '#4ade80'
    this.background = opts.background ?? '#000'
  }

  init(container: HTMLElement): void {
    this.el = document.createElement('pre')
    this.el.style.cssText =
      `margin:0;padding:12px;font:12px/1.15 monospace;user-select:none;` +
      `color:${this.color};background:${this.background}`
    container.appendChild(this.el)
  }

  onFrame(f: LipSyncFrame): void {
    const { cols, rows } = this
    const cx = cols / 2
    const cy = rows / 2
    const mouthY = cy + rows * 0.18
    const mouthH = 0.4 + f.amplitude * 4
    const eyeY = cy - rows * 0.15
    const blink = f.state === 'thinking' && Math.floor(f.t * 2) % 2 === 0
    const breathe = f.state === 'idle' ? 1 + Math.sin(f.t * 1.5) * 0.02 : 1

    let out = ''
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const dx = (x - cx) / (cols * 0.38 * breathe)
        const dy = (y - cy) / (rows * 0.42 * breathe)
        const r = dx * dx + dy * dy
        if (r > 0.85 && r < 1.15) {
          out += '#'
          continue
        }
        if (
          !blink &&
          Math.abs(y - eyeY) < 1 &&
          (Math.abs(x - (cx - cols * 0.15)) < 1.5 || Math.abs(x - (cx + cols * 0.15)) < 1.5)
        ) {
          out += 'o'
          continue
        }
        const mdx = (x - cx) / (cols * 0.14)
        const mdy = (y - mouthY) / mouthH
        if (mdx * mdx + mdy * mdy < 1) {
          out += f.amplitude > 0.05 ? 'O' : '-'
          continue
        }
        out += ' '
      }
      out += '\n'
    }
    this.el.textContent = out
  }

  dispose(): void {
    this.el.remove()
  }
}
