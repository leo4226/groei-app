import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import Glyph, { type GlyphName } from '../../components/ui/Glyph'
import { useT } from '../../context/LanguageContext'
import MonthView from './MonthView'
import PhenologyView from './PhenologyView'
import WorkAgendaView from './WorkAgendaView'
import CalendarViewToggle from './CalendarViewToggle'
import CalendarMoonMini from './CalendarMoonMini'
import CalendarFieldNote from './CalendarFieldNote'
import { deepLinkedDate, defaultCalendarView, readCalendarEnv, readCalendarView, type CalendarViewMode } from './calendarViewModel'
import { useIsNarrow } from './useIsNarrow'
import './calendar.css'

const WIDE_CALENDAR_MODES: readonly CalendarViewMode[] = ['month', 'work', 'year']
const NARROW_CALENDAR_MODES: readonly CalendarViewMode[] = ['work', 'year']

function EnvironmentFilter({
  env,
  onChange,
  className,
}: {
  env: string
  onChange(env: string): void
  className?: string
}) {
  const t = useT()

  return (
    <div className={`calendar-environment-filter ${className ?? ''}`}>
      <span className="env-label" aria-hidden="true">{t.calendar.filterLabel}</span>
      {([
        { id: 'all', label: t.common.all, desc: t.calendar.filterDescAll, glyph: 'list' as GlyphName },
        { id: 'tuin', label: t.common.garden, desc: t.calendar.filterDescGarden, glyph: 'leaf' as GlyphName },
        { id: 'huis', label: t.common.house, desc: t.calendar.filterDescHouse, glyph: 'home' as GlyphName },
      ] as const).map(({ id, label, desc, glyph }) => {
        const active = env === id
        return (
          <button
            key={id}
            type="button"
            className={`env-pill ${active ? 'on' : ''}`}
            aria-pressed={active}
            aria-label={`${label} — ${desc}`}
            title={desc}
            onClick={() => onChange(id)}
          >
            <Glyph name={glyph} size={13} /> {label}
          </button>
        )
      })}
    </div>
  )
}

/**
 * The one constant masthead across all three calendar views. The title keeps
 * the Plants/Settings rhythm, while secondary moon and field-note context use
 * the otherwise empty space on the right.
 */
export function CalendarPageMasthead({
  view,
  year,
  month1,
  todayDay,
  compact = false,
}: {
  view: CalendarViewMode
  year: number
  month1: number
  todayDay: number
  compact?: boolean
}) {
  const t = useT()
  const viewLabel = view === 'month' ? t.calendar.month : view === 'work' ? t.calendar.agenda : t.calendar.gardenYear
  const lede = view === 'month'
    ? t.calendar.subtitle
    : view === 'work'
      ? t.calendar.workAgendaSubtitle
      : t.calendar.gardenYearSubtitle

  return (
    <header className="masthead">
      <div className="masthead-title-row">
        <div className="title-block">
          <div className="eyebrow">
            <span>{t.calendar.title}</span>
            <span>{viewLabel}</span>
          </div>
          <h1>{t.calendar.heading}<em>.</em></h1>
          <p className="lede">{lede}</p>
        </div>
        {!compact && (
          <div className="masthead-context masthead-context--header">
            <CalendarMoonMini year={year} month1={month1} todayDay={todayDay} />
            <CalendarFieldNote month1={month1} />
          </div>
        )}
      </div>
    </header>
  )
}

export default function PlanningCalendarPage() {
  const isNarrow = useIsNarrow(720)
  const t = useT()
  const today = new Date()
  // View, filter and day are kept in the URL as well, so going back from a
  // plant returns to the same place. The menu opens a fresh calendar.
  const [params, setParams] = useSearchParams()
  const remember = useCallback((key: 'view' | 'env' | 'date', value: string) => {
    setParams(previous => {
      const next = new URLSearchParams(previous)
      next.set(key, value)
      return next
    }, { replace: true })
  }, [setParams])
  const [view, setView] = useState<CalendarViewMode>(() => readCalendarView(params) ?? defaultCalendarView(isNarrow))
  const [env, setEnv] = useState(() => readCalendarEnv(params))
  // Events in the personal-calendar feed link to `/calendar?date=…`.
  const [deepLink] = useState(() => deepLinkedDate(params))
  const [displayedMonth, setDisplayedMonth] = useState(() => (
    deepLink ? { year: deepLink.year, month1: deepLink.month1 } : {
      year: today.getFullYear(),
      month1: today.getMonth() + 1,
    }
  ))
  const availableModes = isNarrow ? NARROW_CALENDAR_MODES : WIDE_CALENDAR_MODES

  useEffect(() => {
    if (isNarrow && view === 'month') setView('work')
  }, [isNarrow, view])

  const changeView = (next: CalendarViewMode) => {
    setView(next)
    remember('view', next)
  }
  const changeEnv = (next: string) => {
    setEnv(next)
    remember('env', next)
  }

  const environmentFilter = <EnvironmentFilter env={env} onChange={changeEnv} />
  const viewNavigation = (
    <nav className="calendar-view-navigation" data-calendar-view-navigation aria-label={t.calendar.heading}>
      <CalendarViewToggle view={view} availableModes={availableModes} onSet={changeView} />
    </nav>
  )

  return (
    <div className={`cal-page cal-page--${view}`}>
      <CalendarPageMasthead
        view={view}
        year={displayedMonth.year}
        month1={displayedMonth.month1}
        todayDay={today.getDate()}
        compact={isNarrow}
      />
      {view === 'month' ? (
        <MonthView
          onSetView={changeView}
          env={env}
          environmentFilter={environmentFilter}
          viewNavigation={viewNavigation}
          year={displayedMonth.year}
          month1={displayedMonth.month1}
          initialSelectedIso={deepLink?.iso}
          onSelectedChange={iso => remember('date', iso)}
          onMonthChange={(year, month1) => setDisplayedMonth({ year, month1 })}
        />
      ) : (
        view === 'work' ? (
          <WorkAgendaView
            env={env}
            environmentFilter={environmentFilter}
            viewNavigation={viewNavigation}
            onSetView={changeView}
          />
        ) : (
          <PhenologyView
            env={env}
            environmentFilter={environmentFilter}
            viewNavigation={viewNavigation}
          />
        )
      )}
    </div>
  )
}
