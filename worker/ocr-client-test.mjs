// node --test worker/ocr-client-test.mjs (Node 22.18 이상)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { matchName, parseLines } from '../src/lib/ocr.ts'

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
