// node --test worker/ocr-client-test.mjs (Node 22.18 이상)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRowTracker, findCardLayout, matchesGuildScore, scanProgress, visibleRows } from '../src/lib/rankingScan.ts'
import { consistentRead, fastRows, nameEnd, partialRows, parseDigits, readDigits } from '../src/lib/fastRanking.ts'
import { createRowEvidence, frameState } from '../src/lib/rankingFrames.ts'
import { startRankingFeed } from '../src/lib/rankingFeed.ts'
import { compareReadings, mergeReadings, mergeScreenRows, matchName, OcrBatch, parseLines, rankWarnings, readServerRows } from '../src/lib/ocr.ts'

const row = (name, score, rank) => ({ raw: name, readName: name, matched: name, confidence: 1, score, rank })

test('서버가 늦어도 30명 전원의 순위·명단·점수 순서와 별도로 읽은 길드 합계까지 일치해야 한다', () => {
  const rows = Array.from({ length: 30 }, (_, i) => row('길드원' + i, 1000 - i, i + 1))
  const total = rows.reduce((sum, r) => sum + r.score, 0)
  assert.equal(matchesGuildScore([...rows].reverse(), total), true)
  assert.equal(matchesGuildScore(rows, total + 1), false)
  assert.equal(matchesGuildScore(rows.slice(1), total - 1000), false)
  for (const patch of [{ matched: '길드원1' }, { matched: undefined }, { rank: 2 }, { rank: undefined },
    { ambiguous: true }, { confidence: 0.9 }, { issue: '판독값이 달라요' }]) {
    assert.equal(matchesGuildScore([{ ...rows[0], ...patch }, ...rows.slice(1)], total), false)
  }
  assert.equal(matchesGuildScore([{ ...rows[0], score: 999 }, { ...rows[1], score: 1000 }, ...rows.slice(2)], total), false)
})

test('닉네임 사이의 짧은 간격은 남기고 멀리 떨어진 커서 그림자만 제외한다', () => {
  const width = 185, height = 22
  const ink = new Uint8Array(width * height)
  for (let y = 3; y < 17; y++) {
    for (const x of [2, 9, 15, 26, 36, 150]) ink[y * width + x] = 1
  }
  assert.equal(nameEnd({ ink, width, height }), 37)
})

test('점수 끝의 두 숫자가 한 열에서 붙어도 개별 획과 쉼표를 모두 확인한다', () => {
  const width = 48, height = 18
  const ink = new Uint8Array(width * height)
  const box = (x, y, w, h) => {
    for (let i = y; i < y + h; i++) for (let j = x; j < x + w; j++) {
      if (i === y || i === y + h - 1 || j === x || j === x + w - 1) ink[i * width + j] = 1
    }
  }
  box(1, 2, 7, 12)
  box(10, 12, 2, 4)
  box(14, 2, 7, 12)
  box(24, 2, 9, 12)
  box(33, 2, 9, 12)
  const mask = { width, height, ink }
  assert.equal(readDigits(mask, part => part.ratio < 0.65 ? '1' : '0'), 1100)
  assert.equal(readDigits(mask, part => part.ratio < 0.65 ? '1' : undefined), undefined)
  for (let y = 12; y < 16; y++) ink.fill(0, y * width + 10, y * width + 12)
  assert.equal(readDigits(mask, () => '1'), undefined)
})

test('은색 배경에서 한 밝기로만 보이는 획은 허용하고 서로 다른 판독값은 보류한다', () => {
  assert.equal(consistentRead([194, 222], light => light > 210 ? 2 : undefined), 2)
  assert.equal(consistentRead([142, 110, 175], light => light > 150 ? 9 : 6), undefined)
  assert.equal(consistentRead([142, 110, 175], () => 0), 0)
  assert.equal(consistentRead([142, 110, 175], () => undefined), undefined)
})

