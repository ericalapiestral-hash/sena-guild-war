import { useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Icon } from './Icon'
import { Modal } from './Modal'
import { roundDate, WEEKDAYS } from '../lib/stat'
import { todayLocal } from '../store'

const RANGES = { firstMonth: '0001-01', lastMonth: '9999-12' }
const formatter = new Intl.DateTimeFormat('ko-KR', {
  year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
})

export function StatPeriodPicker({ startDate, endDate, onApply, onClose }: {
  startDate?: string
  endDate?: string
  onApply: (start: string, end: string) => void
  onClose: () => void
}) {
  const [start, setStart] = useState(startDate)
  const [end, setEnd] = useState(endDate)
  const [cursor, setCursor] = useState(startDate ?? todayLocal())
  const daysRef = useRef<HTMLDivElement>(null)
  const moveFocus = useRef(false)
  const month = cursor.slice(0, 7)
  const first = new Date(month + '-01T00:00:00Z')
  const last = new Date(first)
  last.setUTCMonth(first.getUTCMonth() + 1, 0)
  const offset = (first.getUTCDay() + 6) % 7
  const choosingEnd = !!start && !end

  useLayoutEffect(() => {
    if (!moveFocus.current) return
    moveFocus.current = false
    daysRef.current?.querySelector<HTMLButtonElement>('[data-date="' + cursor + '"]')?.focus()
  }, [cursor])

  function changeMonth(delta: number) {
    const date = new Date(first)
    date.setUTCMonth(first.getUTCMonth() + delta)
    const next = roundDate(date.toISOString().slice(0, 10))
    if (next) setCursor(next)
  }

  function moveDay(event: KeyboardEvent<HTMLButtonElement>, day: string) {
    const offsetByKey = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }
    const delta = offsetByKey[event.key as keyof typeof offsetByKey]
    if (!delta) return
    event.preventDefault()
    const next = new Date(day + 'T00:00:00Z')
    next.setUTCDate(next.getUTCDate() + delta)
    const date = roundDate(next.toISOString().slice(0, 10))
    if (date) {
      moveFocus.current = true
      setCursor(date)
    }
  }

  function selectDay(date: string) {
    if (!start || end) {
      setStart(date)
      setEnd(undefined)
    } else if (date < start) {
      setEnd(start)
      setStart(date)
    } else {
      setEnd(date)
    }
  }

  return (
    <Modal title="기록 기간 선택" onClose={onClose} footer={
      <>
        <button type="button" onClick={() => { setStart(undefined); setEnd(undefined) }} disabled={!start}>다시 선택</button>
        <button type="button" className="primary" onClick={() => { if (start && end) onApply(start, end) }}
          disabled={!start || !end}>기간 적용</button>
      </>
    }>
      <div className="calendar-heading">
        <button type="button" aria-label="이전 달" onClick={() => changeMonth(-1)} disabled={month === RANGES.firstMonth}>
          <Icon name="chevron" className="previous-month" />
        </button>
        <h3 aria-live="polite">{first.getUTCFullYear()}년 {first.getUTCMonth() + 1}월</h3>
        <button type="button" aria-label="다음 달" onClick={() => changeMonth(1)} disabled={month === RANGES.lastMonth}>
          <Icon name="chevron" />
        </button>
      </div>
      <div className="calendar-grid range-calendar" ref={daysRef} role="group" aria-label="기간 선택 달력">
        {WEEKDAYS.map((day) => <b key={day}>{day}</b>)}
        {Array.from({ length: offset }, (_, i) => <span key={'blank-' + i} aria-hidden />)}
        {Array.from({ length: last.getUTCDate() }, (_, i) => {
          const day = i + 1
          const date = month + '-' + String(day).padStart(2, '0')
          const endpoint = date === start || date === end
          const inside = !!start && !!end && start <= date && date <= end
          const name = formatter.format(new Date(date + 'T00:00:00Z'))
          return (
            <button type="button" key={date} data-date={date} tabIndex={cursor === date ? 0 : -1}
              aria-label={name + (date === start && date === end ? ' 시작일과 종료일' : date === start ? ' 시작일' : date === end ? ' 종료일' : '')}
              aria-pressed={endpoint || inside} className={endpoint ? 'range-edge' : inside ? 'range-inside' : ''}
              onFocus={() => setCursor(date)}
              onKeyDown={(event) => moveDay(event, date)}
              onClick={() => selectDay(date)}>{day}</button>
          )
        })}
      </div>
      <p className="range-summary" role="status">
        {!start ? '시작일을 선택하세요.' : choosingEnd ? start + '부터 · 종료일을 선택하세요.' : start + ' ~ ' + end}
      </p>
    </Modal>
  )
}
