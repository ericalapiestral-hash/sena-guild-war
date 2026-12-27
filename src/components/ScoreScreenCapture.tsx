import { useEffect, useRef, useState } from 'react'
import { MAX_PARALLEL_READS, mergeScreenRows, OcrBatch, type OcrRow } from '../lib/ocr'
import { createScrollSampler, LAST_RANK, scanProgress, type CardLayout } from '../lib/rankingScan'
import { createFastRanking, type FastReading } from '../lib/fastRanking'

type ReadFrame = (file: Blob, signal: AbortSignal, batch: OcrBatch) => Promise<OcrRow[]>

type Instant = { roster: string[]; record: (file: Blob, rows: OcrRow[]) => void }
type Capture = {
  file: Blob
  count: number
  release: () => void
  local?: OcrRow[]
  layout?: CardLayout
  retry?: boolean
}

function frameOf(video: HTMLVideoElement, canvas: HTMLCanvasElement) {
  const scale = Math.min(1, 1920 / Math.max(video.videoWidth, video.videoHeight))
  const width = Math.round(video.videoWidth * scale)
  const height = Math.round(video.videoHeight * scale)
  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('캡처 실패')
  context.drawImage(video, 0, 0, canvas.width, canvas.height)
  return canvas
}

function encode(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('캡처 실패')), 'image/jpeg', 0.96))
}

// 이미 전송한 화면에서 순위·이름·점수 부분만 확대한다. 아래 고정된 내 순위는 포함하지 않는다.
async function focusList(file: Blob, layout: CardLayout) {
  const bitmap = await createImageBitmap(file)
  try {
    const { right, top, bottom, scale } = layout
    const width = Math.min(right, scale * 945)
    const canvas = document.createElement('canvas')
    canvas.width = 1240
    canvas.height = Math.round((bottom - top) * canvas.width / width)
    const ctx = canvas.getContext('2d')!
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(bitmap, right - width, top, width, bottom - top, 0, 0, canvas.width, canvas.height)
    return await encode(canvas)
  } finally {
    bitmap.close()
  }
}

