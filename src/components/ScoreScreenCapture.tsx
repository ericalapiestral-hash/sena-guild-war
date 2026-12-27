import { useEffect, useRef, useState } from 'react'
import { MAX_PARALLEL_READS, mergeReadings, OcrBatch, type OcrRow } from '../lib/ocr'
import { createScrollSampler, LAST_RANK, scanProgress } from '../lib/rankingScan'

type ReadFrame = (file: Blob, signal: AbortSignal, batch: OcrBatch) => Promise<OcrRow[]>

async function frameOf(video: HTMLVideoElement) {
  const canvas = document.createElement('canvas')
  const scale = Math.min(1, 1920 / Math.max(video.videoWidth, video.videoHeight))
  canvas.width = Math.round(video.videoWidth * scale)
  canvas.height = Math.round(video.videoHeight * scale)
  const context = canvas.getContext('2d')
  if (!context) throw new Error('캡처 실패')
  context.drawImage(video, 0, 0, canvas.width, canvas.height)
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('캡처 실패')), 'image/jpeg', 0.96))
}

// 판독이 몇 초씩 걸려도 그 사이에 지나가는 행은 계속 수집한다.
// 응답이 도착한 순서대로 합치고 완료·중지 시 남은 대기열과 진행 중인 요청을 모두 취소한다.
function watchRanking(video: HTMLVideoElement, signal: AbortSignal, initial: OcrRow[], read: ReadFrame,
  onRows: (rows: OcrRow[]) => void, onPending: (count: number) => void, finish: (reason: string) => void) {
  const sampler = createScrollSampler()
  const batch = new OcrBatch(signal)
  const queue: Array<{ file: Blob; count: number; release: () => void }> = []
  let merged = initial
  let active = 0
  let capturing = false
  let failures = 0
  let lastCapture = performance.now()

  async function drain() {
    if (active >= MAX_PARALLEL_READS) return
    active++
    try {
      while (!signal.aborted && queue.length) {
        const item = queue.shift()!
        const added = await read(item.file, signal, batch).catch(() => [])
        if (signal.aborted) return
        if (added.length) {
          failures = 0
          merged = mergeReadings(merged, added)
          onRows(merged)
          if (scanProgress(merged).complete) {
            finish('complete')
            return
          }
        } else if (++failures >= 3) {
          finish('순위표를 읽지 못해 공유를 종료했어요. 닉네임과 점수가 보이는 게임 창을 선택해 주세요.')
          return
        }
        // 덜 읽힌 구간은 다시 스크롤해 보완할 수 있게 한다.
        if (added.length < item.count) item.release()
        onPending(queue.length + active - 1)
      }
    } finally {
      active--
      if (signal.aborted && !active) await batch.worker?.terminate().catch(() => {})
    }
  }

  const tick = async () => {
    if (capturing || signal.aborted) return
    const now = performance.now()
    if (!active && now - lastCapture > 120_000) {
      finish('2분 동안 새 순위가 없어 공유를 종료했어요. 읽은 결과는 유지됩니다.')
      return
    }
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth) return
    try {
      const frame = sampler(video, now)
      if (!frame) return
      capturing = true
      const file = await frameOf(video)
      if (signal.aborted) return
      // 빠르게 여러 번 왕복하더라도 마지막 화면을 담을 자리를 남긴다.
      if (queue.length >= 15) queue.pop()?.release()
      queue.push({ file, ...frame })
      lastCapture = now
      onPending(queue.length + active)
      void drain()
    } catch {
      if (!signal.aborted) finish('게임 창을 읽을 수 없어 공유를 종료했어요. 다시 연결해 주세요.')
    } finally {
      capturing = false
    }
  }
  video.addEventListener('loadeddata', tick, { once: true, signal })
  const timer = window.setInterval(tick, 100)
  signal.addEventListener('abort', () => {
    window.clearInterval(timer)
    queue.length = 0
    if (!active) void batch.worker?.terminate().catch(() => {})
  }, { once: true })
  void tick()
}