test('다른 위치에서 같은 닉네임과 점수를 다시 읽은 경우에만 중간 프레임에서 누락을 보완한다', () => {
  const confirm = createRowEvidence()
  const a = row('별', 256000, 23)
  assert.deepEqual(confirm([a], 0.3, []), [])
  assert.deepEqual(confirm([a], 0.301, []), [])
  assert.deepEqual(confirm([{ ...a, score: 256001 }], 0.4, []), [])
  assert.deepEqual(confirm([a], 0.35, []), [])
  assert.deepEqual(confirm([a], 0.28, []), [a])
  assert.deepEqual(confirm([a], 0.31, [row('달', 256000, 23)]), [])
  assert.deepEqual(confirm([a], 0.31, [row('별', 256000, 22)]), [])
})

test('타이머가 멎어도 트랙에서 읽고, 분석이 밀리면 마지막 화면을 남기며, 종료 시 입력을 정리한다', async t => {
  let worker, stream, stopped = false, terminated = false, cancelled = false
  const posted = []
  const clone = { stop() { stopped = true } }
  const video = {
    srcObject: { getVideoTracks: () => [{ clone: () => clone }] },
    readyState: 0,
  }
  const mocks = {
    OffscreenCanvas: class {},
    VideoFrame: class {},
    Worker: class {
      constructor() { worker = this }
      terminate() { terminated = true }
      postMessage(data) { if (data.frame) posted.push(data.frame.id) }
    },
    window: {
      setInterval: () => 1,
      clearInterval() { cancelled = true },
      MediaStreamTrackProcessor: class {
        constructor({ track }) {
          assert.equal(track, clone)
          this.readable = new ReadableStream({ start(c) { stream = c } })
        }
      },
    },
  }
  for (const [key, value] of Object.entries(mocks)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key)
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key])
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const controller = new AbortController()
  const closed = []
  startRankingFeed(video, {
    signal: controller.signal, state: () => frameState([]),
    interrupted: () => assert.fail(), capture: () => assert.fail(),
  })
  for (let id = 1; id <= 5; id++) {
    now += 70
    stream.enqueue({ id, close: () => closed.push(id) })
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.deepEqual(posted, [1, 2, 3])
  assert.deepEqual(closed, [4])
  worker.onmessage({ data: { type: 'processed' } })
  assert.deepEqual(posted, [1, 2, 3, 5])
  controller.abort()
  assert.ok(cancelled && stopped && terminated)
})

test('순위 한 글자를 잘못 읽은 프레임에서도 독립적으로 확인된 나머지 네 줄을 살린다', () => {
  const lines = [13, 14, 15, 16, 17].map(rank => ({ rank, name: '멤버' + rank, score: 8000 - rank }))
  lines[2].rank = 25
  assert.deepEqual(partialRows(lines).map(r => r.rank), [13, 14, 16, 17])
  assert.equal(fastRows(lines), undefined)
})

test('실패한 프레임이 다른 화면과 겹쳐도 그 구간을 지나갈 때 다시 수집한다', () => {
  const track = createRowTracker()
  const view = start => Array.from({length: 5}, (_,i) => {
    const ink = new Uint16Array(35)
    ink[start+i] = 500
    return ink
  })
  track(view(1), 0)
  const failed = track(view(4), 100)
  track(view(7), 200)
  failed.release()
  assert.ok(track(view(4), 300))
  assert.ok(!track(view(4), 400))
})

test('한 줄이 흐리면 앞뒤에서 확실히 읽은 값만 남기고 누락한 순위와 점수를 지어내지 않는다', () => {
  const lines = [15, 16, 17, 18, 19].map(rank => ({ rank, name: '멤버' + rank, score: 300 - rank }))
  lines[2].name = undefined
  assert.deepEqual(partialRows(lines).map(r => r.rank), [15,16,18,19])
  lines[3].score = undefined
  assert.deepEqual(partialRows(lines).map(r => r.rank), [15,16,19])
  lines[1].rank = 12
  assert.deepEqual(partialRows(lines), [])
})

