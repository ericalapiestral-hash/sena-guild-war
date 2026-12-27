// node --test worker/ocr-test.mjs — 실제 /ocr 핸들러에 메모리 KV와 고정된 AI 응답을 주입한다.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker from './worker.js'

const first = { rank: 1, name: '새벽별', score: 12345678, count: 3 }

async function read({ mode, used = 0, replies, metric = '딜량' }) {
  const calls = []
  const env = {
    GUILD_KV: {
      getWithMetadata: async () => ({ value: '0', metadata: { until: Date.now() + 60000 } }),
      get: async () => String(used),
      put: async (_, value) => { used = Number(value) },
    },
    AI: {
      async run(model, input) {
        const reply = replies[calls.length]
        calls.push({ model, input })
        if (reply instanceof Error) throw reply
        return { response: reply }
      },
    },
  }
  const request = new Request('http://localhost/ocr', {
    method: 'POST',
    headers: { origin: 'http://localhost:5199' },
    body: JSON.stringify({ image: 'YQ==', roster: ['새벽별'], metric, mode }),
  })
  const response = await worker.fetch(request, env)
  return { data: await response.json(), calls, used, status: response.status }
}

test('기존 요청은 한 번만 판독하며 쉼표, 0점, 누락·잘못된 숫자를 구별한다', async () => {
  const input = ['12,345,678', 0, null, true, '', '1,23', '-5', '1.5', '7e8', '9007199254740992']
  const result = await read({ replies: [input.map(score => ({ ...first, score }))] })
  assert.equal(result.calls.length, 1)
  assert.deepEqual(result.data.rows.map(r => r.score), [12345678, 0])
})

test('일반 공성전 캡처는 길드 총점 없이 기존 개인별 배열 형식으로 한 번만 요청한다', async () => {
  const row = { rank: 1, name: '새벽별', score: 12345678 }
  const { calls, data, used } = await read({ metric: '점수', replies: [JSON.stringify([row])] })
  assert.equal(used, 1)
  assert.equal(calls.length, 1)
  const prompt = calls[0].input.messages[0].content[0].text
  assert.match(prompt, /JSON 배열만/)
  assert.doesNotMatch(prompt, /guildScore|count/)
  assert.match(prompt, /새벽별/)
  assert.deepEqual(data.rows, [row])
  assert.equal(data.verification, 'single')
})

test('빈 배열도 단일 응답으로 돌려주고 같은 캡처를 재과금하지 않는다', async () => {
  const { calls, data, status, used } = await read({ metric: '점수', replies: ['[]'] })
  assert.equal(status, 200)
  assert.equal(used, 1)
  assert.equal(calls.length, 1)
  assert.deepEqual(data.rows, [])
})

test('교차 판독은 명단에 독립적인 두 번째 결과를 별도로 반환한다', async () => {
  const other = { ...first, score: 12345679 }
  const result = await read({ mode: 'verify', replies: [[first], JSON.stringify({ rows: [other] })] })
  assert.equal(result.calls.length, 2)
  assert.notEqual(result.calls[0].model, result.calls[1].model)
  assert.equal(result.used, 2)
  assert.deepEqual(result.data.rows, [first])
  assert.deepEqual(result.data.comparison, [other])
  assert.equal(result.data.verification, 'dual')
  assert.ok(!result.calls[1].input.messages[0].content[0].text.includes(first.name))
})

test('한 모델이 실패하면 성공한 쪽만 사용하고 교차 성공으로 표시하지 않는다', async () => {
  for (const replies of [[new Error('mock fault'), [first]], [[first], 'bad'], [[], [first]]]) {
    const { data, calls } = await read({ mode: 'verify', replies })
    assert.equal(calls.length, 2)
    assert.deepEqual(data.rows, [first])
    assert.equal(data.verification, 'fallback')
    assert.equal(data.comparison, undefined)
  }
})

test('판독 한도가 1회 남으면 단일 판독, 0회면 호출 없이 429', async () => {
  const last = await read({ mode: 'verify', used: 59, replies: [[first]] })
  assert.equal(last.calls.length, 1)
  assert.equal(last.used, 60)
  assert.equal(last.data.verification, 'limit')
  const exhausted = await read({ mode: 'verify', used: 60, replies: [] })
  assert.equal(exhausted.status, 429)
  assert.equal(exhausted.calls.length, 0)
})

test('공성전의 길드 총점은 개인 점수와 분리하고 모델 간 차이도 보존한다', async () => {
  const rows = [{ name: '첫째', rank: 1, score: 12000000 }]
  const { data } = await read({
    mode: 'verify', metric: '점수',
    replies: [JSON.stringify({ rows, guildScore: '123,456,789' }), { rows, guildScore: 123456790 }],
  })
  assert.deepEqual(data.guildScores, [123456789, 123456790])
  assert.deepEqual(data.rows, rows)
  const other = await read({ metric: '딜량', replies: [{ rows, guildScore: 1234 }] })
  assert.equal(other.data.guildScores, undefined)
})
