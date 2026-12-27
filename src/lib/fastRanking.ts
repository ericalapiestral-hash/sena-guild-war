import type { OcrRow } from './ocr'
import { LAST_RANK, scanCanvas, type CardLayout, type ScanCanvas } from './rankingScan.ts'

// 게임의 공성전 목록 전용. 모호한 글자나 다른 레이아웃은 기존 AI 판독에 넘긴다.
type ReadLine = { rank?: number; name?: string; score?: number }
export type FastReading = { rows: OcrRow[]; complete: boolean; guildScore?: number }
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
    ink[i] = white ? Number(Math.min(r, g, b) > threshold && Math.max(r, g, b) - Math.min(r, g, b) < 20)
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
  const byLabel = new Map<string, Shape[]>()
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
      if (!s) continue
      // 여러 글꼴 이름이 같은 기본 글꼴로 대체되는 기기에서는 똑같은 획을
      // 매 프레임마다 중복 비교하지 않는다.
      const variants = byLabel.get(label) ?? []
      if (variants.some(v => v.ratio === s.ratio && v.cells.every((n, i) => n === s.cells[i]))) continue
      variants.push(s)
      byLabel.set(label, variants)
      result.push({ label, ...s })
    }
  }
  return result
}

// 닉네임은 왼쪽 정렬이다. 이름 뒤의 넓은 공백을 지나 나타나는 커서와
// 그 그림자까지 글자로 압축하면 매번 포인터가 있는 줄 하나가 사라진다.
export function nameEnd({ ink, width, height }: Mask) {
  let last = -1
  for (let x = 0; x < width; x++) {
    if (last >= 0 && x - last > height * 0.72) return last + 1
    for (let y = 0; y < height; y++) {
      if (ink[y * width + x]) {
        last = x
        break
      }
    }
  }
  return width
}

// 숫자 사이의 빈 열이 압축 과정에서 사라져도 각 자리를 따로 검증한다.
export function readDigits(line: Mask, read: (part: Shape) => string | undefined) {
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
      // 보통 한 자리의 폭은 높이의 0.7배 안팎이고, 쉼표 사이에는 최대 세 자리다.
      const parts = glyph.ratio < 1.12 ? 1 : Math.round(glyph.ratio / 0.74)
      if (parts > 3) return
      const edge = (i: number) => start + Math.round((x - start) * i / parts)
      for (let i = 0; i < parts; i++) {
        const part = parts === 1 ? glyph : shape(line, 14, edge(i), edge(i + 1))
        if (!part || part.height < glyph.height * 0.85) return
        const digit = read(part)
        if (!digit) return
        text += digit
      }
    }
    start = -1
  }
  return parseDigits(text)
}

// 기기 기본 글꼴의 6·9는 끝이 휘어 있다. 게임처럼 끝이 대각선인
// 형태도 원과 직선으로 그려서 대조한다. 한 모양을 반 바퀴 돌리면 9가 된다.
function addDiagonalDigits(ctx: Context, digits: Sample[], ranks: Sample[]) {
  for (const label of ['6', '9']) {
    ctx.save()
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, 40, 40)
    ctx.translate(20, 20)
    if (label === '9') ctx.rotate(Math.PI)
    ctx.lineWidth = 3.6
    ctx.beginPath()
    ctx.arc(0, 5, 6.6, 0, 2 * Math.PI)
    ctx.moveTo(-5.7, 1.6)
    ctx.lineTo(4.2, -12.6)
    ctx.stroke()
    ctx.restore()
    const line = mask(ctx.getImageData(0, 0, 40, 40))
    digits.push({ label, ...shape(line, 14)! })
    ranks.push({ label, ...shape(line, 24)! })
  }
}