test('겹친 화면의 같은 순위에 다른 이름이 오면 한 행에 두 후보를 표시하고, 다른 순위는 보존한다', () => {
  const a = row('새벽별', 310, 17)
  const b = row('새벽달', 312, 17)
  const c = row('새벽달', 300, 18)
  const result = mergeScreenRows([a], [b,c])
  assert.equal(result.length, 2)
  assert.ok(result[0].issue)
  assert.equal(result[0].alternatives[0].matched, '새벽달')
  assert.equal(result[1].rank, 18)
  const unassigned = { ...b, matched: undefined }
  assert.equal(mergeScreenRows([unassigned], [a])[0].matched, '새벽별')
  assert.equal(mergeScreenRows([a], [row('새벽별', 311, 17)])[0].alternatives[0].score, 311)
})

test('창에 여백이 있어도 흰 카드의 오른쪽 끝과 간격을 찾고 하단 본인 행을 제외한다', () => {
  const w = 960, h = 540
  const data = new Uint8ClampedArray(w * h * 4)
  const paint = (top, bottom, color) => {
    for (let y = top; y < bottom; y++) data.fill(color, (y*w+440)*4, (y*w+760)*4)
  }
  assert.equal(findCardLayout(data, w, h), undefined)
  paint(98, 402, 255)
  assert.equal(findCardLayout(data, w, h), undefined)
  data.fill(0)
  for (let y = 136; y < 355; y += 46) paint(y, y+42, 255)
  paint(366, 408, 49)
  const layout = findCardLayout(data, w, h)
  assert.ok(Math.abs(layout.right - 760) <= 1)
  assert.ok(Math.abs(layout.scale * 114 - 46) <= 1)
  assert.ok(layout.top >= 130 && layout.bottom < 366)
  // 카드 한가운데 커서가 있어도 가로 구분선으로 해석하면 안 된다.
  for (let y = 240; y < 257; y++) data.fill(0, (y*w+610)*4, (y*w+639)*4)
  assert.deepEqual(findCardLayout(data, w, h), layout)
})

test('즉시 판독은 정상적인 세 자리 숫자 구분과 실제 0만 허용한다', () => {
  assert.equal(parseDigits('0'), 0)
  assert.equal(parseDigits('1,234,567'), 1234567)
  for (const s of ['', '00', '03,018', '11,22', '1234,567', '123,4,561', '?,999', '9,999,', '12345678']) {
    assert.equal(parseDigits(s), undefined)
  }
})

test('즉시 판독은 연속된 순위와 서로 다른 명단 일치가 필요하다', () => {
  const a = { rank: 26, name: '저녁', score: 200 }
  const b = { rank: 27, name: '새벽', score: 200 }
  const c = { rank: 28, name: '아침', score: 0 }
  assert.deepEqual(fastRows([a,b,c]).map(r => r.matched), ['저녁','새벽','아침'])
  for (const patch of [{ rank: 27 }, { rank: 29 }, { name: '새벽' }, { score: 300 }, { name: undefined }, { score: undefined }]) {
    assert.equal(fastRows([a, b, { ...c, ...patch }]), undefined)
  }
  assert.equal(fastRows([a,b]), undefined)
  assert.equal(fastRows([a,b,c].map(r => ({ ...r, rank: r.rank + 3 }))), undefined)
})

test('서버 응답을 기다리지 않고 다음 장을 준비하되 같은 계정의 업로드에는 간격을 둔다', async () => {
  const batch = new OcrBatch(new AbortController().signal)
  const slow = Promise.withResolvers()
  const starts = []
  const read = async i => {
    const n = await batch.prepareUpload(async () => i)
    starts.push(performance.now())
    return n === 1 ? slow.promise : n
  }
  const first = read(1)
  const second = read(2)
  assert.equal(await second, 2)
  assert.ok(starts[1] - starts[0] >= 1000)
  slow.resolve(1)
  assert.equal(await first, 1)
})

test('한도 소진과 공유 종료는 전송 대기 중인 장도 중지한다', async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController()
    const batch = new OcrBatch(controller.signal)
    await batch.prepareUpload(async () => 1)
    const next = batch.prepareUpload(async () => 2)
    if (abort) controller.abort()
    else batch.localOnly = true
    await assert.rejects(next)
  }
})

