import { Fragment, useEffect, useRef, useState } from 'react'
import { Modal } from './Modal'
import { ScoreScreenCapture } from './ScoreScreenCapture'
import { matchName, MAX_PARALLEL_READS, mergeReadings, mergeScreenRows, rankWarnings, readImage, OcrBatch, type OcrRow, type OcrSource } from '../lib/ocr'

const sourceNames: Record<OcrSource, string> = {
  dual: 'AI 교차 판독',
  single: 'AI 빠른 판독',
  fallback: '한 모델만 판독',
  limit: '잔여 한도 1회로 단일 판독',
  local: '브라우저 판독',
  instant: '기기 즉시 판독',
}

function invalidValue(row: OcrRow, withCount: boolean) {
  if (!Number.isSafeInteger(row.score) || row.score! < 0) return '0 이상의 정수를 입력하세요'
  if (withCount && row.count !== undefined && (!Number.isInteger(row.count) || row.count < 1 || row.count > 999)) {
    return '횟수는 1~999 사이로 입력하세요'
  }
}

function reviewReason(row: OcrRow, warnings: Set<OcrRow>) {
  if (!row.matched || row.reviewed) return
  if (row.issue) return row.issue
  if (row.ambiguous || row.confidence < 1) return '비슷한 닉네임이에요'
  if (warnings.has(row)) return '순위와 수치가 맞지 않아요'
}

/**
 * 결과 화면 캡처에서 닉네임·점수를 읽어 채우는 창.
 *
 * OCR은 틀릴 수 있으므로 **바로 반영하지 않는다**. 읽은 결과를 표로 보여주고,
 * 사람이 이름·점수를 고친 뒤 [적용]을 눌러야 입력칸에 들어간다.
 * 적용해도 아직 편집 중 상태라, 최종 반영은 기존처럼 [저장]을 눌러야 한다.
 */
