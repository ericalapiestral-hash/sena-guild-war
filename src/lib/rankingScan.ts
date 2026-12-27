import type { OcrRow } from './ocr'

export const LAST_RANK = 30

// 첫 화면의 AI 대조를 기다리지 않아도 되는 조건. 빠진 순위나 중복,
// 미확정 닉네임, 점수 역전이 있으면 총합만 같아도 완료하지 않는다.
export function matchesGuildScore(rows: OcrRow[], total: number) {
  if (rows.length !== LAST_RANK || new Set(rows.map(r => r.matched)).size !== LAST_RANK) return false
  const ordered = [...rows].sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
  let sum = 0
  let last = Infinity
  for (const [i, row] of ordered.entries()) {
    if (row.rank !== i + 1 || !row.matched || row.issue || row.ambiguous || row.confidence !== 1 ||
      row.score === undefined || !Number.isSafeInteger(row.score) || row.score < 0 || row.score > last) return false
    sum += row.score
    last = row.score
  }
  return Number.isSafeInteger(sum) && sum === total
}

export type ScanCanvas = HTMLCanvasElement | OffscreenCanvas
export function scanCanvas(): ScanCanvas {
  return typeof document === 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas')
}

// 수치가 있는 서로 다른 사람만 센다. 30위 한 줄이나 하단의 내 순위로 완료하지 않는다.
export function scanProgress(rows: OcrRow[]) {
  const ranks = new Set<number>()
  const names = new Set<string>()
  const unranked = new Set<string>()
  for (const row of rows) {
    if (!Number.isSafeInteger(row.score) || row.score! < 0) continue
    if (row.rank === undefined) {
      if (row.matched) unranked.add(row.matched)
      continue
    }
    const name = row.matched || (!row.reviewed && row.readName.trim())
    if (!name || names.has(name) || !Number.isInteger(row.rank) || row.rank < 1 || row.rank > LAST_RANK) continue
    ranks.add(row.rank)
    names.add(name)
  }
  const gaps = Array.from({ length: Math.max(0, ...ranks) }, (_, i) => i + 1).filter(i => !ranks.has(i))
  // 한도 소진으로 중간에 브라우저 판독으로 바뀔 수 있다. 앞 순위에 빈칸이 없을 때만
  // 순위가 없는 명단 일치 행을 덧센다. 임의로 이름에 순위를 부여하지는 않는다.
  for (const name of names) unranked.delete(name)
  const count = Math.min(LAST_RANK, ranks.size + (gaps.length ? 0 : unranked.size))
  return { count, complete: count === LAST_RANK, ranks, gaps, numbered: ranks.size > 0 }
}

// 게임 창의 닉네임·점수 영역만 작은 캔버스에 투영한다. 좌측 애니메이션과
// 하단 본인 행은 비교하지 않는다. 한 행의 높이는 이 좌표계에서 약 45px이다.
const WIDTH = 288
const HEIGHT = 216
const SCORE_X = 182
type Signature = Uint16Array

/** 점수 글자의 가로 명암 변화를 이용한다. 다른 배경색과 스크롤 위치에서도 행을 찾는다. */
function rowCenters(data: Uint8ClampedArray) {
  const centers: number[] = []
  let start = -1
  let end = -1
  for (let y = 0; y < HEIGHT; y++) {
    let edges = 0
    for (let x = SCORE_X; x < WIDTH - 2; x++) {
      const i = (y * WIDTH + x) * 4 + 1
      if (Math.abs(data[i] - data[i + 8]) > 65) edges++
    }
    if (edges >= 7) {
      if (start < 0) start = y
      end = y
    }
    if (start >= 0 && (y - end >= 3 || y === HEIGHT - 1)) {
      const center = Math.round((start + end) / 2)
      if (end - start >= 3 && end - start <= 18 && center >= 14 && center < HEIGHT - 7) centers.push(center)
      start = -1
    }
  }
  // 순위표가 아닌 화면은 자동 전송하지 않도록 일정 간격의 점수 열을 확인한다.
  const lines = centers.filter(y => centers.some(other => {
    const gap = Math.abs(y - other)
    return gap >= 29 && gap <= 57
  }))
  return lines.length < 3 ? [] : lines
}