test('여러 요청이 브라우저 판독으로 전환돼도 언어 설정은 한 장씩 바꾸고 실패 뒤에도 진행한다', async () => {
  const batch = new OcrBatch(new AbortController().signal)
  const gate = Promise.withResolvers()
  const events = []
  const first = batch.runLocal(async () => {
    events.push(1)
    await gate.promise
    events.push(2)
    throw new Error('첫 장 실패')
  })
  const second = batch.runLocal(async () => events.push(3))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, [1])
  gate.resolve()
  await assert.rejects(first, /첫 장 실패/)
  await second
  assert.deepEqual(events, [1, 2, 3])
})

test('겹친 화면에서 첫 결과가 같아도 두 번째 모델의 다른 점수는 확인 대상으로 남긴다', () => {
  const a = row('새벽별', 321, 1)
  const b = row('새벽별', 322, 1)
  const c = row('새벽별', 323, 1)
  const merged = mergeReadings([a], compareReadings([a], [b]))
  assert.equal(merged.length, 1)
  assert.ok(merged[0].issue)
  const [final] = mergeReadings(merged, compareReadings([a], [c]))
  assert.deepEqual(final.alternatives.map(x => x.score), [322, 323])
})

test('길드 점수와 개인 요약은 길드원으로 추가하지 않는다', () => {
  const list = parseLines('길드 점수 600,000\n개인 점수 100,000\n개인 역대 점수 200,000\n새벽별 0', ['새벽별'])
  assert.equal(list.length, 1)
  assert.equal(list[0].score, 0)
})

test('두 글자의 오독과 정규화로만 같은 이름을 추측해 연결하지 않는다', () => {
  assert.equal(matchName('새달', ['새별']).name, undefined)
  assert.equal(matchName('AB', ['a_b', 'ab']).name, undefined)
  assert.equal(matchName('ab', ['a_b', 'ab']).name, 'ab')
})

test('동점자는 유지하고 두 모델의 정렬이 달라도 이름을 먼저 맞춘다', () => {
  const a = row('새벽별', 100, 1)
  const b = row('푸른달', 100, 1)
  assert.deepEqual(compareReadings([a, b], [b, a]), [a, b])
  assert.equal(rankWarnings([a, b]).size, 0)
  assert.equal(rankWarnings([a, row('초승달', 101, 2)]).size, 2)
})

test('맨 아래 고정된 27위만 버리고 실제 목록에 있는 27위와 이웃 행은 한 번씩 유지한다', () => {
  const roster = Array.from({ length: 30 }, (_, i) => '길드원' + (i + 1))
  const data = roster.map((name, i) => ({ name, rank: i + 1, score: 30000 - i }))
  let list = []
  for (let i = 0; i < 30; i += 5) {
    const page = readServerRows([...data.slice(i, i + 5), data[26]], roster)
    assert.equal(page.length, 5)
    list = mergeReadings(list, page)
  }
  assert.deepEqual(list.map(r => r.matched), roster)
  assert.equal(list[26].score, data[26].score)
})

test('이미 하단을 잘라낸 순위표는 중간 한 줄이 안 읽혔어도 마지막 정상 행을 남긴다', () => {
  const data = [1, 2, 3, 5].map(rank => ({ name: '길드원' + rank, rank, score: 8000 - rank }))
  const list = readServerRows(data, data.map(r => r.name), 5)
  assert.deepEqual(list.map(r => r.rank), [1, 2, 3, 5])
})

test('화면 공유는 30위가 보여도 비어 있는 17위와 중복된 27위를 구분한다', () => {
  const data = Array.from({ length: 30 }, (_, i) => row('멤버' + i, 29 - i, i + 1))
  const partial = [...data.filter(r => r.rank !== 17), data[26], row('추가', 0, 31)]
  const scan = scanProgress(partial)
  assert.equal(scan.complete, false)
  assert.equal(scan.count, 29)
  assert.deepEqual(scan.gaps, [17])
  assert.equal(scanProgress([...partial, data[16]]).complete, true)
  assert.equal(scanProgress([...partial, { ...data[16], score: undefined }]).complete, false)
  assert.equal(scanProgress([...partial, { ...data[26], rank: 17 }]).complete, false)
})

