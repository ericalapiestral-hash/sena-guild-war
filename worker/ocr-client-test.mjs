// node --test worker/ocr-client-test.mjs (Node 22.18 이상)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { completeCapture, matchName, ocrLimit, parseLines, readWithFallback, sameCaptureRow } from '../src/lib/ocr.ts'
import { checkedRows, findCards, reviewRows } from '../src/lib/siegeScreenshot.ts'

test('스크린샷에서 닉네임 뒤의 숫자와 점수를 구분하고 미참여자의 0점도 남긴다', () => {
  const roster = ['푸른하늘', 'Test07', '새별']
  const rows = parseLines('푸른하늘 1,234,567\nTest07 10,600\n새별 0', roster)
  assert.deepEqual(rows.map(r => [r.matched, r.score]), [
    ['푸른하늘', 1234567], ['Test07', 10600], ['새별', 0],
  ])
})

test('닉네임과 점수 사이에 길드명 줄이 있어도 명단과 일치하는 닉네임에 연결한다', () => {
  const rows = parseLines('푸른하늘\n임시길드\n2,400,000', ['푸른하늘', '새별'])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].matched, '푸른하늘')
  assert.equal(rows[0].score, 2400000)
})

test('두 글자의 오독은 자동 연결하지 않고 정확히 읽은 이름은 그대로 사용한다', () => {
  const uncertain = matchName('새달', ['새별'])
  assert.equal(uncertain.name, undefined)
  assert.equal(uncertain.ambiguous, true)
  assert.equal(matchName('새별', ['새별', '새별빛']).name, '새별')
})

test('게임 메뉴 문구나 빈 줄을 길드원으로 연결하지 않는다', () => {
  assert.equal(matchName('공략', ['공략']).name, undefined)
  assert.equal(matchName('  ', ['푸른하늘']).name, undefined)
  assert.deepEqual(parseLines('', ['푸른하늘']), [])
})

const player = { rank: 1, matched: '푸른하늘', score: 0 }
const pinned = { rank: 27, matched: '새별', score: 777 }

test('하루 제한은 한국 시각 오전 9시, 분당 제한은 1분 후로 구분한다', () => {
  const now = Date.parse('2026-12-31T23:59:50Z')
  const daily = ocrLimit('daily', now)
  assert.equal(daily.until, Date.parse('2027-01-01T00:00:00Z'))
  assert.match(daily.message, /오전 9시/)
  assert.equal(ocrLimit('rate', now).until, now + 60_000)
  assert.match(ocrLimit('rate', now).message, /1분/)
  assert.doesNotMatch(ocrLimit(undefined, now).message, /일일/)
})

test('순위가 잘린 캡처는 동점만으로 합치지 않고 이름 아래쪽의 획도 비교한다', () => {
  const a = { score: 123, nameInk: new Float32Array([0.6, 0.8]) }
  assert.equal(sameCaptureRow(a, { score: 123 }), false)
  assert.equal(sameCaptureRow(a, { score: 123, nameInk: new Float32Array([1, 0]) }), false)
  assert.equal(sameCaptureRow(a, { ...a }), true)
  assert.equal(sameCaptureRow(a, { ...a, score: 124 }), false)
  assert.equal(sameCaptureRow({ ...a, rank: 1 }, { ...a, rank: 2 }), false)
  assert.equal(sameCaptureRow({ ...a, rank: 1 }, { score: 123, rank: 1 }), true)
})

test('순위 없는 표도 이름과 점수가 전부 확실하면 서버 호출을 생략한다', () => {
  const lines = ['새벽별', '푸른하늘', '새별'].map((name, i) => ({ name, score: 200 - i * 100, confidence: 0.9 }))
  const rows = checkedRows(lines)
  assert.equal(completeCapture(rows), true)
  assert.equal(rows[0].rank, undefined)
  assert.equal(completeCapture([]), false)
  for (const patch of [{ confidence: 0.72 }, { matched: undefined }, { score: undefined }, { review: true }]) {
    assert.equal(completeCapture([{ ...rows[0], ...patch }, ...rows.slice(1)]), false)
  }
  assert.equal(checkedRows([lines[0], lines[1], { score: 0 }]).length, 0)
})

