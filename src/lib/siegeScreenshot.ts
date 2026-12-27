import type { OcrRow } from './ocr'

// 직접 올린 공성전 스크린샷에서만 사용한다. 밝은 카드들의 오른쪽 경계와
// 간격을 먼저 확인한다. 목록 아래 고정된 어두운 본인 행은 포함하지 않는다.
const LAST_RANK = 30
type ReadLine = { rank?: number; name?: string; score?: number; confidence?: number }

export function findCards({ data, width, height }: ImageData) {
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
  if (n < 3 || n > 6) return
  // 첫 행의 위, 마지막 행의 아래가 잘려도 나머지 경계로 간격을 잰다.
  const pitch = ((bands[n - 1].top - bands[1].top) + (bands[n - 2].bottom - bands[0].bottom)) / (2 * (n - 2))
  // 순위와 초상화 없이 이름부터 점수까지만 잘라 올리면 한 행이 폭의 약 17%다.
  if (pitch < width * 0.025 || pitch > width * 0.19) return
  for (let i = 1; i < n; i++) {
    const gap = bands[i].top - bands[i - 1].bottom
    if (gap <= 0 || gap > pitch * 0.21) return
    if (i < n - 1 && Math.abs(bands[i].bottom - bands[i].top - pitch * 106 / 114) > pitch * 0.1) return
  }
  const top = bands[0].top, bottom = bands[n - 1].bottom
  if (bottom - top < pitch * 2.25 || bottom - top > pitch * 5.1) return
  // 첫 행과 마지막 행은 잘릴 수 있어 안쪽 경계에서 중심을 구한다.
  const half = pitch * 53 / 114
  const centers = bands.map((band, i) => i === 0 ? band.bottom - half : band.top + half)
    .filter(y => y >= top + pitch * 0.19 && y <= bottom - pitch * 0.19)
  return { right, scale: pitch / 114, centers }
}

// 순위가 보이면 연속성을 확인한다. 순위 칸을 통째로 자른 경우는 모든 이름을 확인한다.
// 모르는 이름은 다른 길드원에게 임의로 붙이지 않고 직접 선택하도록 남긴다.
export function checkedRows(lines: ReadLine[]): OcrRow[] {
  if (lines.length < 3 || lines.length > 5) return []
  const names = new Set<string>()
  const result: OcrRow[] = []
  const ranked = lines.some(line => line.rank !== undefined)
  for (const [i, { rank, name, score, confidence }] of lines.entries()) {
    if (ranked && (!rank || rank > LAST_RANK || rank < 1 || !Number.isInteger(rank)
      || (i && rank !== lines[i - 1].rank! + 1))) return []
    if (score === undefined || score < 0 || !Number.isSafeInteger(score)
      || (i && score > lines[i - 1].score!)) return []
    if (name) {
      if (names.has(name)) return []
      names.add(name)
    }
    result.push({ rank, matched: name, readName: name ?? '', score, confidence: confidence ?? 0,
      raw: `${rank ? rank + '위 · ' : ''}${name || '(이름 확인)'}   ${score.toLocaleString()}` })
  }
  return names.size >= lines.length - (ranked ? 1 : 0) ? result : []
}

// 일부 숫자나 이름만 읽힌 캡처는 서버 판독까지 실패했을 때 확인용으로 남긴다.
// 누락된 숫자나 순위를 추정하지 않는다. 같은 이름이 둘이면 직접 선택하게 한다.
export function reviewRows(lines: ReadLine[]): OcrRow[] {
  const anchors = lines.filter(l => l.score !== undefined && l.name)
  const ranks = lines.flatMap(({ rank }, i) => rank ? [rank - i] : [])
  const consecutive = ranks.length >= 3 && new Set(ranks).size === 1
  if (new Set(anchors.map(l => l.name)).size < 2 && !consecutive) return []
  if (lines.filter(l => l.score !== undefined).length < 2) return []
  return lines.map(({ rank, name, score, confidence }) => {
    const unique = name && lines.filter(l => l.name === name).length === 1
    const matched = unique && (confidence ?? 0) >= 0.85 ? name : undefined
    return { rank: consecutive ? rank : undefined, matched, readName: name ?? '', score,
      confidence: confidence ?? 0, suggestion: matched ? undefined : name, review: true,
      raw: `${consecutive && rank ? rank + '위 · ' : ''}${name || '(이름 확인)'}   ${score?.toLocaleString() ?? '(점수 확인)'}` }
  })
}

function parseDigits(s: string) {
  if (!/^(?:0|[1-9]\d{0,2}(?:,\d{3}){0,4})$/.test(s)) return
  return Number(s.replace(/,/g, ''))
}

