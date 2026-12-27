import { createFrameScanner, type FrameEvent, type ScanState, type Snapshot } from './rankingFrames.ts'

type TrackProcessor = new (options: { track: MediaStreamTrack; maxBufferSize: number }) => {
  readable: ReadableStream<VideoFrame>
}

type FeedOptions = {
  signal: AbortSignal
  roster?: string[]
  state: () => ScanState
  capture: (capture: Snapshot, release: () => void) => void
  interrupted: () => void
}

// 게임에 포커스를 옮기면 백그라운드 탭의 타이머는 초 단위로 늦어질 수 있다.
// 가능하면 공유 트랙의 실제 프레임을 읽고 분석은 전용 워커에 맡긴다.
export function startRankingFeed(video: HTMLVideoElement, options: FeedOptions) {
  const { signal, roster, state, capture, interrupted } = options
  const Processor = (window as Window & { MediaStreamTrackProcessor?: TrackProcessor }).MediaStreamTrackProcessor
  const track = (video.srcObject as MediaStream | null)?.getVideoTracks()[0]
  let reader: ReadableStreamDefaultReader<VideoFrame> | undefined
  let worker: Worker | undefined
  let clone: MediaStreamTrack | undefined
  let fallback: ReturnType<typeof createFrameScanner> | undefined
  let callback: number | undefined
  let inflight = 0
  let latest: VideoFrame | undefined
  let lastFrame = -Infinity
  let lastReply = performance.now()
  let lastInput = lastReply
  let failures = 0

  function stopReader() {
    void reader?.cancel().catch(() => {})
    reader = undefined
    clone?.stop()
    clone = undefined
  }

  function stopWorker() {
    stopReader()
    worker?.terminate()
    worker = undefined
    latest?.close()
    latest = undefined
  }

  function submit(frame: VideoFrame) {
    if (inflight >= 3) {
      // 초기 글꼴 대조 등으로 밀려도 마지막 화면은 남긴다.
      latest?.close()
      latest = frame
      return
    }
    if (!inflight) lastReply = performance.now()
    inflight++
    try {
      worker!.postMessage({ type: 'frame', frame, state: state() }, [frame])
    } catch {
      frame.close()
      stopWorker()
    }
  }

  // 트랙 입력이 멎으면 같은 영상의 재생 프레임으로 보충한다. 워커를 쓸 수 없는
  // 환경에서도 같은 판독기와 명단을 사용하고 이미 읽은 순위는 유지한다.
  function drawVideo() {
    const now = performance.now()
    if (signal.aborted || video.readyState < 2 || track?.muted || now - lastFrame < 40
      || (reader && now - lastInput < 180)) return
    lastFrame = now
    if (worker) {
      try {
        submit(new VideoFrame(video, { timestamp: Math.round(now * 1000) }))
        return
      } catch {
        // 재생 시작 직후에는 readyState가 올라가도 첫 프레임이 준비 중일 수 있다.
        if (++failures < 3) return
        stopWorker()
      }
    }
    try {
      fallback ??= createFrameScanner(roster, event => {
        if (signal.aborted) return
        if (event.type === 'snapshot') capture(event.capture, () => fallback?.release(event.capture.id))
        if (event.type === 'failed') interrupted()
      })
      fallback.process(video, state())
    } catch { interrupted() }
  }

  function onVideoFrame() {
    if (signal.aborted) return
    drawVideo()
    callback = video.requestVideoFrameCallback(onVideoFrame)
  }

  async function readTrack(stream: ReadableStreamDefaultReader<VideoFrame>) {
    try {
      while (!signal.aborted && stream === reader) {
        const { done, value } = await stream.read()
        if (done) break
        lastInput = performance.now()
        if (signal.aborted || stream !== reader || !worker || lastInput - lastFrame < 40) {
          value.close()
          continue
        }
        lastFrame = lastInput
        submit(value)
      }
    } catch { /* 전송이 중단돼도 영상 재생과 분석 워커는 계속 사용한다. */ }
    finally {
      if (reader === stream) stopReader()
      stream.releaseLock()
    }
  }

  if (typeof OffscreenCanvas !== 'undefined' && typeof Worker !== 'undefined' && typeof VideoFrame !== 'undefined') {
    try {
      const running = new Worker(new URL('./rankingCapture.worker.ts', import.meta.url), { type: 'module' })
      worker = running
      running.onmessage = ({ data }: MessageEvent<FrameEvent>) => {
        if (signal.aborted || running !== worker) return
        lastReply = performance.now()
        if (data.type === 'processed') {
          inflight--
          if (latest) {
            const frame = latest
            latest = undefined
            submit(frame)
          }
        }
        if (data.type === 'unavailable') stopWorker()
        if (data.type === 'failed') {
          interrupted()
          if (++failures >= 3) stopWorker()
        }
        if (data.type === 'snapshot') {
          failures = 0
          capture(data.capture, () => {
            if (worker === running) running.postMessage({ type: 'release', id: data.capture.id })
          })
        }
      }
      running.onerror = () => { if (worker === running) stopWorker() }
      running.postMessage({ type: 'start', roster })
    } catch { stopWorker() }
  }

  if (worker && Processor && track?.clone) {
    try {
      clone = track.clone()
      reader = new Processor({ track: clone, maxBufferSize: 3 }).readable.getReader()
      void readTrack(reader)
    } catch { stopReader() }
  }
  if (typeof video.requestVideoFrameCallback === 'function') onVideoFrame()

  // 정지 화면에서는 마지막 한두 줄을 확정하기 위한 프레임 콜백이 생략될 수 있다.
  const watchdog = window.setInterval(() => {
    const now = performance.now()
    if (worker && inflight && now - lastReply > 2500) stopWorker()
    if (now - lastFrame > 100) drawVideo()
  }, 125)
  signal.addEventListener('abort', () => {
    window.clearInterval(watchdog)
    if (callback !== undefined) video.cancelVideoFrameCallback(callback)
    stopWorker()
    fallback = undefined
  }, { once: true })
}
