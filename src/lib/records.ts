import type { StatRound, UserData } from '../types'
import { roundDate, weekRankMap, weekTotals } from './stat'

export const RECORD_LABELS = { siege: '공성전', destroyer: '파괴신' }
export type RecordKind = keyof typeof RECORD_LABELS
export type DestroyerSeries = 'value' | 'mid'

export function recordRoute(kind: RecordKind, round?: StatRound, view: 'week' | 'day' = 'week', day?: string) {
  if (!round) return kind
  const params = new URLSearchParams({ round: round.id })
  if (kind === 'siege') {
    if (view === 'week') params.set('view', 'week')
    if (view === 'day' && day) params.set('day', day)
  }
  return kind + '/record?' + params.toString()
}

export function datedRecords(data: UserData) {
  return (['siege', 'destroyer'] as const).flatMap((kind) => {
    const rounds = kind === 'siege' ? data.siegeRounds : data.destroyerRounds
    return [...rounds].reverse().map((round) => ({ kind, round, date: roundDate(round.date) }))
  })
}

export function recordSummary(
  kind: RecordKind,
  round: StatRound,
  roster: string[],
  hidden: Set<string>,
  series: DestroyerSeries = 'value',
) {
  if (kind === 'siege') {
    const weekly = weekTotals(round, roster, hidden)
    const ranks = weekRankMap(weekly)
    const rows = weekly.map(({ name, total }) => ({ name, total, rank: ranks.get(name)! }))
    return { rows, total: rows.reduce((sum, row) => sum + row.total, 0) }
  }

  const rows = round.entries
    .flatMap((entry) => {
      const total = entry[series]
      return typeof total === 'number' && !hidden.has(entry.name) ? [{ name: entry.name, total }] : []
    })
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
    .map((row, index, sorted) => ({ ...row, rank: sorted.findIndex((other) => other.total === row.total) + 1 }))
  return { rows, total: rows.reduce((sum, row) => sum + row.total, 0) }
}