test('순위가 없는 브라우저 판독은 길드원 30명이 중복 없이 확인되어야 종료한다', () => {
  const data = Array.from({ length: 30 }, (_, i) => row('멤버' + i, 29 - i, undefined))
  assert.equal(scanProgress(data).complete, true)
  assert.equal(scanProgress([...data.slice(1), data[26]]).complete, false)
  assert.equal(scanProgress([...data.slice(1), { ...data[0], matched: undefined }]).complete, false)
})

test('동일한 닉네임과 점수를 나중에 순위까지 판독하면 순위를 보완한다', () => {
  const a = row('새벽별', 321, undefined)
  const b = row('새벽별', 321, 17)
  assert.equal(mergeReadings([a], [b])[0].rank, 17)
  assert.equal(mergeReadings([b], [a])[0].rank, 17)
})

test('잘린 첫 줄 자리를 목록 밖 고정 순위가 대신 채우지 않는다', () => {
  const data = [6, 7, 8, 9, 27].map(rank => ({ name: '길드원' + rank, rank, score: 50000 - rank }))
  assert.deepEqual(readServerRows(data, data.map(r => r.name), 5).map(r => r.rank), [6, 7, 8, 9])
})

test('판독 도중 브라우저로 전환돼도 서로 다른 30명을 대조하면 종료한다', () => {
  const data = Array.from({ length: 30 }, (_, i) => row('멤버' + i, 29 - i, i < 15 ? i + 1 : undefined))
  assert.equal(scanProgress(data).complete, true)
  assert.equal(scanProgress(data.slice(0, 29)).complete, false)
  data[14].rank = 16
  assert.equal(scanProgress(data).complete, false)
})

test('자동 판독은 움직이는 중에도 새 구간을 골라내고 정지한 같은 화면은 반복 요청하지 않는다', () => {
  const track = createRowTracker()
  const view = n => Array.from({ length: 5 }, (_, i) => {
    const ink = new Uint16Array(40)
    ink[n + i] = 900
    return ink
  })
  const first = track(view(1), 0)
  assert.ok(first)
  assert.ok(!track(view(1), 100))
  assert.ok(!track(view(2), 200))
  assert.ok(track(view(4), 300))
  assert.ok(!track(view(5), 400))
  assert.ok(track(view(5), 710))
  assert.ok(!track(view(5), 1100))
  assert.ok(!track(view(1), 1200))
  first.release()
  assert.ok(track(view(1), 1600))
})

test('마지막 한 줄은 화면이 멈추기 전에도 한 번만 전달한다', () => {
  const track = createRowTracker()
  const view = n => Array.from({ length: 5 }, (_, i) => {
    const pixels = new Uint16Array(32)
    pixels[n + i] = 800
    return pixels
  })
  assert.ok(track(view(25), 0))
  assert.ok(track(view(26), 100, true))
  assert.ok(!track(view(26), 190, true))
  assert.ok(!track(view(26), 510))
})

test('한두 줄만 추가돼도 확실한 기기 판독은 먼저 받고 AI 전송은 기존 간격을 지킨다', () => {
  const track = createRowTracker()
  const view = n => Array.from({ length: 5 }, (_, i) => {
    const pixels = new Uint16Array(32)
    pixels[n + i] = 800
    return pixels
  })
  assert.ok(track(view(1), 0))
  assert.ok(!track(view(3), 100, false, () => false))
  assert.ok(track(view(3), 200, false, () => true))
  assert.ok(!track(view(3), 300, false, () => true))
  assert.ok(!track(view(4), 400, false, () => false))
  assert.ok(track(view(4), 480, false, () => true))
  assert.ok(!track(view(4), 500, false, () => true))
})

test('점수 열은 밝은 표와 어두운 표 모두 감지하고 빈 창에서는 전송하지 않는다', () => {
  for (const background of [0, 255]) {
    const pixels = new Uint8ClampedArray(288 * 216 * 4).fill(background)
    assert.equal(visibleRows(pixels).length, 0)
    for (const center of [24, 69, 114, 159, 204]) {
      for (let y = center - 5; y < center + 5; y++) {
        for (let x = 210; x < 280; x += 5) pixels[(y * 288 + x) * 4 + 1] = 255 - background
      }
    }
    assert.equal(visibleRows(pixels).length, 5)
  }
})
