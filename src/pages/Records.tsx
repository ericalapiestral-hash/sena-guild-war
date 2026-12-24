import { useId, useState } from 'react'
import { Icon } from '../components/Icon'
import { Delta, fmt, periodEnd, roundDate, roundPeriod, WEEKDAYS } from '../lib/stat'
import { datedRecords, RECORD_LABELS, recordRoute, recordSummary, type DestroyerSeries, type RecordKind } from '../lib/records'
import { hiddenNames, rosterNames, todayLocal, useUserData } from '../store'

const MODES = ['siege', 'destroyer'] as const
const monthKey = (date: Date) => date.toISOString().slice(0, 7)
const displayMonth = (key: string) => `${Number(key.slice(0, 4))}년 ${Number(key.slice(5))}월`

export function RecordCalendar() {
  const data = useUserData()
  const records = datedRecords(data)
  const months = [...new Set(records.flatMap(({ date }) => date ? [date.slice(0, 7)] : []))].sort()
  const [period, setPeriod] = useState<string | null>(null)
  const [day, setDay] = useState<number | null>(null)
  const [kind, setKind] = useState<RecordKind | 'all'>('all')
  const month = period ?? months[months.length - 1] ?? todayLocal().slice(0, 7)
  const hasUndated = records.some(({ date }) => !date)
  const currentMonth = month === 'undated' ? months[months.length - 1] ?? todayLocal().slice(0, 7) : month
  const first = new Date(currentMonth + '-01T00:00:00Z')
  const year = first.getUTCFullYear(), monthIndex = first.getUTCMonth()
  const offset = (first.getUTCDay() + 6) % 7
  const next = new Date(first)
  next.setUTCMonth(monthIndex + 1)
  next.setUTCDate(0)
  const days = next.getUTCDate()
  const recordsInMonth = records.filter((record) =>
    (kind === 'all' || record.kind === kind) && (month === 'undated' ? !record.date : record.date?.slice(0, 7) === month),
  ).sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))
  const visible = day === null ? recordsInMonth : recordsInMonth.filter(({ date }) => Number(date?.slice(-2)) === day)
  const roster = rosterNames(data.members), hidden = hiddenNames(data.members)

  function selectMonth(value: string) {
    setPeriod(value)
    setDay(null)
  }

  function stepMonth(step: number) {
    const date = new Date(first)
    date.setUTCMonth(monthIndex + step)
    selectMonth(monthKey(date))
  }

  return (
    <>
      <header className="page-head records-heading">
        <h1>월간 기록</h1>
        <label className="month-select">기록이 있는 달
          <select value={month} onChange={(event) => selectMonth(event.target.value)}>
            {!months.includes(month) && month !== 'undated' && <option value={month}>{displayMonth(month)}</option>}
            {[...months].reverse().map((key) => <option key={key} value={key}>{displayMonth(key)}</option>)}
            {hasUndated && <option value="undated">날짜 미지정</option>}
          </select>
        </label>
      </header>

      <div className="calendar-layout">
        <section className="calendar-panel" aria-label="기록 달력">
          <div className="film-card calendar-cover">
            <div><span>{year}년</span><strong>{String(monthIndex + 1).padStart(2, '0')}</strong></div>
            <span lang="en">{new Intl.DateTimeFormat('en', { month: 'long', timeZone: 'UTC' }).format(first)}</span>
          </div>
          <div className="calendar-body">
            <div className="calendar-heading">
              <button aria-label="이전 달" onClick={() => stepMonth(-1)}><Icon name="chevron" className="previous-month" /></button>
              <h2>{displayMonth(currentMonth)}</h2>
              <button aria-label="다음 달" onClick={() => stepMonth(1)}><Icon name="chevron" /></button>
            </div>
            <div className="calendar-grid">
              {WEEKDAYS.map((label) => <b key={label}>{label}</b>)}
              {Array.from({ length: offset }, (_, i) => <span aria-hidden key={'blank-' + i} />)}
              {Array.from({ length: days }, (_, i) => {
                const number = i + 1
                const registered = month === 'undated' ? [] : recordsInMonth.filter(({ date }) => Number(date!.slice(-2)) === number)
                if (!registered.length) return <span key={number}>{number}</span>
                const types = [...new Set(registered.map((r) => r.kind))]
                return <button key={number} aria-pressed={day === number}
                  aria-label={`${monthIndex + 1}월 ${number}일 ${types.map((t) => RECORD_LABELS[t]).join('·')} 기록 ${registered.length}건`}
                  onClick={() => setDay(day === number ? null : number)}>
                  {number}<span className="calendar-dots" aria-hidden>{types.map((type) => <i className={type} key={type} />)}</span>
                </button>
              })}
            </div>
            <div className="calendar-legend">
              {MODES.map((mode) => <span key={mode}><i className={mode} />{RECORD_LABELS[mode]}</span>)}
            </div>
          </div>
        </section>
        <section className="record-ledger">
          <div className="page-head">
            <h2>{month === 'undated' ? '날짜 미지정' : `${monthIndex + 1}월${day !== null ? ` ${day}일` : ''} 집계표`}</h2>
            <div className="ocean-tabs" aria-label="기록 종류" role="group">
              {(['all', ...MODES] as const).map((mode) => (
                <button key={mode} aria-pressed={kind === mode} onClick={() => { setKind(mode); setDay(null) }}>
                  {mode === 'all' ? '전체' : RECORD_LABELS[mode]}
                </button>
              ))}
            </div>
          </div>
          {day !== null && <button className="small ghost" onClick={() => setDay(null)}>이 달 전체 기록</button>}
          {visible.length === 0 && <p className="muted">이 기간에 표시할 기록이 없어요.</p>}
          {visible.map(({ kind, round, date }) => {
            const summary = recordSummary(kind, round, roster, hidden)
            return (
              <a className="ledger-entry" key={kind + round.id} href={`#/${recordRoute(kind, round)}`}>
                <span className="ledger-date">{date?.slice(-2) ?? '—'}</span>
                <span>
                  <small>{RECORD_LABELS[kind]}</small><b>{round.label}</b>
                  {periodEnd(date, round.endDate) && <small className="ledger-period">{roundPeriod(round)}</small>}
                </span>
                <span className="ledger-total">{summary.rows.length ? fmt(summary.total) : '—'}
                  <small>{kind === 'siege' ? '주간 합계' : '시즌 최종'}</small>
                </span>
                <Icon name="arrow" />
              </a>
            )
          })}
        </section>
      </div>
    </>
  )
}