export function visibleRows(data: Uint8ClampedArray, lines = rowCenters(data)): Signature[] {
  return lines.map(center => {
    // 글자 획의 세로 합을 쓰면 스크롤 중 1~2px 흔들리는 같은 줄을 알아볼 수 있다.
    const ink = new Uint16Array(WIDTH / 2 * 3)
    for (let x = 4; x < WIDTH - 3; x++) {
      const score = x >= SCORE_X
      const top = Math.max(0, center - (score ? 7 : 16))
      const bottom = Math.min(HEIGHT, center + (score ? 8 : 2))
      for (let y = top; y < bottom; y++) {
        const i = (y * WIDTH + x) * 4 + 1
        const band = Math.floor((y - top) * 3 / (bottom - top))
        ink[band * (WIDTH / 2) + (x >> 1)] += Math.abs(data[i] - data[i + 8])
      }
    }
    return ink
  })
}

function sameRow(a: Signature, b: Signature) {
  let diff = 0
  let total = 0
  for (let i = 0; i < a.length; i++) {
    diff += Math.abs(a[i] - b[i])
    total += a[i] + b[i]
  }
  return diff <= total * 0.16
}

// 숫자가 비슷한 한 줄만으로 중복이라고 판단하지 않는다. 스크롤 전후에 순서대로
// 이어지는 두 줄 이상이 일치해야 같은 구간으로 본다.
function newRowCount(lines: Signature[], seen: Iterable<Signature[]>) {
  const covered = new Set<number>()
  for (const frame of seen) {
    for (let shift = 2 - lines.length; shift <= frame.length - 2; shift++) {
      let adjacent = false
      for (let i = Math.max(0, -shift); i < lines.length && i + shift < frame.length; i++) {
        const matches = sameRow(lines[i], frame[i + shift])
        if (matches && adjacent) {
          covered.add(i - 1)
          covered.add(i)
        }
        adjacent = matches
      }
    }
  }
  return lines.length - covered.size
}

/** 서버 전송은 세 줄씩 묶되, 기기에서 확실히 읽은 줄과 마지막 순위는 즉시 받는다. */
export function createRowTracker() {
  const seen = new Set<Signature[]>()
  const missed = new Set<Signature[]>()
  let previous: Signature[] = []
  let capturedHere = false
  let settledAt = 0
  return (lines: Signature[], now: number, nearEnd = false, readEarly?: () => boolean) => {
    if (lines.length !== previous.length || lines.some((line, i) => !sameRow(line, previous[i]))) {
      settledAt = now
      capturedHere = false
    }
    previous = lines
    if (!lines.length || capturedHere) return
    const added = newRowCount(lines, seen)
    if (!added) return
    const retry = [...missed].find(frame => newRowCount(lines, [frame]) <= lines.length - 2)
    if (!retry && !nearEnd && added < 3 && now - settledAt < 300 && !readEarly?.()) return
    if (retry) missed.delete(retry)
    capturedHere = true
    seen.add(lines)
    if (seen.size > 48) seen.delete(seen.values().next().value!)
    return { count: lines.length, release: () => {
      seen.delete(lines)
      missed.add(lines)
      if (missed.size > 12) missed.delete(missed.values().next().value!)
    } }
  }
}

// 16:9 원본의 카드 오른쪽 끝은 x=1737, 한 줄 간격은 114px이다.
// 창 테두리와 검은 여백은 제외하고 실제 흰 카드들의 위치로 배율을 구한다.
export type CardLayout = { right: number; scale: number; top: number; bottom: number }

