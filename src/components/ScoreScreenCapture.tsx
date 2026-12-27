import { useEffect, useRef, useState } from 'react'
import { MAX_PARALLEL_READS, mergeScreenRows, OcrBatch, type OcrRow } from '../lib/ocr'
import { LAST_RANK, matchesGuildScore, scanProgress, type CardLayout } from '../lib/rankingScan'
import { encodeFrame, frameState } from '../lib/rankingFrames'
import { startRankingFeed } from '../lib/rankingFeed'

type ReadFrame = (file: Blob, signal: AbortSignal, batch: OcrBatch) => Promise<OcrRow[]>
type Pending = { count: number; ranks: Set<number> }

type Instant = { roster: string[]; record: (file: Blob, rows: OcrRow[], guildScore?: number) => void }
type Capture = {
  file: Blob
  count: number
  release: () => void
  local?: OcrRow[]
  guildScore?: number
  layout?: CardLayout
  retry?: boolean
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
    return await encodeFrame(canvas)
  } finally {
    bitmap.close()
  }
}

// 판독이 몇 초씩 걸려도 그 사이에 지나가는 행은 계속 수집한다.
// 응답이 도착한 순서대로 합치고 완료·중지 시 남은 대기열과 진행 중인 요청을 모두 취소한다.
function watchRanking(video: HTMLVideoElement, signal: AbortSignal, initial: OcrRow[], read: ReadFrame,
  onRows: (rows: OcrRow[]) => void, onPending: (pending: Pending) => void, finish: (reason: string) => void,
  hint: (text: string) => void, instant?: Instant) {
  const batch = new OcrBatch(signal)
  const queue: Capture[] = []
  let retries = 0
  let merged = initial
  const active = new Set<Capture>()
  let lastCapture = performance.now()
  let state = frameState(initial)

  // 대조 중인 후보는 화면에만 표시한다. 완료 인원이나 적용할 점수에는 포함하지 않는다.
  function showPending() {
    const ranks = new Set<number>()
    for (const item of [...active, ...queue]) {
      for (const row of item.local ?? []) if (row.rank) ranks.add(row.rank)
    }
    onPending({ count: queue.length + active.size, ranks })
  }

  function accept(added: OcrRow[]) {
    hint('')
    merged = mergeScreenRows(merged, added)
    // 첫 장의 응답만 늦는 경우, 기기에서 따로 읽은 길드 점수와 30명 전원이
    // 일치하면 공유를 끝낸다. 합계가 다르거나 불확실한 화면은 계속 기다린다.
    if (instant && !queue.length && active.size === 1 && merged.length < LAST_RANK) {
      const [first] = active
      if (first.local && first.guildScore !== undefined && merged.length + first.local.length >= LAST_RANK) {
        const combined = mergeScreenRows(merged, first.local)
        if (matchesGuildScore(combined, first.guildScore)) {
          instant.record(first.file, first.local, first.guildScore)
          merged = combined
        }
      }
    }
    onRows(merged)
    state = frameState(merged)
    const { complete } = scanProgress(merged)
    // 순위 숫자만 채워지고 명단에 못 붙은 줄이 있으면 진행 중인 확대 판독까지 기다린다.
    if (complete && (!active.size || merged.every(r => r.matched))) finish('complete')
  }

  async function drain() {
    if (active.size >= MAX_PARALLEL_READS) return
    let item: Capture | undefined
    try {
      while (!signal.aborted && queue.length) {
        item = queue.shift()!
        active.add(item)
        const server = await read(item.file, signal, batch).catch(() => [])
        if (signal.aborted) return
        // 한 줄 때문에 AI로 넘어간 장도 나머지 줄의 기기 판독은 버리지 않는다.
        const added = item.local?.length ? mergeScreenRows(server, item.local) : server
        if (!server.length && added.length) instant?.record(item.file, added, item.guildScore)
        if (added.length) {
          accept(added)
          if (signal.aborted) return
        } else {
          hint('이 구간은 읽지 못했어요. 공유는 유지되니 순위표를 계속 보여 주세요.')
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
        active.delete(item)
        showPending()
      }
    } finally {
      if (item) active.delete(item)
      if (!signal.aborted && !active.size && !queue.length && scanProgress(merged).complete) finish('complete')
      if (signal.aborted && !active.size) await batch.worker?.terminate().catch(() => {})
    }
  }

  startRankingFeed(video, {
    signal, roster: instant?.roster, state: () => state,
    interrupted: () => hint('화면이 잠시 끊겼어요. 읽은 기록은 유지하고 다음 화면을 기다립니다.'),
    capture: ({ file, count, layout, local, guildScore, needsServer }, release) => {
      if (signal.aborted) return
      lastCapture = performance.now()
      hint('')
      if (!needsServer && local?.length && instant) {
        instant.record(file, local)
        accept(local)
        return
      }
      if (queue.length >= 15) queue.pop()?.release()
      queue.push({ file, count, layout, local, guildScore, release })
      showPending()
      void drain()
    },
  })
  // 탭이나 게임 창을 바꾸는 동안 빈 화면이 이어져도 판독은 재개할 수 있게 한다.
  const timer = window.setInterval(() => {
    const elapsed = performance.now() - lastCapture
    if (!active.size && elapsed > 120_000) {
      finish('2분 동안 새 순위가 없어 공유를 종료했어요. 읽은 결과는 유지됩니다.')
    } else if (!active.size && elapsed > 4_000 && !merged.length) {
      hint('순위표를 찾고 있어요. 직전 길드원 랭킹에서 순위와 점수가 함께 보이게 해 주세요.')
    }
  }, 1000)
  signal.addEventListener('abort', () => {
    window.clearInterval(timer)
    queue.length = 0
    if (!active.size) void batch.worker?.terminate().catch(() => {})
  }, { once: true })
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
  const [{ count: pending, ranks: reading }, setPending] = useState<Pending>({ count: 0, ranks: new Set() })
  const [quick, setQuick] = useState(true)
  const [message, setMessage] = useState('')
  const [hint, setHint] = useState('')
  const progress = scanProgress(rows)
  useEffect(() => () => session.current?.abort(), [])

  function stop(reason: string) {
    session.current?.abort()
    session.current = null
    setPending({ count: 0, ranks: new Set() })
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
    setHint('')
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
      watchRanking(video, signal, rows, onRead, onRows, setPending, stop, setHint, quick ? instant : undefined)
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
              {hint || (pending && (progress.ranks.has(LAST_RANK) || reading.has(LAST_RANK)) ? '30위까지 도착했어요. 남은 판독을 기다려 주세요.'
                : !pending && progress.gaps.length ? `빠진 순위 ${progress.gaps.join(', ')}위 구간을 다시 보여 주세요.`
                : reading.size ? '점선은 대조 중인 순위예요. 계속 내려도 됩니다.'
                : '순위표를 천천히 내리세요. 1~30위를 모두 읽으면 공유가 종료됩니다.')}
            </p>
            {(progress.numbered || reading.size > 0) && <div className="ocr-rank-grid" aria-label="순위별 판독 상태">
              {Array.from({ length: LAST_RANK }, (_, i) => i + 1).map(rank => (
                <span key={rank} className={progress.ranks.has(rank) ? 'done' : reading.has(rank) ? 'reading'
                  : !pending && progress.gaps.includes(rank) ? 'gap' : ''}>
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