type Mask = { width: number; height: number; ink: Uint8Array }
type Shape = { ratio: number; cells: Float32Array; top: number; height: number }
type Sample = Shape & { label: string }
type Context = CanvasRenderingContext2D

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
  if (first >= min && first - second >= margin) return { label, confidence: first }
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
      // 글자마다 중복 비교하지 않는다.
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
function nameEnd({ ink, width, height }: Mask) {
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

function nameInk(line: Mask, scale: number) {
  const end = nameEnd(line)
  let bottom = line.height - 1
  const at = (y: number) => line.ink.subarray(y * line.width, y * line.width + end)
  while (bottom >= 0 && !at(bottom).some(Boolean)) bottom--
  const h = Math.round(11 * scale)
  if (bottom < h || end < 10 * scale) return
  const strip = new Float32Array(128)
  let start = end
  for (let y = bottom - h + 1; y <= bottom; y++) {
    const x = at(y).indexOf(1)
    if (x >= 0) start = Math.min(start, x)
  }
  for (let y = bottom - h + 1; y <= bottom; y++) {
    at(y).forEach((ink, x) => {
      if (ink) strip[Math.floor((x - start) / (3 * scale))] += ink
    })
  }
  const norm = Math.hypot(...strip)
  return norm ? strip.map(x => x / norm) : undefined
}

// 숫자 사이의 빈 열이 압축 과정에서 사라져도 각 자리를 따로 검증한다.
function readDigits(line: Mask, read: (part: Shape) => string | undefined) {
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

// 시스템 글꼴에 따라 1의 밑줄, 4의 세로획, 6과 9의 끝 모양이 다르다.
// 순위표 숫자의 획을 직접 그려 기기에 관계없이 같은 기준으로 대조한다.
function numberSamples(ctx: Context) {
  const paths = [
    'M10 2 C20 2 20 24 10 24 C0 24 0 2 10 2 Z',
    'M2 8 L9 2 H10 V24 M2 24 H17',
    'M2 8 C2 -1 16 0 15 8 Q15 12 3 24 H17',
    'M2 8 C3 -2 17 1 15 8 Q14 13 7 13 C21 12 17 24 9 24 Q3 24 2 19',
    'M14 26 V2 H13 L2 17 H19',
    'M16 2 H5 L3 12 C20 6 20 30 2 22',
    'M14 1 L3 14 A6.7 6.7 0 1 0 4 13',
    'M1 2 H16 L5 26',
    'M9 13 C0 12 1 2 9 2 C17 2 18 12 9 13 C0 14 0 24 9 24 C18 24 18 14 9 13',
    'M4 25 L15 12 A6.7 6.7 0 1 0 14 13',
  ]
  return paths.map((path, i) => {
    ctx.save()
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, 48, 60)
    ctx.translate(4, 4)
    ctx.scale(2, 2)
    ctx.lineWidth = 3.5
    ctx.lineJoin = 'round'
    ctx.stroke(new Path2D(path))
    ctx.restore()
    const line = mask(ctx.getImageData(0, 0, 48, 60))
    return { label: String(i), ...shape(line, 14)! }
  })
}

// 밝기에 따라 못 읽는 경우는 허용하되, 서로 다른 값이 나오면 사용하지 않는다.
function consistentRead<T>(thresholds: number[], read: (threshold: number) => T | undefined) {
  let result: T | undefined
  for (const threshold of thresholds) {
    const value = read(threshold)
    if (value === undefined) continue
    if (result !== undefined && value !== result) return
    result = value
  }
  return result
}

export function readSiegeCards(source: HTMLCanvasElement, roster: string[]): OcrRow[] {
  const probe = document.createElement('canvas')
  probe.width = Math.min(source.width, 960)
  const ratio = source.width / probe.width
  probe.height = Math.round(source.height / ratio)
  const small = probe.getContext('2d')
  if (!small) return []
  small.drawImage(source, 0, 0, probe.width, probe.height)
  const board = findCards(small.getImageData(0, 0, probe.width, probe.height))
  if (!board || board.centers.length < 3) return []
  const scale = board.scale * ratio
  let left = board.right * ratio - 1737 * scale
  if (scale < 0.46 || left + 1090 * scale < 0) return []
  const centers = board.centers.map(y => y * ratio)
  // 오른쪽 여백까지 잘린 표는 마지막 숫자의 실제 위치로 가로 기준을 맞춘다.
  if (board.right >= probe.width - 1) {
    const ctx = source.getContext('2d')
    if (!ctx) return []
    const w = Math.ceil(48 * scale)
    const margins = centers.map(y => {
      const { data } = ctx.getImageData(source.width - w, Math.round(y - 16 * scale), w, Math.round(32 * scale))
      let end = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 1] < 100) end = Math.max(end, (i / 4) % w + 1)
      }
      return w - end
    }).sort((a, b) => a - b)
    const gap = margins[Math.floor(margins.length / 2)]
    if (gap < scale || gap > 25 * scale) return []
    left = source.width - gap - 1718 * scale
  }
  const hasRank = left + 814 * scale >= 0
  const width = Math.round(1920 * scale)
  const canvas = document.createElement('canvas')
  canvas.width = 920
  canvas.height = 80
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return []
  const fonts = ['32px Arial', 'bold 32px Arial', '32px sans-serif', 'bold 32px sans-serif',
    '500 32px "Pretendard Variable", sans-serif', '500 32px "Noto Sans CJK KR", sans-serif']
  const zoom = width < 1450 ? 2 : 1
  const scaled = (sizes: number[]) => sizes.flatMap(size => fonts.map(font =>
    font.replace('32px', size * width * zoom / 1920 + 'px')))
  const digits = numberSamples(ctx)
  digits.push(...samples(ctx, Array.from('0123456789'), scaled([32, 34, 36]), 14))
  const ranks = hasRank ? samples(ctx, Array.from({ length: LAST_RANK }, (_, i) => String(i + 1)), scaled([40, 48, 55]), 24) : []
  const readDigit = (part: Shape) => identify(part, digits, 0.77, 0.022)?.label
  const size = 28 * width / 1920
  const names = samples(ctx, [...new Set(roster)], [
    `bold ${size}px sans-serif`, 'bold 29px sans-serif', `bold ${size}px "Malgun Gothic", sans-serif`,
    'bold 31px "Noto Sans CJK KR", sans-serif', 'bold 32px "Malgun Gothic", sans-serif',
    '700 30px "Pretendard Variable", sans-serif', `bold ${size}px "Noto Sans KR", sans-serif`,
  ], 48)
  // 작은 창의 10여 픽셀짜리 숫자는 획을 이진화하기 전에 두 배로 보간한다.
  // 글꼴 표본을 만든 캔버스를 재사용하고 순위표 부분만 확대한다.
  const x0 = zoom === 1 ? 0 : Math.floor(left + 800 * scale)
  const y0 = zoom === 1 ? 0 : Math.floor(centers[0] - 56 * scale)
  if (zoom !== 1) {
    const w = Math.ceil(940 * scale)
    const h = Math.ceil((centers[centers.length - 1] - centers[0]) + 112 * scale)
    if (canvas.width !== w * zoom) canvas.width = w * zoom
    if (canvas.height !== h * zoom) canvas.height = h * zoom
    ctx.drawImage(source, x0, y0, w, h, 0, 0, canvas.width, canvas.height)
  }
  const src = zoom === 1 ? source.getContext('2d') : ctx
  if (!src) return []
  // 1920×1080 공성전 기준 가로 위치. 세로 위치는 검출된 카드에 맞춘다.
  const lines = centers.map(y => {
    // 범위 밖 픽셀은 투명한 검정이다. 이를 카드의 어두운 구분선으로 오인하지 않게 자른다.
    const area = (x: number, dy: number, w: number, h: number) => {
      const from = Math.max(0, Math.round(left + x * scale))
      const to = Math.min(source.width, Math.round(left + (x + w) * scale))
      return src.getImageData((from - x0) * zoom, Math.round((y + dy * scale - y0) * zoom),
        (to - from) * zoom, Math.round(h * scale * zoom))
    }
    const score = area(1444, -22, 284, 44)
    const name = area(1059, -42, 374, 44)
    const rank = hasRank ? area(814, -28, 111, 56) : undefined
    let confidence = 0
    const nickname = consistentRead([142, 110, 175], threshold => {
      const line = mask(name, false, threshold)
      const match = identify(shape(line, 48, 0, nameEnd(line)), names, 0.72, 0.04)
      if (match) confidence = Math.max(confidence, match.confidence)
      return match?.label
    })
    return {
      // 밝은 훈장 장식은 제외하고, 두 자리 순위는 글자별 대조로 보완한다.
      rank: rank && consistentRead([194, 204, 222, 230], threshold => {
        const line = mask(rank, true, threshold)
        const full = identify(shape(line, 24), ranks, 0.76, 0.02)
        if (full) return Number(full.label)
        const value = readDigits(line, readDigit)
        if (value && value <= LAST_RANK) return value
      }),
      name: nickname,
      nameInk: nameInk(mask(name), scale * zoom),
      confidence: nickname ? confidence : 0,
      score: consistentRead([142, 110, 175], threshold => readDigits(mask(score, false, threshold), readDigit)),
    }
  })
  const checked = checkedRows(lines)
  const rows = checked.length ? checked : reviewRows(lines)
  rows.forEach((row, i) => {
    row.nameInk = lines[i].nameInk
    if (row.matched && row.score !== undefined && row.confidence >= 0.85 && !row.review) return
    // 원본에서 닉네임과 점수만 남겨 여러 장을 합친 뒤에도 해당 행과 대조할 수 있게 한다.
    canvas.width = 550
    canvas.height = 50
    ctx.drawImage(source, left + 1059 * scale, centers[i] - 40 * scale, 662 * scale, 60 * scale, 0, 0, 550, 50)
    row.preview = canvas.toDataURL('image/png')
  })
  return rows
}
