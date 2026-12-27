import type { OcrRow } from './ocr'

export const LAST_RANK = 30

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
function newRowCount(lines: Signature[], seen: Set<Signature[]>) {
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

/** 새 줄이 세 개 모이면 읽는다. 끝 순위에 도달한 경우엔 한 줄만 바뀌어도 즉시 읽는다. */
export function createRowTracker() {
  const seen = new Set<Signature[]>()
  let previous: Signature[] = []
  let capturedHere = false
  let settledAt = 0
  return (lines: Signature[], now: number, nearEnd = false) => {
    if (lines.length !== previous.length || lines.some((line, i) => !sameRow(line, previous[i]))) {
      settledAt = now
      capturedHere = false
    }
    previous = lines
    if (!lines.length || capturedHere) return
    const added = newRowCount(lines, seen)
    if (!added || (!nearEnd && added < 3 && now - settledAt < 300)) return
    capturedHere = true
    seen.add(lines)
    return { count: lines.length, release: () => seen.delete(lines) }
  }
}

export function createScrollSampler() {
  const canvas = document.createElement('canvas')
  canvas.width = WIDTH
  canvas.height = HEIGHT
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('화면 분석을 시작할 수 없어요.')
  const track = createRowTracker()
  return (source: HTMLVideoElement | HTMLCanvasElement, now: number, nearEnd = false) => {
    const w = 'videoWidth' in source ? source.videoWidth : source.width
    const h = 'videoHeight' in source ? source.videoHeight : source.height
    ctx.drawImage(source, w * 0.55, h * 0.22, w * 0.352, h * 0.508, 0, 0, WIDTH, HEIGHT)
    const data = ctx.getImageData(0, 0, WIDTH, HEIGHT).data
    const lines = rowCenters(data)
    const frame = track(visibleRows(data, lines), now, nearEnd)
    if (frame) return { ...frame, centers: lines.map(y => 0.22 + (y + 0.5) * 0.508 / HEIGHT) }
  }
}