export function RecordTrends() {
  const id = useId().replace(/:/g, '')
  const data = useUserData()
  const [kind, setKind] = useState<RecordKind>('siege')
  const [series, setSeries] = useState<DestroyerSeries>('value')
  const [selected, setSelected] = useState<string>()
  const hidden = hiddenNames(data.members), roster = rosterNames(data.members)
  const rounds = kind === 'siege' ? data.siegeRounds : data.destroyerRounds
  const metric = kind === 'siege' ? '주간 합계' : series === 'value' ? '시즌 최종 합계' : '중간집계 총계'
  const records = []
  // 값이 있는 최근 회차만 가져온다. 파괴신 중간/최종은 서로 다른 기준이다.
  for (let i = rounds.length - 1; i >= 0 && records.length < 7; i -= 1) {
    const summary = recordSummary(kind, rounds[i], roster, hidden, series)
    if (summary.rows.length) records.unshift({ round: rounds[i], ...summary })
  }
  const visible = records.slice(-6)
  const current = visible.find(({ round }) => round.id === selected) ?? visible[visible.length - 1]
  const previous = current ? records[records.indexOf(current) - 1] : undefined
  const totals = visible.map((record) => record.total)
  const min = Math.min(...totals), max = Math.max(...totals)
  const plot = visible.map(({ round, total }, i) => ({
    round, total,
    x: visible.length === 1 ? 500 : i * 1000 / (visible.length - 1),
    y: max === min ? 120 : 204 - (total - min) * 156 / (max - min),
  }))
  const curve = plot.map(({ x, y }, i) => {
    if (i === 0) return `M${x},${y}`
    const previousPoint = plot[i - 1]
    const mid = (previousPoint.x + x) / 2
    return ` C${mid},${previousPoint.y} ${mid},${y} ${x},${y}`
  }).join('')
  const area = plot.length > 1 ? `${curve} L1000,240 H0 Z` : undefined

  return (
    <>
      <header className="page-head records-heading">
        <h1>점수 추이</h1>
        <div className="ocean-tabs" aria-label="점수 종류" role="group">
          {MODES.map((mode) => <button key={mode} aria-pressed={kind === mode}
            onClick={() => { setKind(mode); setSelected(undefined) }}>{RECORD_LABELS[mode]}</button>)}
        </div>
      </header>
      {kind === 'destroyer' && (
        <div className="trend-series" role="group" aria-label="파괴신 집계 기준">
          {([['value', '시즌 최종'], ['mid', '중간집계 총계']] as const).map(([value, label]) =>
            <button key={value} className="small" aria-pressed={series === value}
              onClick={() => { setSeries(value); setSelected(undefined) }}>{label}</button>,
          )}
        </div>
      )}
      {!current ? <div className="card muted">아직 {metric} 기록이 없어요.</div> : (
        <>
          <section className="trend-card" aria-label="최근 기록 그래프">
            <div className="trend-summary">
              <span>{current.round.label} · {metric}</span>
              <strong>{fmt(current.total)}</strong>
              <div className="trend-delta"><Delta prev={previous?.total} cur={current.total} />
                <span>직전 기록 대비 · {current.rows.length}명 기록</span>
              </div>
              <a className="ocean-link" href={`#/${recordRoute(kind, current.round)}`}>집계표 열기 <Icon name="arrow" /></a>
            </div>
            <div className="trend-plot">
              <div className="trend-drawing">
                <svg aria-hidden viewBox="0 0 1000 240" preserveAspectRatio="none">
                  <defs>
                    <linearGradient id={id} x2="0" y2="1">
                      <stop stopColor="#97d4fb" stopOpacity=".55" /><stop offset="1" stopColor="#355e87" stopOpacity="0" />
                    </linearGradient>
                  </defs>
                  {area && <path d={area} fill={`url(#${id})`} />}
                  {area && [1, 2, 3, 4].map((line) => <path key={line} d={curve} transform={`translate(0 ${line * 11})`}
                    fill="none" stroke="var(--trend-line)" strokeOpacity={0.46 - line * .075} vectorEffect="non-scaling-stroke" />)}
                  <path d={curve} fill="none" stroke="var(--trend-line)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
                </svg>
                {plot.map(({ round, total, x, y }) => (
                  <button key={round.id} className="trend-point" aria-label={`${round.label} ${fmt(total)}`}
                    aria-pressed={current.round.id === round.id} style={{ left: `${x / 10}%`, top: `${y / 2.4}%` }}
                    onClick={() => setSelected(round.id)}>
                    <span aria-hidden />
                  </button>
                ))}
              </div>
              <div className="trend-axis" aria-hidden>
                {plot.map(({ round, x }, index) => <span key={round.id} style={{ left: `${x / 10}%` }}>
                  {roundDate(round.date)?.slice(5).replace('-', '.') ?? String(index + 1)}
                </span>)}
              </div>
            </div>
          </section>
          <h2 className="trend-rank-title">{current.round.label} 상위 기록</h2>
          <ol className="trend-ranks">
            {current.rows.slice(0, 3).map((row) => <li key={row.name}>
              <span>{String(row.rank).padStart(2, '0')}</span><b>{row.name}</b><strong>{fmt(row.total)}</strong>
            </li>)}
          </ol>
        </>
      )}
    </>
  )
}
