import { useId, useMemo, useState } from 'react'
import { roundDate } from '../lib/stat'
import type { StatRound } from '../types'
import { Icon } from './Icon'

function groupRounds(rounds: StatRound[]) {
  const years = new Map<string, Map<string, StatRound[]>>()
  // 폴더 안에는 최신 등록 기록부터 표시한다. 원본 배열은 이전 회차 비교에 쓰인다.
  for (const round of [...rounds].reverse()) {
    const date = roundDate(round.date) ?? ''
    const year = date.slice(0, 4)
    const month = date.slice(5, 7)
    let months = years.get(year)
    if (!months) {
      months = new Map()
      years.set(year, months)
    }
    const group = months.get(month)
    if (group) group.push(round)
    else months.set(month, [round])
  }
  return years
}

export function StatRoundBrowser({ rounds, current, roundName, onSelect, onAdd }: {
  rounds: StatRound[]
  current: StatRound
  roundName: string
  onSelect: (id: string) => void
  onAdd?: () => void
}) {
  const id = useId()
  const folders = useMemo(() => groupRounds(rounds), [rounds])
  const [expanded, setExpanded] = useState(false)
  const [browsing, setBrowsing] = useState<{
    roundId: string; period: string; year: string; month?: string; level: 'year' | 'month' | 'round'
  }>()
  const period = roundDate(current.date)?.slice(0, 7) ?? ''
  const currentYear = period.slice(0, 4)
  const currentMonth = period.slice(5)
  // 기록을 새로 만들거나 날짜를 고치면 그 기록의 폴더를 연다.
  const open = browsing?.roundId === current.id && browsing.period === period && folders.has(browsing.year)
    ? browsing
    : undefined
  const year = open?.year ?? currentYear
  const months = folders.get(year)
  const monthKeys = [...(months?.keys() ?? [])].sort().reverse()
  const month = open?.month && months?.has(open.month)
    ? open.month
    : year === currentYear ? currentMonth : monthKeys[0]
  const visible = months?.get(month) ?? []
  const level = open?.level ?? 'round'
  const showMonths = level !== 'year' && year !== ''
  const showRounds = level === 'round'
  const currentPath = currentYear ? `${currentYear}년 › ${Number(currentMonth)}월` : '날짜 미지정'

  function toggleYear(key: string) {
    if (key === year) {
      setBrowsing({ roundId: current.id, period, year, month, level: level === 'year' ? 'round' : 'year' })
    } else {
      setBrowsing({ roundId: current.id, period, year: key, level: 'round' })
    }
  }

  function toggleMonth(key: string) {
    setBrowsing({ roundId: current.id, period, year, month: key, level: key === month && showRounds ? 'month' : 'round' })
  }

  return (
    <div className="round-archive">
      <div className="round-archive-head">
        <button type="button" className="round-archive-toggle" aria-expanded={expanded} aria-controls={`${id}-folders`}
          aria-labelledby={`${id}-title`} aria-describedby={`${id}-path`} onClick={() => setExpanded(!expanded)}>
          <span className="round-archive-icon"><Icon name="folder" /></span>
          <span className="round-archive-text">
            <strong id={`${id}-title`}>기록 찾기</strong>
            <span className="round-archive-path" id={`${id}-path`}>{currentPath} › {current.label}</span>
          </span>
          <Icon name="chevron" className="round-folder-chevron" />
        </button>
        {onAdd && <button type="button" className="small primary round-archive-add" onClick={onAdd}>+ 새 {roundName}</button>}
      </div>
      <nav className="round-folders" id={`${id}-folders`} aria-label={`${roundName} 기록 찾기`} hidden={!expanded}>
        <div className="round-folder-column">
          <span className="round-folder-label">연도</span>
          <div className="round-folder-options" role="group" aria-label="연도">
            {[...folders.keys()].sort().reverse().map((key) => (
              <button key={key} type="button" className="small round-folder" aria-expanded={year === key && level !== 'year'}
                aria-controls={key ? `${id}-months ${id}-rounds` : `${id}-rounds`} onClick={() => toggleYear(key)}>
                {key ? `${key}년` : '날짜 미지정'}
                <Icon name="chevron" className="round-folder-chevron" />
              </button>
            ))}
          </div>
        </div>
        <div className="round-folder-column round-folder-months" id={`${id}-months`} hidden={!showMonths}>
          <span className="round-folder-label">월</span>
          <div className="round-folder-options" role="group" aria-label="월">
            {monthKeys.map((key) => (
              <button key={key} type="button" className="small round-folder" aria-expanded={month === key && showRounds}
                aria-controls={`${id}-rounds`} onClick={() => toggleMonth(key)}>
                {Number(key)}월
                <Icon name="chevron" className="round-folder-chevron" />
              </button>
            ))}
          </div>
        </div>
        <div className="round-folder-column round-folder-records" id={`${id}-rounds`} hidden={!showRounds}>
          <span className="round-folder-label">{roundName}</span>
          <div className="round-folder-options" role="group" aria-label={roundName}>
            {visible.map((round) => (
              <button key={round.id} type="button" className="small round-folder-record"
                aria-current={round.id === current.id ? 'true' : undefined} onClick={() => { setBrowsing(undefined); onSelect(round.id) }}>
                {round.label}
              </button>
            ))}
          </div>
        </div>
      </nav>
    </div>
  )
}