export function ScoreImport({
  roster,
  extraNames,
  metric,
  targets,
  onApply,
  onClose,
}: {
  roster: string[]
  /**
   * 명단 밖이지만 이름은 아는 계정 (외부 처리한 길드원).
   * 판독 후보와 수동 선택 목록에는 넣되, '아직 안 나온 사람' 집계에는 넣지 않는다 —
   * 지금 길드에 없는 계정이라 캡처에 안 나오는 게 정상이기 때문.
   */
  extraNames?: string[]
  metric: string
  /**
   * 읽은 값을 어느 칸에 넣을지. 두 개 이상이면 사용자가 고른다.
   * 파괴신은 중간집계·최종 집계 두 칸이라, 안 물어보면 시즌 도중 캡처가
   * 최종 집계로 잘못 들어간다. 공성전은 칸이 하나라 생략한다.
   */
  targets?: Array<{ key: string; label: string }>
  /** count 는 파괴신 중간집계 캡처에서 읽은 '친 횟수' — 없을 수 있다 */
  onApply: (values: Array<{ name: string; value: number; count?: number }>, target: string) => void
  onClose: () => void
}) {
  const [captures, setCaptures] = useState<Array<{ file: Blob; label: string; text: string }>>([])
  const [selected, setSelected] = useState<number>()
  const current = captures[selected ?? captures.length - 1]
  const [imgUrl, setImgUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [progress, setProgress] = useState(0)
  const [status, setStatus] = useState('')
  const [rows, setRows] = useState<OcrRow[] | null>(null)
  const [error, setError] = useState('')
  const [showRaw, setShowRaw] = useState(false)
  const [target, setTarget] = useState(targets?.[0]?.key ?? 'value')
  const fileRef = useRef<HTMLInputElement>(null)
  // 붙여넣기 리스너는 한 번만 등록되므로, 최신 값을 ref로 건네준다.
  // (예전엔 첫 렌더의 roster를 붙잡아 붙여넣기와 드롭이 다른 결과를 냈다)
  const runRef = useRef<(f: Blob) => Promise<void>>()
  const running = useRef<AbortController | null>(null)
  const [verify, setVerify] = useState(true)
  const [sources, setSources] = useState<OcrSource[]>([])
  const [guildScores, setGuildScores] = useState<number[]>([])
  const [onlyReview, setOnlyReview] = useState(false)
  useEffect(() => () => running.current?.abort(), [])
  useEffect(() => {
    if (!current) return
    const url = URL.createObjectURL(current.file)
    setImgUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [current])

  const extras = extraNames ?? []
  const candidates = extras.length ? [...roster, ...extras] : roster

  function recordCapture(file: Blob, result: Awaited<ReturnType<typeof readImage>>, replace = -1) {
    const first = result.rows[0]
    const last = result.rows[result.rows.length - 1]
    const label = first.rank && last.rank ? `${first.rank}~${last.rank}위`
      : [first.readName, last.readName].filter(Boolean).join(' ~ ')
    setSelected(undefined)
    if (replace < 0) {
      setCaptures(prev => [...prev, { file, label, text: result.text }])
      setSources(prev => [...prev, result.source])
    } else {
      setCaptures(prev => prev.map((c, i) => i === replace ? { ...c, text: c.text + '\n\n재검사\n' + result.text } : c))
      setSources(prev => prev.map((source, i) => i === replace ? result.source : source))
    }
    if (result.guildScores?.length) {
      setGuildScores(prev => [...new Set([...prev, ...result.guildScores!])])
    }
  }

  async function readScreen(file: Blob, signal: AbortSignal, batch: OcrBatch) {
    const result = await readImage(file, candidates, undefined, metric, {
      mode: verify ? 'verify' : 'single', signal, batch,
    })
    if (signal.aborted || !result.rows.length) return []
    recordCapture(file, result)
    return result.rows
  }

  // 원본은 한 장씩 준비하고 서버 판독은 겹쳐 진행한다. 비교·미리보기 순서는 파일 선택 순서를 따른다.
  async function runMany(files: Blob[], recheck = false) {
    if (running.current || scanning) return
    const images = files.filter(file => file.type.startsWith('image/'))
    if (!images.length) return
    const controller = new AbortController()
    running.current = controller
    const { signal } = controller
    const failures: number[] = []
    const seen = new Set<string>()
    const batch = new OcrBatch(signal)
    const active = new Set<Promise<void>>()
    const results: Awaited<ReturnType<typeof readImage>>[] = []
    const fractions = images.map(() => 0)
    function update(i: number, fraction: number, message: string) {
      if (signal.aborted) return
      fractions[i] = Math.max(fractions[i], fraction)
      setProgress(fractions.reduce((sum, n) => sum + n, 0) / images.length)
      setStatus(images.length === 1 ? message
        : `${fractions.filter(n => n === 1).length}/${images.length}장 완료 · ${message}`)
    }
    async function readOne(i: number) {
      try {
        const result = await readImage(images[i], candidates, p => update(i, p.progress, p.status),
          metric, { mode: verify ? 'verify' : 'single', signal, batch })
        if (result.rows.length) results[i] = result
        else failures.push(i + 1)
      } catch {
        failures.push(i + 1)
      } finally {
        update(i, 1, '판독 중')
      }
    }
    setBusy(true)
    setError('')
    setOnlyReview(false)
    try {
      for (const [i, file] of images.entries()) {
        if (active.size >= MAX_PARALLEL_READS) await Promise.race(active)
        if (signal.aborted) return
        update(i, 0, '준비 중')
        try {
          // 파일명이 다른 동일 캡처도 한 묶음에서 한 번만 읽는다.
          if (images.length > 1 && crypto.subtle) {
            const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
            const key = new Uint8Array(digest).join('.')
            if (seen.has(key)) {
              update(i, 1, '중복 제외')
              continue
            }
            seen.add(key)
          }
          if (signal.aborted) return
          const task = readOne(i).finally(() => active.delete(task))
          active.add(task)
        } catch {
          failures.push(i + 1)
          update(i, 1, '판독 중')
        }
      }
      await Promise.all(active)
      if (signal.aborted) return
      results.forEach((result, i) => {
        recordCapture(images[i], result, recheck ? captures.findIndex(c => c.file === images[i]) : -1)
        const merge = recheck ? mergeScreenRows : mergeReadings
        setRows(prev => merge(prev ?? [], result.rows))
      })
      if (failures.length) {
        failures.sort((a, b) => a - b)
        const which = images.length > 1 ? `${failures.join(', ')}번째 이미지에서 ` : ''
        setError(`${which}순위표를 읽지 못했어요. 닉네임과 숫자가 보이도록 다시 캡처해 주세요.`)
      }
    } finally {
      if (signal.aborted) await Promise.allSettled(active)
      await batch.worker?.terminate().catch(() => {})
      running.current = null
      if (!signal.aborted) setBusy(false)
    }
  }

  const run = (file: Blob) => runMany([file])
  runRef.current = run
  /** 드롭된 것 중 이미지 전부 */
  const droppedFiles = (e: React.DragEvent) => [...(e.dataTransfer.files ?? [])]

  // 붙여넣기(Ctrl+V)로 바로 받기
  useEffect(() => {
    const onPaste = (e: ClipboardEvent): void => {
      const item = [...(e.clipboardData?.items ?? [])].find((i) => i.type.startsWith('image/'))
      const file = item?.getAsFile()
      if (file) { e.preventDefault(); void runRef.current?.(file) }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [])

  const setRow = (i: number, patch: Partial<OcrRow>) =>
    setRows((prev) => (prev ? prev.map((r, j) => (j === i ? { ...r, ...patch } : r)) : prev))

  const showCount = target === 'mid'
  const all = rows ?? []
  const warnings = rankWarnings(all)
  const matched = all.filter(r => r.matched)
  const usable = matched.filter(r => !invalidValue(r, showCount))
  const applicable = usable.filter(r => !extras.includes(r.matched!))
  const total = usable.reduce((sum, row) => sum + row.score!, 0)
  const expected = guildScores.length === 1 ? guildScores[0] : undefined
  const ranks = new Set(usable.map(r => r.rank).filter((rank): rank is number => !!rank))
  const gaps = Array.from({ length: Math.max(0, ...ranks) }, (_, i) => i + 1).filter(rank => !ranks.has(rank))
  // 아직 어떤 캡처에도 안 나온 길드원 — 다음 장을 언제 찍을지 판단하는 근거
  const missing = rows ? roster.filter((n) => !usable.some((r) => r.matched === n)) : []
  const dupes = new Set(matched.filter((r, i) => matched.findIndex(x => x.matched === r.matched) < i).map(r => r.matched))
  const needsReview = (r: OcrRow) => !!r.matched && (
    dupes.has(r.matched) || !!invalidValue(r, showCount) || !!reviewReason(r, warnings)
  )
  const pending = all.filter(needsReview).length
  const unassigned = all.filter(r => !r.matched && !r.reviewed).length
  const filter = onlyReview && pending + unassigned > 0
  // 칸이 둘 이상일 때만 어디에 넣는지 밝힌다 (공성전은 칸이 하나라 군더더기)
  const targetLabel = targets && targets.length > 1 ? targets.find((t) => t.key === target)?.label : undefined
  const hasRows = (rows?.length ?? 0) > 0
  const unchecked = captures.filter((_, i) => sources[i] === 'instant')

  return (
    <Modal
      title={`캡처에서 ${metric} 읽기`}
      desc="여러 화면의 순위표를 합칩니다. 적용 후 집계표에서 저장하세요."
      onClose={onClose}
      wide
      footer={
        <>
          <button onClick={onClose}>취소</button>
          <button
            className="primary"
            disabled={busy || scanning || pending > 0 || applicable.length === 0}
            onClick={() => {
              onApply(applicable.map((r) => ({ name: r.matched!, value: r.score!, count: r.count })), target)
              onClose()
            }}
          >
            {applicable.length > 0
              ? `${applicable.length}명 ${targetLabel ? `${targetLabel}에 ` : ''}적용`
              : '적용'}
          </button>
        </>
      }
    >
      {/* 파괴신처럼 넣을 칸이 둘일 때 — 올리기 전에 정하고, 결과를 본 뒤에도 바꿀 수 있다 */}
      {targets && targets.length > 1 && (
        <div className="ocr-target">
          <span className="ocr-target-label">어느 칸에 넣을까요?</span>
          <div className="row" style={{ gap: 6 }}>
            {targets.map((t) => (
              <button
                key={t.key}
                disabled={scanning}
                className={`small ${target === t.key ? 'primary' : ''}`}
                onClick={() => setTarget(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <label className="ocr-mode">
        <input type="checkbox" checked={verify} disabled={busy || scanning} onChange={e => setVerify(e.target.checked)} />
        <strong>AI 교차 확인</strong>
        <span className="muted">{verify ? '서버로 보낸 화면을 두 모델이 읽어요 · 장당 2회' : '서버 판독 · 장당 1회'}</span>
      </label>

      <ScoreScreenCapture busy={busy} rows={all} onRead={readScreen} onRows={setRows}
        instant={metric === '점수' ? {
          roster: candidates,
          record: (file, rows, guildScore) => recordCapture(file, {
            rows, source: 'instant', text: rows.map(r => r.raw).join('\n'),
            guildScores: guildScore === undefined ? [] : [guildScore],
          }),
        } : undefined}
        onActive={active => {
          setScanning(active)
          if (active) {
            setError('')
            setOnlyReview(false)
          }
        }}
      />

      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          const fs = [...(e.target.files ?? [])]
          e.target.value = '' // 같은 파일을 다시 골라도 onChange가 뜨게
          void runMany(fs)
        }}
      />

      {!scanning && <button
        type="button"
        className={`ocr-drop w-full ${hasRows ? 'ocr-drop-compact' : ''}`}
        disabled={busy}
        onClick={() => fileRef.current?.click()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          if (!busy) void runMany(droppedFiles(e))
        }}
      >
        <strong>{hasRows ? '스크린샷 더 선택' : '스크린샷 선택'}</strong>
        <span className="muted">여러 장 선택 · 끌어놓기 · 붙여넣기</span>
      </button>}

      {busy && (
        <div className="ocr-progress">
          <div className="ocr-bar"><i style={{ width: `${Math.round(progress * 100)}%` }} /></div>
          <span className="muted">{status} {Math.round(progress * 100)}%</span>
        </div>
      )}

      {error && <p className="ocr-error">{error}</p>}

      {!scanning && current && rows && (
        <details className="fdetails">
          <summary>캡처 원본 보기 · {captures.length}장</summary>
          {captures.length > 1 && (
            <select className="w-full" aria-label="확인할 캡처" value={selected ?? captures.length - 1}
              onChange={e => setSelected(Number(e.target.value))}>
              {captures.map((item, i) => <option key={i} value={i}>{i + 1}번째 · {item.label}</option>)}
            </select>
          )}
          {imgUrl && <img src={imgUrl} alt={`선택한 캡처 ${current.label}`} className="ocr-preview" />}
        </details>
      )}

      {!scanning && rows && rows.length > 0 && (
        <>
          <div className="ocr-summary" aria-live="polite">
            <div className="row between">
              <strong>{usable.length}명 · 합계 {total.toLocaleString()}</strong>
              <span className="muted">{[...new Set(sources)].map(source => sourceNames[source]).join(' · ')} {sources.length}장</span>
            </div>
            {expected !== undefined && (
              <div className={total === expected ? 'ocr-balanced' : 'ocr-mismatch'}>
                {total === expected ? '길드 점수와 일치' : `길드 점수 ${expected.toLocaleString()} · 차이 ${Math.abs(expected - total).toLocaleString()}`}
              </div>
            )}
            {guildScores.length > 1 && <div className="ocr-mismatch">길드 점수가 서로 달라요 · {guildScores.map(v => v.toLocaleString()).join(' / ')}</div>}
            {unchecked.length > 0 && (total !== expected || pending + unassigned > 0) && (
              <div className="row between">
                <button className="small" type="button" disabled={busy}
                  onClick={() => void runMany(unchecked.map(c => c.file), true)}>
                  기기 판독 {unchecked.length}장 AI로 재검사
                </button>
                <span className="muted">선택 시 서버 전송 · 최대 {unchecked.length * (verify ? 2 : 1)}회</span>
              </div>
            )}
            {usable.length > applicable.length && (
              <div className="muted">외부 처리한 {usable.length - applicable.length}명은 검산에만 포함하고 기존 기록은 유지합니다.</div>
            )}
            {gaps.length > 0 && <div>빠진 순위 · {gaps.slice(0, 10).join(', ')}위{gaps.length > 10 && ` 외 ${gaps.length - 10}개`}</div>}
            {missing.length > 0 && <div className="muted">
              미인식 {missing.length}명 · {missing.slice(0, 8).join(', ')}
              {missing.length > 8 && ` 외 ${missing.length - 8}명`}
            </div>}
          </div>
          {pending + unassigned > 0 && (
            <div className="row between ocr-issues">
              <span>확인 필요 {pending}건 · 미지정 {unassigned}건</span>
              <button className="small" aria-pressed={filter} onClick={() => setOnlyReview(!filter)}>
                {filter ? '전체 보기' : '확인할 행만 보기'}
              </button>
            </div>
          )}
          {dupes.size > 0 && (
            <p className="ocr-error">중복된 길드원은 한 행만 남겨 주세요. {[...dupes].join(', ')}</p>
          )}
          <div className="table-wrap ocr-table">
            <table>
              <thead>
                <tr>
                  <th className="ocr-source">읽은 줄</th>
                  <th>길드원</th>
                  <th className="ocr-value">{metric}</th>
                  {showCount && <th className="ocr-count" title="캡처의 'N회 도전'">횟수</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => {
                  if (filter && !needsReview(r) && (r.matched || r.reviewed)) return null
                  const reason = reviewReason(r, warnings)
                  const invalid = r.matched && invalidValue(r, showCount)
                  return (
                    <Fragment key={i}>
                      <tr className={needsReview(r) || !r.matched ? 'row-fail' : ''}>
                        <td className="ocr-source ocr-raw">{r.raw}</td>
                        <td>
                          <select
                            aria-label={`${i + 1}행 길드원`}
                            value={r.matched ?? ''}
                            onChange={e => setRow(i, {
                              matched: e.target.value || undefined, confidence: 1, ambiguous: false,
                              reviewed: !e.target.value || !r.issue,
                            })}
                          >
                            <option value="">— 건너뜀 —</option>
                            {roster.map((n) => <option key={n} value={n}>{n}</option>)}
                            {extras.length > 0 && (
                              <optgroup label="외부 처리한 계정">
                                {extras.map((n) => <option key={n} value={n}>{n}</option>)}
                              </optgroup>
                            )}
                          </select>
                          {!r.matched && r.suggestion && <em className="ocr-guess"> 혹시 {r.suggestion}?</em>}
                          {!r.matched && <span className="ocr-unmatched">{r.readName}</span>}
                        </td>
                        <td className="ocr-value">
                          <input
                            type="number"
                            className="num-tab"
                            aria-label={`${i + 1}행 ${metric}`}
                            min={0}
                            step={1}
                            value={r.score ?? ''}
                            placeholder="0"
                            onChange={(e) => setRow(i, { score: e.target.value === '' ? undefined : Number(e.target.value) })}
                          />
                        </td>
                        {showCount && (
                          <td className="ocr-count">
                            {/* 잘못 읽었으면 여기서 고친다 — 적용하면 중간집계 옆에 그대로 붙는다 */}
                            <input
                              type="number"
                              className="num-tab"
                              aria-label={`${i + 1}행 횟수`}
                              min={1}
                              max={999}
                              value={r.count ?? ''}
                              placeholder="—"
                              onChange={(e) => setRow(i, { count: e.target.value === '' ? undefined : Number(e.target.value) })}
                            />
                          </td>
                        )}
                      </tr>
                      {(invalid || reason) && (
                        <tr className="ocr-review">
                          <td className="ocr-source">원본과 비교해 주세요</td>
                          <td colSpan={showCount ? 3 : 2}>
                            <div className="row">
                              <strong>{invalid || reason}</strong>
                              {!invalid && (
                                <>
                                  <button className="small" onClick={() => setRow(i, { reviewed: true })}>
                                    {r.matched} · {r.score?.toLocaleString()}{r.count ? ` · ${r.count}회` : ''} 확인
                                  </button>
                                  {r.alternatives?.map((choice, j) => (
                                    <button key={j} className="small" onClick={() => setRow(i, {
                                      ...choice, alternatives: undefined, issue: undefined, reviewed: !!choice.matched,
                                    })}>
                                      {choice.matched ?? choice.readName} · {choice.score?.toLocaleString()}
                                      {choice.count ? ` · ${choice.count}회` : ''} 선택
                                    </button>
                                  ))}
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>

          <details className="fdetails" open={showRaw} onToggle={(e) => setShowRaw((e.target as HTMLDetailsElement).open)}>
            <summary>판독 원문 · {(selected ?? captures.length - 1) + 1}번째 캡처</summary>
            <pre className="ocr-rawtext">{current?.text}</pre>
          </details>

          <button className="small" style={{ marginTop: 10 }} disabled={busy} onClick={() => {
            setRows(null)
            setSources([])
            setGuildScores([])
            setError('')
            setCaptures([])
            setSelected(undefined)
            setImgUrl('')
          }}>
            전부 지우고 처음부터
          </button>
        </>
      )}
    </Modal>
  )
}

/** 이름만 따로 맞춰볼 때 (테스트·디버그용으로 내보냄) */
export { matchName }
