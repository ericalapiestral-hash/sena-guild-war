import { useMemo, useState } from 'react'
import { roundDate } from '../lib/stat'
import type { StatRound } from '../types'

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

export function StatRoundBrowser({ rounds, current, roundName, onSelect }: {
  rounds: StatRound[]
  current: StatRound
  roundName: string
  onSelect: (id: string) => void
}) {
  const folders = useMemo(() => groupRounds(rounds), [rounds])
  const [browsing, setBrowsing] = useState<{ roundId: string; period: string; year: string; month?: string }>()
  const period = roundDate(current.date)?.slice(0, 7) ?? ''
  const currentYear = period.slice(0, 4)
  const currentMonth = period.slice(5)
  // 기록을 새로 만들거나 날짜를 고치면 그 기록의 폴더를 연다.
  const open = browsing?.roundId === current.id && browsing.period === period ? browsing : undefined
  const year = open && folders.has(open.year) ? open.year : currentYear
  const months = folders.get(year)
  const monthKeys = [...(months?.keys() ?? [])].sort().reverse()
  const month = open?.month && months?.has(open.month)
    ? open.month
    : year === currentYear ? currentMonth : monthKeys[0]
  const visible = months?.get(month) ?? []

  return (
    <nav className="round-folders" aria-label={`${roundName} 기록 찾기`}>
      <div className="round-folder-level">
        <span className="round-folder-label">연도</span>
        <div className="row round-folder-options" role="group" aria-label="연도">
          {[...folders.keys()].sort().reverse().map((key) => (
            <button key={key} type="button" className="small round-folder" aria-pressed={year === key}
              onClick={() => setBrowsing({ roundId: current.id, period, year: key })}>
              {key ? `${key}년` : '날짜 미지정'}
            </button>
          ))}
        </div>
      </div>
      <div className="round-folder-branch">
        {year && (
          <div className="round-folder-level">
            <span className="round-folder-label">월</span>
            <div className="row round-folder-options" role="group" aria-label="월">
              {monthKeys.map((key) => (
                <button key={key} type="button" className="small round-folder" aria-pressed={month === key}
                  onClick={() => setBrowsing({ roundId: current.id, period, year, month: key })}>
                  {Number(key)}월
                </button>
              ))}
            </div>
          </div>
        )}
        <div className={year ? 'round-folder-branch' : undefined}>
          <div className="round-folder-level">
            <span className="round-folder-label">{roundName}</span>
            <div className="row round-folder-options" role="group" aria-label={roundName}>
              {visible.map((round) => (
                <button key={round.id} type="button" className={`small${round.id === current.id ? ' primary' : ''}`}
                  aria-current={round.id === current.id ? 'true' : undefined} onClick={() => { setBrowsing(undefined); onSelect(round.id) }}>
                  {round.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </nav>
  )
}