// 판독이 몇 초씩 걸려도 그 사이에 지나가는 행은 계속 수집한다.
// 응답이 도착한 순서대로 합치고 완료·중지 시 남은 대기열과 진행 중인 요청을 모두 취소한다.
function watchRanking(video: HTMLVideoElement, signal: AbortSignal, initial: OcrRow[], read: ReadFrame,
  onRows: (rows: OcrRow[]) => void, onPending: (count: number) => void, finish: (reason: string) => void,
  instant?: Instant) {
  const sampler = createScrollSampler()
  const canvas = document.createElement('canvas')
  const batch = new OcrBatch(signal)
  const queue: Capture[] = []
  let retries = 0
  let merged = initial
  let active = 0
  let capturing = false
  let failures = 0
  let lastCapture = performance.now()
  let first = true
  let nearEnd = false
  let fast: ReturnType<typeof createFastRanking> | undefined
  let fastWidth = 0

  function inspect(centers: number[], layout?: CardLayout) {
    if (!instant) return
    try {
      const width = layout ? Math.round(layout.scale * 1920) : canvas.width
      if (!fast || Math.abs(fastWidth - width) > width * 0.04) {
        fast = createFastRanking(instant.roster, width)
        fastWidth = width
      }
      return fast(canvas, centers, merged, layout)
    } catch { /* 지원하지 않는 글꼴·캔버스에서는 기존 판독을 사용한다. */ }
  }

  function accept(added: OcrRow[]) {
    failures = 0
    merged = mergeScreenRows(merged, added)
    onRows(merged)
    const { ranks, complete } = scanProgress(merged)
    nearEnd = !!instant && !ranks.has(LAST_RANK) && (ranks.has(LAST_RANK - 1) || ranks.has(LAST_RANK - 2))
    // 순위 숫자만 채워지고 명단에 못 붙은 줄이 있으면 진행 중인 확대 판독까지 기다린다.
    if (complete && (!active || merged.every(r => r.matched))) finish('complete')
  }

  async function drain() {
    if (active >= MAX_PARALLEL_READS) return
    active++
    try {
      while (!signal.aborted && queue.length) {
        const item = queue.shift()!
        const server = await read(item.file, signal, batch).catch(() => [])
        if (signal.aborted) return
        // 한 줄 때문에 AI로 넘어간 장도 나머지 줄의 기기 판독은 버리지 않는다.
        const added = item.local?.length ? mergeScreenRows(server, item.local) : server
        if (!server.length && added.length) instant?.record(item.file, added)
        if (added.length) {
          accept(added)
          if (signal.aborted) return
        } else if (++failures >= 3) {
          finish('순위표를 읽지 못해 공유를 종료했어요. 닉네임과 점수가 보이는 게임 창을 선택해 주세요.')
          return
        }
        const numbered = added.filter(r => r.rank)
        const matched = new Set(numbered.map(r => r.matched).filter(Boolean))
        if (added.length < item.count || (numbered.length > 0 && matched.size < item.count)) {
          item.release()
          // 한 구간은 한 번, 한 공유 세션은 두 번까지만 확대 판독한다.
          if (instant && item.layout && !item.retry && !batch.localOnly && retries < 2) {
            retries++
            const file = await focusList(item.file, item.layout).catch(() => null)
            if (signal.aborted) return
            if (file) queue.push({ file, count: item.count, release: item.release, retry: true })
          }
        }
        onPending(queue.length + active - 1)
      }
    } finally {
      active--
      if (!signal.aborted && !active && !queue.length && scanProgress(merged).complete) finish('complete')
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
      // 빠른 스크롤 중에 좌표를 찾은 프레임과 숫자를 읽는 프레임이 달라지지 않게 한다.
      let local: FastReading | undefined
      const frame = sampler(instant ? frameOf(video, canvas) : video, now, nearEnd, (centers, layout) => {
        local = inspect(centers, layout)
        return !!local?.complete
      })
      if (!frame) return
      capturing = true
      if (!instant) frameOf(video, canvas)
      const encoding = encode(canvas)
      // 첫 장은 길드 총점을 얻기 위해 서버로 보낸다.
      local ??= inspect(frame.centers, frame.layout)
      const needsServer = first || !local?.complete
      first = false
      const file = await encoding
      if (signal.aborted) return
      lastCapture = now
      if (!needsServer && local && instant) {
        instant.record(file, local.rows)
        accept(local.rows)
        return
      }
      // 빠르게 여러 번 왕복하더라도 마지막 화면을 담을 자리를 남긴다.
      if (queue.length >= 15) queue.pop()?.release()
      queue.push({ file, ...frame, local: local?.rows })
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

export function ScoreScreenCapture({ busy, rows, onRead, onRows, onActive, instant }: {
  busy: boolean
  instant?: Instant
  rows: OcrRow[]
  onRead: ReadFrame
  onRows: (rows: OcrRow[]) => void
  onActive: (active: boolean) => void
}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const session = useRef<AbortController | null>(null)
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'sharing'>('idle')
  const [pending, setPending] = useState(0)
  const [quick, setQuick] = useState(true)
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
      watchRanking(video, signal, rows, onRead, onRows, setPending, stop, quick ? instant : undefined)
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
          {instant && <label className="ocr-mode">
            <input type="checkbox" checked={quick} disabled={busy} onChange={e => setQuick(e.target.checked)} />
            <strong>빠른 화면 공유</strong>
            <span className="muted">{quick ? '명단과 점수를 기기에서 바로 대조해요' : '모든 화면을 AI로 판독해요'}</span>
          </label>}
          <button type="button" className="primary" disabled={busy} onClick={() => void startSharing()}>
            {progress.count ? '게임 창 공유로 이어 읽기' : '게임 창 공유 · 자동 판독'}
          </button>
          <p className="muted">게임 창만 선택해 주세요. {instant && quick
            ? '첫 화면과 불확실한 구간을 서버로 보냅니다. 누락 시 최대 두 장을 확대해 다시 보냅니다.'
            : '공유 즉시 순위표 화면을 서버로 보내 판독합니다.'} 1~30위를 모두 읽으면 공유가 종료됩니다.</p>
          {message === 'stopped' && progress.count > 0 && <p className="muted" role="status">판독을 멈췄어요. {progress.count}명까지 읽었습니다.</p>}
          {message && message !== 'complete' && message !== 'stopped' && <p className="ocr-error" role="status">{message}</p>}
        </>
      )}
      <video ref={videoRef} autoPlay muted playsInline hidden={phase !== 'sharing'} aria-label="공유 중인 창 미리보기" />
    </div>
  )
}
