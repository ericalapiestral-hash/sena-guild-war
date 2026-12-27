import { createFrameScanner, type FrameCommand, type FrameEvent } from './rankingFrames'

let scanner: ReturnType<typeof createFrameScanner> | undefined
const send = (event: FrameEvent) => self.postMessage(event)

self.onmessage = ({ data }: MessageEvent<FrameCommand>) => {
  if (data.type === 'start') {
    try { scanner = createFrameScanner(data.roster, send) }
    catch { send({ type: 'unavailable' }) }
  } else if (data.type === 'release') {
    scanner?.release(data.id)
  } else {
    try {
      scanner?.process(data.frame, data.state)
    } catch {
      send({ type: 'failed' })
    } finally {
      data.frame.close()
      send({ type: 'processed' })
    }
  }
}
