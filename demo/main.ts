// Demo rig: dogfoods the <vox-head> web component with both renderers.
// Side-effect import defines the custom element; it idles as soon as it's in the DOM.
import '../src'
import type { AvatarState, VoxheadElement } from '../src'

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id)
  if (!el) throw new Error(`demo: missing #${id}`)
  return el as T
}

const head = byId<VoxheadElement>('head')
const rendererSel = byId<HTMLSelectElement>('renderer')
const micBtn = byId<HTMLButtonElement>('mic')
const fileInput = byId<HTMLInputElement>('file')
const stateSel = byId<HTMLSelectElement>('state')
const statusEl = byId<HTMLDivElement>('status')

function status(msg: string, isError = false): void {
  statusEl.textContent = msg
  statusEl.classList.toggle('error', isError)
}

/** Keep the state <select> mirroring programmatic state changes. */
function setAvatarState(s: AvatarState): void {
  head.setState(s)
  stateSel.value = s
}

let fileAudio: HTMLAudioElement | null = null
function stopFile(): void {
  if (!fileAudio) return
  fileAudio.pause()
  URL.revokeObjectURL(fileAudio.src)
  fileAudio = null
}

// voxhead never stops caller-owned tracks — the demo owns the mic stream,
// so it must release it (mic indicator stays lit otherwise).
let micStream: MediaStream | null = null
function stopMic(): void {
  micStream?.getTracks().forEach((t) => t.stop())
  micStream = null
}

rendererSel.addEventListener('change', () => {
  head.setAttribute('renderer', rendererSel.value)
  status(`renderer: ${rendererSel.value}`)
})

micBtn.addEventListener('click', async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    stopFile()
    stopMic()
    micStream = stream
    await head.connect(stream)
    setAvatarState('listening')
    status('mic connected — speak')
  } catch (err) {
    // Designed state: permission denied / no device. Stay idle, tell the user inline.
    setAvatarState('idle')
    status(`mic unavailable: ${err instanceof Error ? err.message : String(err)}`, true)
  }
})

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0]
  fileInput.value = '' // allow re-picking the same file
  if (!file) return
  stopFile()
  stopMic()
  const audio = new Audio(URL.createObjectURL(file))
  fileAudio = audio
  audio.addEventListener('ended', () => {
    setAvatarState('idle')
    status('playback ended — click a control')
  })
  try {
    await head.connect(audio)
    await audio.play()
    setAvatarState('speaking')
    status(`playing ${file.name}`)
  } catch (err) {
    stopFile()
    setAvatarState('idle')
    status(`audio failed: ${err instanceof Error ? err.message : String(err)}`, true)
  }
})

stateSel.addEventListener('change', () => {
  head.setState(stateSel.value as AvatarState)
})
