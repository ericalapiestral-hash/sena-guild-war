import type { OcrRow } from './ocr'
import { LAST_RANK, scanCanvas, type CardLayout, type ScanCanvas } from './rankingScan.ts'

// 게임의 공성전 목록 전용. 모호한 글자나 다른 레이아웃은 기존 AI 판독에 넘긴다.
type ReadLine = { rank?: number; name?: string; score?: number }
export type FastReading = { rows: OcrRow[]; complete: boolean }
export function fastRows(lines: ReadLine[]): OcrRow[] | undefined {
  const rows = partialRows(lines)
  if (rows.length && rows.length === lines.length) return rows
}

// 순위와 행 간격이 일치해야 다른 줄을 보완할 근거가 된다. 빈 줄은 추측하지 않는다.
export function partialRows(lines: ReadLine[]): OcrRow[] {
  if (lines.length < 3 || lines.length > 5) return []
  const out: OcrRow[] = []
  // 하나의 잘못된 순위가 전체 화면을 무효화하지 않도록 세 줄 이상이 일치하는지 본다.
  const starts = lines.map(({ rank }, i) => rank ? rank - i : undefined)
  const agreed = starts.find(start => start !== undefined &&
    starts.filter((n, i) => n === start && lines[i].name && lines[i].score !== undefined).length >= 3)
  let offset = agreed
  for (const [i, { rank, name, score }] of lines.entries()) {
    if (!rank || (agreed !== undefined && rank - i !== agreed)) continue
    if (rank < 1 || rank > LAST_RANK || !Number.isInteger(rank)) return []
    offset ??= rank - i
    if (offset !== rank - i) return []
    if (!name || score === undefined || !Number.isSafeInteger(score) || score < 0) continue
    if (out.some(row => row.matched === name)) return []
    const prev = out[out.length - 1]
    if (prev && prev.score! < score) return []
    out.push({ rank, matched: name, readName: name, score, confidence: 1,
      raw: `${rank}위 · ${name}   ${score.toLocaleString()}` })
  }
  return out.length >= 2 ? out : []
}

export function parseDigits(s: string) {
  if (!/^(?:0|[1-9]\d{0,2}(?:,\d{3}){0,4})$/.test(s)) return
  return Number(s.replace(/,/g, ''))
}

type Mask = { width: number; height: number; ink: Uint8Array }
type Shape = { ratio: number; cells: Float32Array; top: number; height: number }
type Sample = Shape & { label: string }
type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

function mask({ data, width, height }: ImageData, white = false, threshold = 142): Mask {
  const ink = new Uint8Array(width * height)
  for (let i = 0; i < ink.length; i++) {
    // 스크롤 경계에서 카드 위를 가리는 어두운 구분선
    if (!white && i % width === 0 && data[(i + width - 2) * 4 + 1] < 100) {
      i += width - 1
      continue
    }
    const p = i * 4
    const r = data[p], g = data[p + 1], b = data[p + 2]
    // 금·은·동 배경의 장식과 닉네임 밑의 보라색 길드명 제외
    ink[i] = white ? Number(Math.min(r, g, b) > 194 && Math.max(r, g, b) - Math.min(r, g, b) < 20)
      : Number(Math.max(r, g, b) < threshold)
  }
  return { width, height, ink }
}

// 잉크가 있는 범위만 같은 크기의 격자로 압축해 글꼴과 해상도 차이를 흡수한다.
function shape({ width, height, ink }: Mask, columns: number, from = 0, to = width): Shape | undefined {
  let l = to, r = from, t = height, b = 0
  for (let y = 0; y < height; y++) {
    for (let x = from; x < to; x++) {
      if (ink[y * width + x]) {
        l = Math.min(l, x)
        r = Math.max(r, x)
        t = Math.min(t, y)
        b = Math.max(b, y)
      }
    }
  }
  const w = r - l + 1, h = b - t + 1
  if (h < 3 || w < 2) return
  const cells = new Float32Array(columns * 16)
  // 선 하나가 셀 경계에 걸려도 급격히 달라지지 않도록 인접한 네 칸으로 분배한다.
  for (let y = t; y <= b; y++) {
    const v = (y - t) * 15 / (h - 1)
    const j = Math.floor(v), dy = v - j
    for (let x = l; x <= r; x++) {
      if (!ink[y * width + x]) continue
      const u = (x - l) * (columns - 1) / (w - 1)
      const i = Math.floor(u), dx = u - i
      const k = j * columns + i
      cells[k] += (1 - dx) * (1 - dy)
      if (dx) cells[k + 1] += dx * (1 - dy)
      if (dy) cells[k + columns] += (1 - dx) * dy
      if (dy && dx) cells[k + columns + 1] += dx * dy
    }
  }
  let norm = 0
  for (const v of cells) norm += v * v
  norm = Math.sqrt(norm)
  for (let i = 0; i < cells.length; i++) cells[i] /= norm
  return { cells, ratio: w / h, top: t, height: h }
}

