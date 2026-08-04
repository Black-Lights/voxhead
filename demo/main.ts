import { AnalyserSource, Voxhead, type AvatarState } from '../src'
import { AsciiRenderer } from '../src/renderers/ascii'

const source = new AnalyserSource()
const head = new Voxhead(source, new AsciiRenderer())
await head.mount(document.getElementById('stage')!)

document.getElementById('mic')!.addEventListener('click', async () => {
  await source.resume()
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  source.connect(stream)
  head.setState('listening')
})

document.getElementById('file')!.addEventListener('change', async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0]
  if (!file) return
  await source.resume()
  const audio = new Audio(URL.createObjectURL(file))
  source.connect(audio)
  await audio.play()
  head.setState('speaking')
  audio.addEventListener('ended', () => head.setState('idle'))
})

document.getElementById('state')!.addEventListener('change', (e) => {
  head.setState((e.target as HTMLSelectElement).value as AvatarState)
})