export function findCardLayout(data: Uint8ClampedArray, width: number, height: number): CardLayout | undefined {
  const edges = new Uint16Array(height)
  const votes = new Uint16Array(width + 1)
  let right = 0
  // 포인터와 글자가 나란히 있으면 흰 바탕이 길게 끊긴다. 카드 사이의
  // 가로 구분선은 그대로 두고 한 줄 안의 작은 장애물만 건너뛴다.
  const maxGap = Math.round(width * 0.04)
  for (let y = 0; y < height; y++) {
    let best = 0, light = 0, last = -width
    for (let x = Math.floor(width * 0.32); x < width; x++) {
      const i = (y * width + x) * 4
      if (data[i] < 230 || data[i + 1] < 230 || data[i + 2] < 230) continue
      if (x - last > maxGap) light = 0
      last = x
      if (++light > best) {
        best = light
        edges[y] = x + 1
      }
    }
    if (best < width * 0.145 || edges[y] < width * 0.56) edges[y] = 0
    else if (++votes[edges[y]] > votes[right]) right = edges[y]
  }
  if (!right || votes[right] < height * 0.12) return
  const bands: { top: number; bottom: number }[] = []
  let start = -1
  for (let y = 0; y <= height; y++) {
    // 점수 오른쪽 아래의 둥근 모서리도 같은 카드에 포함한다.
    if (y < height && Math.abs(edges[y] - right) <= width * 0.02) {
      if (start < 0) start = y
    } else if (start >= 0) {
      if (y - start >= height * 0.015) bands.push({ top: start, bottom: y })
      start = -1
    }
  }
  const n = bands.length
  if (n < 4 || n > 6) return
  // 첫 행의 위, 마지막 행의 아래가 잘려도 나머지 경계로 간격을 잰다.
  const pitch = ((bands[n - 1].top - bands[1].top) + (bands[n - 2].bottom - bands[0].bottom)) / (2 * (n - 2))
  if (pitch < width * 0.032 || pitch > width * 0.085) return
  for (let i = 1; i < n; i++) {
    const gap = bands[i].top - bands[i - 1].bottom
    if (gap <= 0 || gap > pitch * 0.21) return
    if (i < n - 1 && Math.abs(bands[i].bottom - bands[i].top - pitch * 106 / 114) > pitch * 0.1) return
  }
  const top = bands[0].top, bottom = bands[n - 1].bottom
  if (bottom - top < pitch * 4.2 || bottom - top > pitch * 5.1) return
  return { right, scale: pitch / 114, top, bottom }
}

function locateBoard(probe: ScanCanvas, source: ScanCanvas): CardLayout | undefined {
  const w = Math.min(source.width, 960)
  const ratio = source.width / w
  const h = Math.round(source.height / ratio)
  if (probe.width !== w) probe.width = w
  if (probe.height !== h) probe.height = h
  const ctx = probe.getContext('2d', { willReadFrequently: true })
  if (!ctx) return
  ctx.drawImage(source, 0, 0, w, h)
  const board = findCardLayout(ctx.getImageData(0, 0, w, h).data, w, h)
  if (!board) return
  const { right, scale, top, bottom } = board
  return { right: right * ratio, scale: scale * ratio, top: top * ratio, bottom: bottom * ratio }
}

export function createScrollSampler() {
  const probe = scanCanvas()
  const canvas = scanCanvas()
  canvas.width = WIDTH
  canvas.height = HEIGHT
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('화면 분석을 시작할 수 없어요.')
  const track = createRowTracker()
  return (source: HTMLVideoElement | ScanCanvas, now: number, nearEnd = false,
    readEarly?: (centers: number[], layout?: CardLayout) => boolean) => {
    const w = 'videoWidth' in source ? source.videoWidth : source.width
    const h = 'videoHeight' in source ? source.videoHeight : source.height
    const layout = 'videoWidth' in source ? undefined : locateBoard(probe, source)
    const x = layout ? layout.right - 681 * layout.scale : w * 0.55
    const y = layout ? (layout.top + layout.bottom) / 2 - 274 * layout.scale : h * 0.22
    const sw = layout ? 676 * layout.scale : w * 0.352
    const sh = layout ? 548 * layout.scale : h * 0.508
    ctx.drawImage(source, x, y, sw, sh, 0, 0, WIDTH, HEIGHT)
    const data = ctx.getImageData(0, 0, WIDTH, HEIGHT).data
    // 점수의 일부만 보일 때 이미 본 줄로 표시하면, 바로 다음 프레임에서
    // 글자가 온전히 보여도 놓친다. 실제 카드 끝을 기준으로 여유를 둔다.
    const lines = rowCenters(data).filter(line => !layout ||
      y + (line + 0.5) * sh / HEIGHT <= layout.bottom - 21 * layout.scale)
    if (lines.length < 3) {
      track([], now)
      return
    }
    const centers = lines.map(line => (y + (line + 0.5) * sh / HEIGHT) / h)
    const frame = track(visibleRows(data, lines), now, nearEnd,
      readEarly && (() => readEarly(centers, layout)))
    if (frame) return { ...frame, layout, centers }
  }
}