// 밝기에 따라 못 읽는 경우는 허용하되, 서로 다른 값이 나오면 AI로 넘긴다.
export function consistentRead<T>(thresholds: number[], read: (threshold: number) => T | undefined) {
  let result: T | undefined
  for (const threshold of thresholds) {
    const value = read(threshold)
    if (value === undefined) continue
    if (result !== undefined && value !== result) return
    result = value
  }
  return result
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
  const zoom = width < 1152 ? 2 : 1
  const scaled = (sizes: number[]) => sizes.flatMap(size => fonts.map(font =>
    font.replace('32px', size * width * zoom / 1920 + 'px')))
  const digits = samples(ctx, Array.from('0123456789'), scaled([32, 34, 36]), 14)
  const ranks = samples(ctx, Array.from({ length: LAST_RANK }, (_, i) => String(i + 1)), scaled([40, 48, 55]), 24)
  addDiagonalDigits(ctx, digits, ranks)
  const readDigit = (part: Shape) => identify(part, digits, 0.77, 0.022)
  const size = 28 * width / 1920
  const names = samples(ctx, [...new Set(roster)], [
    `bold ${size}px sans-serif`, 'bold 29px sans-serif', `bold ${size}px "Malgun Gothic", sans-serif`,
    'bold 31px "Noto Sans CJK KR", sans-serif', 'bold 32px "Malgun Gothic", sans-serif',
    '700 30px "Pretendard Variable", sans-serif', `bold ${size}px "Noto Sans KR", sans-serif`,
  ], 48)
  return (frame: ScanCanvas, centers: number[], known: OcrRow[] = [],
    layout?: CardLayout, first = false): FastReading | undefined => {
    const scale = layout?.scale ?? frame.width / 1920
    const left = layout ? layout.right - 1737 * scale : 0
    if (!centers.length || scale < 0.46 || (!layout && Math.abs(frame.height / scale - 1080) > 85)) return
    // 작은 창의 10여 픽셀짜리 숫자는 획을 이진화하기 전에 두 배로 보간한다.
    // 글꼴 표본을 만든 캔버스를 재사용하고 순위표 부분만 확대한다.
    const x0 = zoom === 1 ? 0 : Math.floor(left + 800 * scale)
    const y0 = zoom === 1 ? 0 : Math.floor(centers[0] * frame.height - 56 * scale)
    if (zoom !== 1) {
      const w = Math.ceil(940 * scale)
      const h = Math.ceil((centers[centers.length - 1] - centers[0]) * frame.height + 112 * scale)
      if (canvas.width !== w * zoom) canvas.width = w * zoom
      if (canvas.height !== h * zoom) canvas.height = h * zoom
      ctx.drawImage(frame, x0, y0, w, h, 0, 0, canvas.width, canvas.height)
    }
    const src = zoom === 1 ? frame.getContext('2d') : ctx
    if (!src) return
    // 1920×1080 공성전 기준 가로 위치. 세로 위치는 스크롤에 따라 매 프레임 새로 검출한다.
    const lines = centers.map(y => {
      const area = (x: number, dy: number, w: number, h: number) =>
        src.getImageData(Math.round((left + x * scale - x0) * zoom), Math.round((y * frame.height + dy * scale - y0) * zoom),
          Math.round(w * scale * zoom), Math.round(h * scale * zoom))
      const score = area(1444, -22, 284, 44)
      const name = area(1059, -42, 374, 44)
      const rank = area(814, -28, 111, 56)
      return {
        // 밝은 훈장 장식은 제외하고, 두 자리 순위는 글자별 대조로 보완한다.
        rank: consistentRead([194, 204, 222, 230], threshold => {
          const line = mask(rank, true, threshold)
          const full = identify(shape(line, 24), ranks, 0.76, 0.02)
          if (full) return Number(full)
          const value = readDigits(line, readDigit)
          if (value && value >= 10 && value <= LAST_RANK) return value
        }),
        name: consistentRead([142, 110, 175], threshold => {
          const line = mask(name, false, threshold)
          return identify(shape(line, 48, 0, nameEnd(line)), names, 0.72, 0.04)
        }),
        score: consistentRead([142, 110, 175], threshold => readDigits(mask(score, false, threshold), readDigit)),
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
    const complete = !conflict && rows.length === lines.length && rows.length > 0
    // 첫 장만 왼쪽 길드 점수도 독립적으로 읽는다. 밝기가 다른 두 마스크에서
    // 모두 같은 수치가 나온 경우에만 30명의 합계를 대조하는 데 쓴다.
    let guildScore: number | undefined
    if (first && layout && complete && zoom === 1 && left + 436 * scale >= 0) {
      const middle = (layout.top + layout.bottom) / 2
      const panel = src.getImageData(Math.round(left + 436 * scale), Math.round(middle + 208 * scale),
        Math.round(183 * scale), Math.round(43 * scale))
      const a = readDigits(mask(panel, true, 194), readDigit)
      if (a && a === readDigits(mask(panel, true, 215), readDigit)) guildScore = a
    }
    return { rows, complete, guildScore }
  }
}