export function ScoreScreenCapture({ busy, rows, onRead, onRows, onActive }: {
  busy: boolean
  rows: OcrRow[]
  onRead: ReadFrame
  onRows: (rows: OcrRow[]) => void
  onActive: (active: boolean) => void
}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const session = useRef<AbortController | null>(null)
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'sharing'>('idle')
  const [pending, setPending] = useState(0)
  const [message, setMessage] = useState('')
  const progress = scanProgress(rows)
  useEffect(() => () => session.current?.abort(), [])

  function stop(reason: string) {
    session.current?.abort()
    session.current = null
    setPending(0)
    setPhase('idle')
    onActive(false)
    setMessage(reason)
  }

  async function startSharing() {
    if (session.current || busy) return
    const controller = new AbortController()
    session.current = controller
    const { signal } = controller
    setMessage('')
    setPhase('connecting')
    onActive(true)
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: 'window' }, audio: false,
      })
      const video = videoRef.current
      if (!video || signal.aborted) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      signal.addEventListener('abort', () => {
        stream.getTracks().forEach(track => track.stop())
        video.srcObject = null
      }, { once: true })
      stream.getVideoTracks()[0].addEventListener('ended', () => stop('stopped'), { once: true, signal })
      video.srcObject = stream
      setPhase('sharing')
      watchRanking(video, signal, rows, onRead, onRows, setPending, stop)
    } catch (err) {
      if (signal.aborted) return
      stop(err instanceof DOMException && err.name === 'NotAllowedError'
        ? '창 공유가 허용되지 않았어요. 다시 연결하거나 스크린샷을 골라주세요.'
        : '게임 창을 연결하지 못했어요. 스크린샷을 골라 읽을 수 있어요.')
    }
  }

  if (!navigator.mediaDevices?.getDisplayMedia) return null
  const active = phase !== 'idle'
  const finished = message === 'complete' && progress.complete
  return (
    <div className="ocr-screen">
      {active ? (
        <>
          <div className="row between ocr-screen-actions">
            <strong role="status">{phase === 'connecting' ? '공유할 게임 창 선택 중…'
              : `자동 판독 중 · ${progress.count} / ${LAST_RANK}`}</strong>
            <button type="button" onClick={() => stop('stopped')}>읽기 종료</button>
          </div>
          <div className="ocr-bar"><i style={{ width: `${progress.count / LAST_RANK * 100}%` }} /></div>
          {phase === 'sharing' && <>
            <p className="muted">
              {pending ? `${pending}장 처리 중 · ` : ''}
              {pending && progress.ranks.has(LAST_RANK) ? '30위까지 도착했어요. 남은 판독을 기다려 주세요.'
                : !pending && progress.gaps.length ? `빠진 순위 ${progress.gaps.join(', ')}위 구간을 다시 보여 주세요.`
                : '순위표를 천천히 내리세요. 1~30위를 모두 읽으면 공유가 종료됩니다.'}
            </p>
            {progress.numbered && <div className="ocr-rank-grid" aria-label="읽은 순위">
              {Array.from({ length: LAST_RANK }, (_, i) => i + 1).map(rank => (
                <span key={rank} className={progress.ranks.has(rank) ? 'done' : !pending && progress.gaps.includes(rank) ? 'gap' : ''}>
                  {rank}
                </span>
              ))}
            </div>}
          </>}
        </>
      ) : finished ? (
        <strong role="status" className="ocr-balanced">
          {progress.ranks.size === LAST_RANK ? '1~30위' : '30명'} 판독 완료 · 화면 공유를 종료했어요.
        </strong>
      ) : !progress.complete && (
        <>
          <button type="button" className="primary" disabled={busy} onClick={() => void startSharing()}>
            {progress.count ? '게임 창 공유로 이어 읽기' : '게임 창 공유 · 자동 판독'}
          </button>
          <p className="muted">게임 창만 선택해 주세요. 공유 즉시 순위표 화면을 서버로 보내 판독합니다. 1위부터 천천히 내리면 30위까지 읽고 자동으로 종료합니다.</p>
          {message === 'stopped' && progress.count > 0 && <p className="muted" role="status">판독을 멈췄어요. {progress.count}명까지 읽었습니다.</p>}
          {message && message !== 'complete' && message !== 'stopped' && <p className="ocr-error" role="status">{message}</p>}
        </>
      )}
      <video ref={videoRef} autoPlay muted playsInline hidden={phase !== 'sharing'} aria-label="공유 중인 창 미리보기" />
    </div>
  )
}