test('확인용 판독은 잘린 숫자를 0으로 바꾸지 않고 닉네임 중복을 자동 연결하지 않는다', () => {
  const lines = [
    { rank: 4, name: '새별', score: 330, confidence: 0.94 },
    { rank: 5, name: '새별', score: 210, confidence: 0.90 },
    { rank: 6, name: '하늘', confidence: 0.90 },
    { rank: 7, name: '유성', score: 0, confidence: 0.76 },
  ]
  const rows = reviewRows(lines)
  assert.deepEqual(rows.map(r => r.matched), [undefined, undefined, '하늘', undefined])
  assert.equal(rows[2].score, undefined)
  assert.equal(rows[3].score, 0)
  assert.equal(completeCapture(rows), false)
  assert.deepEqual(reviewRows([{ score: 123 }, { score: 50 }, { score: 25 }]), [])
})

test('일치하는 0점은 성공이며 고정된 본인 순위는 제외한다', async () => {
  let reads = 0
  const result = await readWithFallback(async () => ({ rows: [player, pinned], text: '' }), async () => { reads++ })
  assert.equal(reads, 0)
  assert.deepEqual(result.rows, [player])
  assert.equal(result.notice, undefined)
})

test('빈 응답·미일치·한도 초과에는 서버 재호출 없이 원본을 한 번 읽는다', async () => {
  for (const response of [[], [{ score: 10 }], new Error('서버 판독 한도에 도달했어요.')]) {
    const calls = []
    const result = await readWithFallback(async () => {
      calls.push('server')
      if (response instanceof Error) throw response
      return { rows: response, text: '' }
    }, async () => {
      calls.push('local')
      return { rows: [player, pinned], text: '원본' }
    })
    assert.deepEqual(calls, ['server', 'local'])
    assert.deepEqual(result.rows, [player])
    assert.equal(result.text, '원본')
    assert.match(result.notice, /기기/)
    if (response instanceof Error) assert.match(result.notice, /한도/)
  }
})

test('기기에서 읽지 못해도 직접 연결할 수 있는 서버 행은 보존한다', async () => {
  const first = { rows: [{ readName: '새달', score: 10 }], text: '새달 10' }
  const result = await readWithFallback(async () => first, async () => { throw new Error('실패') })
  assert.deepEqual(result.rows, first.rows)
  assert.match(result.notice, /직접/)
})

test('공성전 경계 검출은 잘린 양 끝의 점수까지 포함하고 하단 어두운 행은 제외한다', () => {
  const width = 960, height = 540
  const data = new Uint8ClampedArray(width * height * 4)
  const image = { width, height, data }
  assert.equal(findCards(image), undefined)
  for (let y = 126; y < 393; y++) {
    if ((y - 112) % 57 < 53) data.fill(255, (y * width + 469) * 4, (y * width + 869) * 4)
  }
  assert.deepEqual(findCards(image)?.centers, [138.5, 195.5, 252.5, 309.5, 366.5])
})

test('공성전에서 이름이 잘린 한 줄은 선택을 비워 둔다. 순위나 점수가 모순되면 쓰지 않는다', () => {
  const a = { rank: 7, score: 300 }
  const b = { rank: 8, score: 200, name: '푸른하늘' }
  const c = { rank: 9, score: 100, name: '새별' }
  const result = checkedRows([a, b, c])
  assert.equal(result.length, 3)
  assert.equal(result[0].matched, undefined)
  assert.equal(result[0].score, 300)
  for (const change of [{ score: 201 }, { score: undefined }, { rank: 27 }, { name: b.name }, { name: undefined }]) {
    assert.deepEqual(checkedRows([a, b, { ...c, ...change }]), [])
  }
})