// 획의 분포를 비교한다. 같은 글꼴의 변형끼리 경쟁하지 않도록 서로 다른 후보 두 개만 남긴다.
function identify(input: Shape | undefined, samples: Sample[], min: number, margin: number) {
  if (!input) return
  let first = 0, second = 0, label = ''
  for (const sample of samples) {
    const delta = Math.abs(Math.log(input.ratio / sample.ratio))
    if (delta > 0.48) continue
    let sim = -delta * 0.14
    for (let i = 0; i < input.cells.length; i++) sim += input.cells[i] * sample.cells[i]
    if (sim > first) {
      if (sample.label !== label) second = first
      first = sim
      label = sample.label
    } else if (sample.label !== label && sim > second) second = sim
  }
  if (first >= min && first - second >= margin) return label
}

function samples(ctx: Context, labels: string[], fonts: string[], columns: number) {
  const result: Sample[] = []
  for (const font of fonts) {
    ctx.font = font
    for (const label of labels) {
      if (!label) continue
      const w = Math.ceil(ctx.measureText(label).width) + 16
      if (w > ctx.canvas.width) continue
      ctx.fillStyle = 'white'
      ctx.fillRect(0, 0, w, 80)
      ctx.fillStyle = 'black'
      ctx.fillText(label, 8, 60)
      const s = shape(mask(ctx.getImageData(0, 0, w, 80)), columns)
      if (s) result.push({ label, ...s })
    }
  }
  return result
}

function scoreOf(line: Mask, digits: Sample[]) {
  const { ink, width, height } = line
  let start = -1, text = ''
  for (let x = 0; x <= width; x++) {
    let count = 0
    if (x < width) for (let y = 0; y < height; y++) count += ink[y * width + x]
    if (count && start < 0) start = x
    if (count || start < 0) continue
    const glyph = shape(line, 14, start, x)
    if (!glyph) return
    if (glyph.top >= height / 2 && x - start <= height * 0.22) text += ','
    else {
      if (glyph.height < height * 0.4) return
      const digit = identify(glyph, digits, 0.77, 0.022)
      if (!digit) return
      text += digit
    }
    start = -1
  }
  return parseDigits(text)
}

// 명단을 현재 기기의 글꼴로 한 번만 그린다. 순위·점수는 명단과 독립적으로 읽는다.
export function createFastRanking(roster: string[], width: number) {
  const canvas = scanCanvas()
  canvas.width = 920
  canvas.height = 80
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('글꼴 대조를 시작할 수 없어요.')
  const fonts = ['32px Arial', 'bold 32px Arial', '32px sans-serif', 'bold 32px sans-serif',
    '500 32px "Pretendard Variable", sans-serif', '500 32px "Noto Sans CJK KR", sans-serif']
  const scaled = (sizes: number[]) => sizes.flatMap(size => fonts.map(font =>
    font.replace('32px', size * width / 1920 + 'px')))
  const digits = samples(ctx, Array.from('0123456789'), scaled([32, 34, 36]), 14)
  const ranks = samples(ctx, Array.from({ length: LAST_RANK }, (_, i) => String(i + 1)), scaled([40, 48, 55]), 24)
  const size = 28 * width / 1920
  const names = samples(ctx, [...new Set(roster)], [
    `bold ${size}px sans-serif`, 'bold 29px sans-serif', `bold ${size}px "Malgun Gothic", sans-serif`,
    '700 30px "Pretendard Variable", sans-serif', `bold ${size}px "Noto Sans KR", sans-serif`,
  ], 48)
  return (frame: ScanCanvas, centers: number[], known: OcrRow[] = [], layout?: CardLayout): FastReading | undefined => {
    const scale = layout?.scale ?? frame.width / 1920
    const left = layout ? layout.right - 1737 * scale : 0
    if (scale < 0.46 || (!layout && Math.abs(frame.height / scale - 1080) > 85)) return
    const src = frame.getContext('2d')
    if (!src) return
    // 1920×1080 공성전 기준 가로 위치. 세로 위치는 스크롤에 따라 매 프레임 새로 검출한다.
    const lines = centers.map(y => {
      const area = (x: number, dy: number, w: number, h: number) =>
        src.getImageData(Math.round(left + x * scale), Math.round(y * frame.height + dy * scale),
          Math.round(w * scale), Math.round(h * scale))
      // 작은 글자의 붙은 획과 흐린 획을 서로 다른 밝기에서 읽고, 값이 갈리면 AI로 보낸다.
      const scores = new Set<number>()
      const score = area(1444, -22, 284, 44)
      for (const threshold of [142, 110, 175]) {
        const value = scoreOf(mask(score, false, threshold), digits)
        if (value !== undefined) scores.add(value)
      }
      return {
        rank: Number(identify(shape(mask(area(814, -28, 111, 56), true), 24), ranks, 0.76, 0.02)),
        name: identify(shape(mask(area(1058, -42, 375, 44)), 48), names, 0.72, 0.04),
        score: scores.size === 1 ? [...scores][0] : undefined,
      }
    })
    // 맨 위 닉네임이 잘려도 이미 같은 순위와 점수를 읽었다면 그 한 줄만 제외한다.
    const top = lines[0]
    if (top && centers[0] < 0.27 && !top.name && top.rank && top.score !== undefined
      && known.some(r => r.rank === top.rank && r.score === top.score)) lines.shift()
    const rows = partialRows(lines)
    const conflict = rows.some(r => known.some(k =>
      (k.rank === r.rank && (k.matched !== r.matched || k.score !== r.score))
      || (k.matched === r.matched && k.rank !== undefined && k.rank !== r.rank)))
    return { rows, complete: !conflict && rows.length === lines.length && rows.length > 0 }
  }
}
