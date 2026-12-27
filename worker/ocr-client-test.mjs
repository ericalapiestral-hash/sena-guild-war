// node --test worker/ocr-client-test.mjs (Node 22.18 이상)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareReadings, mergeReadings, matchName, parseLines, rankWarnings, readServerRows } from '../src/lib/ocr.ts'

const row = (name, score, rank) => ({ raw: name, readName: name, matched: name, confidence: 1, score, rank })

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
