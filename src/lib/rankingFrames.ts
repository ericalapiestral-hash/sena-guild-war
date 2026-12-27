import type { OcrRow } from './ocr'
import { createFastRanking, type FastReading } from './fastRanking.ts'
import { createScrollSampler, LAST_RANK, scanCanvas, type CardLayout, type ScanCanvas } from './rankingScan.ts'

export type ScanState = { rows: OcrRow[]; nearEnd: boolean }
export type Snapshot = {
  id: number
  file: Blob
  count: number
  layout?: CardLayout
  local?: OcrRow[]
  guildScore?: number
  needsServer: boolean
}
export type FrameCommand =
  | { type: 'start'; roster?: string[] }
  | { type: 'frame'; frame: VideoFrame; state: ScanState }
  | { type: 'release'; id: number }
export type FrameEvent =
  | { type: 'snapshot'; capture: Snapshot }
  | { type: 'processed' | 'unavailable' | 'failed' }

export async function encodeFrame(canvas: ScanCanvas): Promise<Blob> {
  if ('convertToBlob' in canvas) return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.96 })
  // 워커가 없는 환경에서는 선택된 장만 즉시 인코딩한다. 재생 중 toBlob이
  // 유휴 시간을 기다리면서 다음 구간까지 밀려나는 경우를 피한다.
  const prefix = 'data:image/jpeg;base64,'
  const url = canvas.toDataURL('image/jpeg', 0.96)
  if (!url.startsWith(prefix)) throw new Error('캡처 실패')
  const binary = atob(url.slice(prefix.length))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: 'image/jpeg' })
}

// 새 줄이 아직 한두 개뿐이고 일부 글자가 잘린 중간 프레임도 활용한다.
// 스크롤 위치가 달라져도 순위·닉네임·점수가 모두 같은 줄만 보완한다.
export function createRowEvidence() {
  const previous = new Map<number, { row: OcrRow; top: number }>()
  return (rows: OcrRow[], top: number, known: OcrRow[]) => rows.filter(row => {
    const { rank, matched, score } = row
    if (!rank || !matched || score === undefined ||
      known.some(k => k.rank === rank || k.matched === matched)) return false
    const last = previous.get(rank)
    if (last && last.row.matched === matched && last.row.score === score) {
      return Math.abs(top - last.top) > 0.003
    }
    previous.set(rank, { row, top })
    return false
  })
}

// 프레임마다 영상에서 한 번만 복사한다. 캔버스 인코딩과 AI 응답은 다음 프레임을 막지 않는다.
export function createFrameScanner(roster: string[] | undefined, emit: (event: FrameEvent) => void) {
  const sampler = createScrollSampler()
  const corroborate = createRowEvidence()
  const canvas = scanCanvas()
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('화면을 읽을 수 없어요.')
  const retained = new Map<number, () => void>()
  const submitted = new Map<number, OcrRow>()
  let fast: ReturnType<typeof createFastRanking> | undefined
  let fastWidth = 0
  let serial = 0
  let encoding = 0

  function release(id: number) {
    retained.get(id)?.()
    retained.delete(id)
  }

  const process = (source: HTMLVideoElement | VideoFrame, state: ScanState) => {
    const w = 'videoWidth' in source ? source.videoWidth : source.displayWidth
    const h = 'videoHeight' in source ? source.videoHeight : source.displayHeight
    if (!w || !h || encoding >= 8) return
    const scale = Math.min(1, 1920 / Math.max(w, h))
    const width = Math.round(w * scale), height = Math.round(h * scale)
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    ctx.drawImage(source, 0, 0, width, height)

    function inspect(centers: number[], layout?: CardLayout) {
      if (!roster) return
      try {
        const nativeWidth = layout ? Math.round(layout.scale * 1920) : width
        if (!fast || Math.abs(fastWidth - nativeWidth) > nativeWidth * 0.04) {
          fast = createFastRanking(roster, nativeWidth)
          fastWidth = nativeWidth
        }
        // 첫 장의 서버 응답이 오기 전에도 이미 확보한 맨 윗줄을 판별할 수 있다.
        return fast(canvas, centers, [...state.rows, ...submitted.values()], layout, serial === 0)
      } catch { /* 기기 판독을 지원하지 않는 경우 AI 판독으로 이어간다. */ }
    }

    let local: FastReading | undefined
    let extra: OcrRow[] = []
    const frame = sampler(canvas, performance.now(), state.nearEnd, (centers, layout) => {
      local = inspect(centers, layout)
      if (local && !local.complete) extra = corroborate(local.rows, centers[0], state.rows)
      return !!local?.complete
    })
    if (frame) local ??= inspect(frame.centers, frame.layout)
    else if (extra.length) local = { rows: extra, complete: true }
    else return
    const rows = local?.rows ?? []
    // 카드를 잘라내는 경계가 변해도 동일한 기록을 매번 인코딩하지 않는다.
    if (local?.complete && rows.every(r => {
      const old = submitted.get(r.rank!)
      return old && old.matched === r.matched && old.score === r.score
    })) return
    const id = ++serial
    for (const row of rows) submitted.set(row.rank!, row)
    retained.set(id, () => {
      frame?.release()
      for (const row of rows) if (submitted.get(row.rank!) === row) submitted.delete(row.rank!)
    })
    retained.delete(id - 48)
    const capture = { id, count: frame?.count ?? rows.length, layout: frame?.layout, local: local?.rows,
      guildScore: local?.guildScore, needsServer: id === 1 || !local?.complete }
    encoding++
    void encodeFrame(canvas).then(file => emit({ type: 'snapshot', capture: { ...capture, file } }))
      .catch(() => {
        release(id)
        emit({ type: 'failed' })
      }).finally(() => { encoding-- })
  }
  return { process, release }
}

export function frameState(rows: OcrRow[]): ScanState {
  const ranks = new Set(rows.map(r => r.rank))
  const nearEnd = !ranks.has(LAST_RANK) && (ranks.has(LAST_RANK - 1) || ranks.has(LAST_RANK - 2))
  // 인식 후보, 캡처 원문 등은 매 프레임 복사하지 않는다.
  return { rows: rows.map(({ rank, matched, score }) => ({
    rank, matched, score, readName: '', raw: '', confidence: 1,
  })), nearEnd }
}
