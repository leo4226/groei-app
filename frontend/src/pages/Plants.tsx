import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { alerts, icons } from '../api/client'
import BulkArchiveBar from '../components/plants/BulkArchiveBar'
import FilterChip, { Count } from '../components/plants/FilterChip'
import { PlantGrid, PlantGridEmpty, PlantGridSkeleton, ResultsBar } from '../components/plants/PlantCollection'
import PlantFactCard from '../components/plants/PlantFactCard'
import RecentCareSection from '../components/plants/RecentCareSection'
import { stripLabelEmoji } from '../components/plants/stripLabelEmoji'
import Glyph from '../components/ui/Glyph'
import ReadOnlyBanner from '../components/ui/ReadOnlyBanner'
import { useFormLabels, useTypeLabels } from '../constants/plantLabels'
import { useT } from '../context/LanguageContext'
import { useCapabilities } from '../hooks/useCapabilities'
import { useIsMobile } from '../hooks/useIsMobile'
import { usePlantFilters } from '../hooks/usePlantFilters'
import { useFloreren } from '../store/useFloreren'
import type { Plant, PlantIcon } from '../types'
import { plantSearchText } from '../utils/plantDisplayName'

const DiscoveriesSection = lazy(() => import('../components/discoveries/DiscoveriesSection'))

/** Plant is outdoor (tuin) when its map has map_type='outdoor'. Null map_id → fallback to huis. */
const isOutdoor = (plant: Plant, mapTypeByMapId: Map<number, 'outdoor' | 'indoor'>) => {
  if (plant.map_id == null) return false
  return mapTypeByMapId.get(plant.map_id) === 'outdoor'
}

export default function Plants() {
  const plants = useFloreren((s) => s.plants)
  const isLoading = useFloreren((s) => s.isLoading)
  const maps = useFloreren((s) => s.maps)
  const bulkArchivePlants = useFloreren((s) => s.bulkArchivePlants)
  const PLANT_TYPE_LABELS = useTypeLabels()
  const FORM_LABELS = useFormLabels()
  const t = useT()
  const isMobile = useIsMobile(720)
  const { canEdit } = useCapabilities()
  const [searchParams] = useSearchParams()
  const { filters, setFilter, clearFilters, flush } = usePlantFilters()
  const { area: filterArea, type: filterType, form: filterForm, query } = filters
  // The field follows every keystroke at once; the grid catches up right after.
  const gridFilters = useDeferredValue(filters)
  const navigate = useNavigate()
  const alertsOnly = searchParams.get('alerts') === '1'
  const [alertPlantIds, setAlertPlantIds] = useState<number[] | null>(null)
  const [iconCatalog, setIconCatalog] = useState<PlantIcon[]>(() => icons.loaded())
  const [showFilterSheet, setShowFilterSheet] = useState(false)
  const [isSelecting, setIsSelecting] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [activeTab, setActiveTab] = useState<'plants' | 'journal'>('plants')

  const [archiving, setArchiving] = useState(false)
  const [archiveFailed, setArchiveFailed] = useState(false)

  const toggleSelect = useCallback((id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const clearSelection = () => {
    setSelectedIds(new Set())
    setIsSelecting(false)
    setArchiveFailed(false)
  }

  const handleBulkArchive = async () => {
    const ids = [...selectedIds]
    if (ids.length === 0) return
    const msg = t.plantsPage.bulkArchiveConfirm(ids.length)
    if (!window.confirm(msg)) return
    setArchiving(true)
    setArchiveFailed(false)
    try {
      await bulkArchivePlants(ids)
      clearSelection()
    } catch (e) {
      console.warn(e)
      setArchiveFailed(true) // the selection stays, so it can be tried again
    } finally {
      setArchiving(false)
    }
  }

  useEffect(() => {
    icons.catalog().then(setIconCatalog).catch(() => {})
  }, [])

  useEffect(() => {
    if (alertsOnly) {
      alerts.summary()
        .then(s => setAlertPlantIds(s.plant_ids_with_alerts))
        .catch(() => setAlertPlantIds([]))
    } else {
      setAlertPlantIds(null)
    }
  }, [alertsOnly])

  const iconMap = useMemo(() => {
    const m = new Map<string, PlantIcon>()
    iconCatalog.forEach(icon => m.set(icon.id, icon))
    return m
  }, [iconCatalog])

  const mapTypeByMapId = useMemo(() => {
    const m = new Map<number, 'outdoor' | 'indoor'>()
    maps.forEach(map => m.set(map.id, map.map_type))
    return m
  }, [maps])

  const tuinCount = plants.filter(p => isOutdoor(p, mapTypeByMapId)).length
  const huisCount = plants.filter(p => !isOutdoor(p, mapTypeByMapId)).length

  const typeCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    plants.forEach(p => {
      const t = p.plant_type || 'unknown'
      counts[t] = (counts[t] || 0) + 1
    })
    counts.all = plants.length
    return counts
  }, [plants])

  const formCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    plants.forEach(p => {
      if (!p.icon_key) return
      const icon = iconMap.get(p.icon_key)
      const form = icon?.form || 'other'
      counts[form] = (counts[form] || 0) + 1
    })
    counts.all = plants.length
    return counts
  }, [plants, iconMap])

  const filtered = useMemo(() => {
    const { area, type, form, query } = gridFilters
    const q = query.trim().toLowerCase()
    const alertIds = alertsOnly && alertPlantIds ? new Set(alertPlantIds) : null
    return plants.filter((p) => {
      if (alertIds && !alertIds.has(p.id)) return false
      if (area !== 'all' && isOutdoor(p, mapTypeByMapId) !== (area === 'tuin')) return false
      if (type !== 'all' && (p.plant_type || 'unknown') !== type) return false
      if (form !== 'all' && ((p.icon_key && iconMap.get(p.icon_key)?.form) || 'other') !== form) return false
      return !q || plantSearchText(p, t.locale).includes(q)
    })
  }, [plants, gridFilters, alertsOnly, alertPlantIds, mapTypeByMapId, iconMap, t.locale])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault()
        const input = document.querySelector<HTMLInputElement>('#plant-search')
        input?.focus()
        input?.select()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  const activeFilterCount = (filterArea !== 'all' ? 1 : 0) + (filterType !== 'all' ? 1 : 0) + (filterForm !== 'all' ? 1 : 0) + (query ? 1 : 0)
  const hasActiveFilters = activeFilterCount > 0

  const categoryCount = new Set(plants.map(p => p.plant_type).filter(Boolean)).size
  const activeTypeLabel = filterType !== 'all' ? PLANT_TYPE_LABELS[filterType] || filterType : null
  const activeFormLabel = filterForm !== 'all' ? FORM_LABELS[filterForm] || filterForm : null
  const typeFilterOptions = Object.entries(PLANT_TYPE_LABELS).filter(([key]) => key === filterType || (typeCounts[key] || 0) > 0)
  const formFilterOptions = Object.entries(FORM_LABELS).filter(([key]) => key === 'all' || key === filterForm || (formCounts[key] || 0) > 0)

  const sectionLabel = query
    ? t.plantsPage.sectionSearchResults
    : filterArea === 'tuin' ? t.plantsPage.sectionGarden
    : filterArea === 'huis' ? t.plantsPage.sectionHouse
    : activeTypeLabel ? `§ ${activeTypeLabel}`
    : t.plantsPage.sectionCollection

  const collection = isLoading ? <PlantGridSkeleton isMobile={isMobile} /> : (
    <>
      <ResultsBar
        isMobile={isMobile}
        searching={!!query}
        shown={filtered.length}
        sectionLabel={sectionLabel}
        activeFilterCount={activeFilterCount}
        onOpenFilters={() => setShowFilterSheet(true)}
      />
      {filtered.length === 0 ? (
        <PlantGridEmpty isMobile={isMobile} filtering={plants.length > 0} />
      ) : (
        <div onClickCapture={flush}>
        <PlantGrid
          plants={filtered}
          iconMap={iconMap}
          isMobile={isMobile}
          isSelecting={isSelecting}
          selectedIds={selectedIds}
          onToggle={toggleSelect}
        />
        </div>
      )}
    </>
  )

  const bulkBar = (
    <BulkArchiveBar
      count={selectedIds.size}
      busy={archiving}
      failed={archiveFailed}
      onCancel={clearSelection}
      onArchive={handleBulkArchive}
    />
  )

  // ──────────────────────── DESKTOP LAYOUT ────────────────────────
  if (!isMobile) {
    return (
      <div style={{ paddingBottom: 80 }}>
        {!canEdit && (
          <div style={{ maxWidth: 1800, margin: '0 auto', padding: '24px clamp(24px, 3vw, 56px) 0' }}>
            <ReadOnlyBanner />
          </div>
        )}
        {/* Header */}
        <header className="plants-header" style={{
          maxWidth: 1800,
          margin: '0 auto',
          padding: '40px clamp(24px, 3vw, 56px) 20px',
          borderBottom: '1px solid var(--color-border)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-end',
          flexWrap: 'wrap',
          gap: 20,
        }}>
          <div>
            <p style={{
              fontFamily: 'var(--font-mono)',
              fontSize: 10,
              letterSpacing: '0.2em',
              textTransform: 'uppercase',
              color: 'var(--color-text-muted)',
              margin: '0 0 8px 0',
              display: 'flex',
              alignItems: 'center',
              gap: 12,
            }}>
              <span style={{ width: 24, height: 1, background: 'var(--color-border)', flex: 'none' }} />
              {t.plantsPage.subtitleEst}
              <span style={{ flex: 1, height: 1, background: 'var(--color-border)' }} />
            </p>
            <h1 style={{
              fontFamily: 'var(--font-heading)',
              fontWeight: 500,
              fontSize: 'clamp(36px, 5vw, 56px)',
              lineHeight: 0.95,
              letterSpacing: '-0.02em',
              color: 'var(--color-text)',
              margin: 0,
            }}>
              {t.plantsPage.title}.
            </h1>
            <p style={{
              fontFamily: 'var(--font-heading)',
              fontStyle: 'italic',
              fontSize: 15,
              lineHeight: 1.5,
              color: 'var(--color-text-soft)',
              maxWidth: 440,
              margin: '8px 0 0 0',
            }}>
              {t.plantsPage.subtitle}
            </p>
          </div>
          <div style={{ display: 'flex', gap: 28 }}>
            <div style={{ textAlign: 'right' }}>
              <span style={{
                fontFamily: 'var(--font-heading)', fontSize: 34, fontWeight: 500,
                lineHeight: 1, color: 'var(--color-primary)', display: 'block',
              }}>{plants.length}</span>
              <span style={{
                fontFamily: 'var(--font-mono)', fontSize: 9, textTransform: 'uppercase',
                letterSpacing: '0.15em', color: 'var(--color-text-muted)', marginTop: 4,
              }}>{t.plantsPage.countPlants}</span>
            </div>
            <div style={{ textAlign: 'right' }}>
              <span style={{
                fontFamily: 'var(--font-heading)', fontSize: 34, fontWeight: 500,
                lineHeight: 1, color: 'var(--color-primary)', display: 'block',
              }}>{categoryCount}</span>
              <span style={{
                fontFamily: 'var(--font-mono)', fontSize: 9, textTransform: 'uppercase',
                letterSpacing: '0.15em', color: 'var(--color-text-muted)', marginTop: 4,
              }}>{t.plantsPage.countCategories}</span>
            </div>
          </div>
        </header>

        <main style={{ maxWidth: 1800, margin: '0 auto', padding: '20px clamp(24px, 3vw, 56px) 0' }}>

          {/* ── Primary tab navigation — plants vs. field journal ── */}
          <nav aria-label={t.plantsPage.title} style={{
            display: 'flex', justifyContent: 'center', marginBottom: 18,
          }}>
            <div style={{
              display: 'flex', alignItems: 'center', gap: 2, padding: 3,
              borderRadius: 100, border: '1px solid var(--color-border)',
              background: 'color-mix(in srgb, var(--color-bg-warm) 78%, var(--color-surface))',
              boxShadow: '0 3px 10px rgba(31,42,30,0.04)',
            }}>
              <button
                onClick={() => setActiveTab('plants')}
                style={{
                  fontFamily: 'var(--font-heading)', fontSize: 16, fontWeight: activeTab === 'plants' ? 600 : 500,
                  padding: '10px 22px', borderRadius: 100, cursor: 'pointer', border: 'none',
                  background: activeTab === 'plants' ? 'var(--color-primary)' : 'transparent',
                  color: activeTab === 'plants' ? '#fff' : 'var(--color-text-soft)',
                  transition: 'all 0.2s', display: 'flex', alignItems: 'center', gap: 8,
                }}
                onMouseEnter={e => { if (activeTab !== 'plants') e.currentTarget.style.background = 'var(--color-surface)' }}
                onMouseLeave={e => { if (activeTab !== 'plants') e.currentTarget.style.background = 'transparent' }}
              >
                <Glyph name="sprout" size={17} strokeWidth={2} />
                {t.discovery.myPlantsTab}
              </button>
              <button
                onClick={() => setActiveTab('journal')}
                style={{
                  fontFamily: 'var(--font-heading)', fontSize: 16, fontWeight: activeTab === 'journal' ? 600 : 500,
                  padding: '10px 22px', borderRadius: 100, cursor: 'pointer', border: 'none',
                  background: activeTab === 'journal' ? 'var(--color-primary)' : 'transparent',
                  color: activeTab === 'journal' ? '#fff' : 'var(--color-text-soft)',
                  transition: 'all 0.2s', display: 'flex', alignItems: 'center', gap: 8,
                }}
                onMouseEnter={e => { if (activeTab !== 'journal') e.currentTarget.style.background = 'var(--color-surface)' }}
                onMouseLeave={e => { if (activeTab !== 'journal') e.currentTarget.style.background = 'transparent' }}
              >
                <Glyph name="book" size={17} strokeWidth={2} />
                {t.discovery.journalTab}
              </button>
            </div>
          </nav>

          <section aria-label={t.plantsPage.filterButton} style={{
            border: '1px solid var(--color-border)',
            borderRadius: 28,
            background: 'color-mix(in srgb, var(--color-surface) 82%, transparent)',
            boxShadow: '0 12px 36px rgba(31,42,30,0.05)',
            padding: 16,
          }}>
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(320px, 1fr) auto',
              gap: 16,
              alignItems: 'center',
            }}>
              <div style={{ position: 'relative' }}>
                <svg style={{ position: 'absolute', left: 14, top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-muted)', pointerEvents: 'none' }}
                  width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
                >
                  <circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>
                </svg>
                <input id="plant-search" type="text" value={query}
                  onChange={e => setFilter('query', e.target.value)}
                  placeholder={t.plantsPage.searchPlaceholder}
                  style={{
                    width: '100%', padding: '13px 50px 13px 42px', borderRadius: 100,
                    border: '1px solid var(--color-border)', background: 'var(--color-surface)',
                    color: 'var(--color-text)', fontSize: 15, fontFamily: 'var(--font-heading)',
                    boxShadow: '0 1px 2px rgba(31,42,30,0.04)', boxSizing: 'border-box', outline: 'none',
                  }}
                  onFocus={e => { e.currentTarget.style.borderColor = 'var(--color-primary)'; e.currentTarget.style.boxShadow = '0 0 0 4px rgba(47,93,58,0.12), 0 1px 2px rgba(31,42,30,0.04)'; }}
                  onBlur={e => { e.currentTarget.style.borderColor = 'var(--color-border)'; e.currentTarget.style.boxShadow = '0 1px 2px rgba(31,42,30,0.04)'; }}
                />
                <span style={{
                  position: 'absolute', right: 12, top: '50%', transform: 'translateY(-50%)',
                  fontFamily: 'var(--font-mono)', fontSize: 9, color: 'var(--color-text-muted)',
                  background: 'var(--color-bg-warm)', padding: '3px 7px', borderRadius: 5,
                  border: '1px solid var(--color-border)', pointerEvents: 'none',
                }}>
                  {navigator.platform.toLowerCase().includes('mac') ? '⌘K' : 'Ctrl K'}
                </span>
              </div>

              <div style={{ display: 'flex', gap: 10, alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                {canEdit && (
                  <>
                    <button onClick={() => navigate('/identify', { state: { mode: 'discover' } })} style={{
                      fontFamily: 'var(--font-body)', fontSize: 13, fontWeight: 500,
                      color: 'var(--color-text-soft)', padding: '10px 16px',
                      border: '1px solid var(--color-border)', borderRadius: 100, whiteSpace: 'nowrap',
                      transition: 'all 0.15s', flexShrink: 0, background: 'transparent', cursor: 'pointer',
                      display: 'flex', alignItems: 'center', gap: 6,
                    }}
                      onMouseEnter={e => { e.currentTarget.style.borderColor = 'var(--color-primary)'; e.currentTarget.style.color = 'var(--color-primary)'; }}
                      onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--color-border)'; e.currentTarget.style.color = 'var(--color-text-soft)'; }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                        <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                        <circle cx="12" cy="13" r="4"/>
                      </svg>
                      {t.discovery.identifyWild}
                    </button>
                    <button onClick={() => navigate('/photo-round')} style={{
                      fontFamily: 'var(--font-body)', fontSize: 13, fontWeight: 500,
                      color: 'var(--color-text-soft)', padding: '10px 16px',
                      border: '1px solid var(--color-border)', borderRadius: 100, whiteSpace: 'nowrap',
                      transition: 'all 0.15s', flexShrink: 0, background: 'transparent', cursor: 'pointer',
                      display: 'flex', alignItems: 'center', gap: 6,
                    }}
                      onMouseEnter={e => { e.currentTarget.style.borderColor = 'var(--color-primary)'; e.currentTarget.style.color = 'var(--color-primary)'; }}
                      onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--color-border)'; e.currentTarget.style.color = 'var(--color-text-soft)'; }}
                    >
                      {t.photoRound.startFromPlants}
                    </button>
                    <button onClick={() => navigate('/plants/add')} style={{
                      fontFamily: 'var(--font-body)', fontSize: 13, fontWeight: 600,
                      color: 'var(--color-surface)', textDecoration: 'none', padding: '10px 17px',
                      border: '1px solid var(--color-primary)', borderRadius: 100, whiteSpace: 'nowrap',
                      transition: 'all 0.15s', flexShrink: 0, background: 'var(--color-primary)', cursor: 'pointer',
                    }}
                      onMouseEnter={e => { e.currentTarget.style.transform = 'translateY(-1px)'; }}
                      onMouseLeave={e => { e.currentTarget.style.transform = 'translateY(0)'; }}
                    >
                      {t.plantsPage.addButton}
                    </button>
                  </>
                )}
                {isSelecting ? (
                  <button onClick={clearSelection} style={{
                    fontFamily: 'var(--font-body)', fontSize: 13, fontWeight: 500,
                    color: 'var(--color-text-soft)', padding: '10px 16px',
                    border: '1px solid var(--color-border)', borderRadius: 100, whiteSpace: 'nowrap',
                    transition: 'all 0.15s', flexShrink: 0, background: 'transparent', cursor: 'pointer',
                  }}>
                    {t.common.cancel}
                  </button>
                ) : canEdit && (
                  <button onClick={() => setIsSelecting(true)} style={{
                    fontFamily: 'var(--font-body)', fontSize: 13, fontWeight: 500,
                    color: 'var(--color-text-soft)', padding: '10px 16px',
                    border: '1px solid var(--color-border)', borderRadius: 100, whiteSpace: 'nowrap',
                    transition: 'all 0.15s', flexShrink: 0, background: 'transparent', cursor: 'pointer',
                  }}
                    onMouseEnter={e => { e.currentTarget.style.borderColor = 'var(--color-primary)'; e.currentTarget.style.color = 'var(--color-primary)'; }}
                    onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--color-border)'; e.currentTarget.style.color = 'var(--color-text-soft)'; }}
                  >
                    {t.plantsPage.select}
                  </button>
                )}
              </div>
            </div>

            {activeTab === 'plants' && (
              <div style={{
                marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--color-border-soft)',
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                gap: 16, flexWrap: 'wrap',
              }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span style={{
                    fontFamily: 'var(--font-mono)', fontSize: 9, textTransform: 'uppercase',
                    letterSpacing: '0.2em', color: 'var(--color-text-muted)', marginRight: 2,
                  }}>{t.plantsPage.filterButton}</span>
                  <select value={filterType} onChange={e => setFilter('type', e.target.value)} style={{
                    minWidth: 150, padding: '8px 34px 8px 12px', borderRadius: 100,
                    border: '1px solid var(--color-border)', background: 'var(--color-surface)',
                    color: 'var(--color-text-soft)', fontFamily: 'var(--font-body)', fontSize: 12,
                    outline: 'none', cursor: 'pointer',
                  }}>
                    <option value="all">{t.plantsPage.filterType}: {t.plantsPage.filterAll} ({typeCounts.all})</option>
                    {typeFilterOptions.map(([key, label]) => (
                      <option key={key} value={key}>{stripLabelEmoji(label)} ({typeCounts[key] || 0})</option>
                    ))}
                  </select>
                  <select value={filterForm} onChange={e => setFilter('form', e.target.value)} style={{
                    minWidth: 150, padding: '8px 34px 8px 12px', borderRadius: 100,
                    border: '1px solid var(--color-border)', background: 'var(--color-surface)',
                    color: 'var(--color-text-soft)', fontFamily: 'var(--font-body)', fontSize: 12,
                    outline: 'none', cursor: 'pointer',
                  }}>
                    {formFilterOptions.map(([key, label]) => (
                      <option key={key} value={key}>{key === 'all' ? `${t.plantsPage.filterForm}: ${label}` : stripLabelEmoji(label)} ({formCounts[key] || 0})</option>
                    ))}
                  </select>
                  {hasActiveFilters && (
                    <button onClick={clearFilters} style={{
                      fontFamily: 'var(--font-mono)', fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.16em',
                      color: 'var(--color-primary)', border: 'none', background: 'transparent', cursor: 'pointer', padding: '8px 0',
                    }}>
                      {t.plantsPage.alertShowAll}
                    </button>
                  )}
                </div>

                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                  <span style={{
                    fontFamily: 'var(--font-mono)', fontSize: 10, textTransform: 'uppercase',
                    letterSpacing: '0.2em', color: 'var(--color-text-muted)', marginRight: 2,
                  }}>{t.plantsPage.filterLocation}</span>
                  <FilterChip active={filterArea === 'all'} onClick={() => setFilter('area', 'all')}>
                    {t.plantsPage.filterAll}<Count>{plants.length}</Count>
                  </FilterChip>
                  <FilterChip active={filterArea === 'huis'} onClick={() => setFilter('area', 'huis')}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <Glyph name="home" size={14} strokeWidth={2} />
                      {t.plantsPage.filterHouse}<Count>{huisCount}</Count>
                    </span>
                  </FilterChip>
                  <FilterChip active={filterArea === 'tuin'} onClick={() => setFilter('area', 'tuin')}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <Glyph name="leaf" size={14} strokeWidth={2} />
                      {t.plantsPage.filterGarden}<Count>{tuinCount}</Count>
                    </span>
                  </FilterChip>
                </div>
              </div>
            )}

            {activeTab === 'plants' && (activeTypeLabel || activeFormLabel) && (
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 10 }}>
                {activeTypeLabel && (
                  <FilterChip compact active onClick={() => setFilter('type', 'all')}>
                    {stripLabelEmoji(activeTypeLabel)} ×
                  </FilterChip>
                )}
                {activeFormLabel && (
                  <FilterChip compact active variant="terra" onClick={() => setFilter('form', 'all')}>
                    {stripLabelEmoji(activeFormLabel)} ×
                  </FilterChip>
                )}
              </div>
            )}
          </section>

          {activeTab === 'journal' && (
            <div style={{ marginTop: 18 }}>
              <Suspense fallback={<div style={{ padding: 24, color: 'var(--color-text-soft)' }}>...</div>}>
                <DiscoveriesSection />
              </Suspense>
            </div>
          )}

          {activeTab === 'plants' && alertsOnly && (
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '8px 12px', marginBottom: 12, marginTop: 18,
              background: '#fffac2', borderRadius: 10, border: '1px solid var(--color-due)',
            }}>
              <p style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--color-text)' }}>
                {t.plantsPage.alertBanner}
              </p>
              <button onClick={() => navigate('/plants')} style={{
                fontSize: 12, color: 'var(--color-text)', background: 'none',
                border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline',
              }}>
                {t.plantsPage.alertShowAll}
              </button>
            </div>
          )}

          {activeTab === 'plants' && (
            <>
              <section style={{ marginTop: alertsOnly ? 0 : 18 }}>
                {collection}
              </section>
              {!isSelecting && (
                <section style={{ marginTop: 28 }}>
                  <PlantFactCard />
                  <RecentCareSection />
                </section>
              )}
            </>
          )}

          {canEdit && isSelecting && bulkBar}
        </main>
      </div>
    )
  }

  // ───────────────────────── MOBILE LAYOUT ─────────────────────────
  return (
    <div style={{ paddingBottom: 80 }}>
      {/* Browser chrome spacer — zorgt dat sticky header niet achter URL bar verdwijnt op mobiel */}
      <div style={{ height: 'max(env(safe-area-inset-top, 0px), 48px)' }} />
      {!canEdit && (
        <div style={{ padding: '0 16px 10px' }}>
          <ReadOnlyBanner />
        </div>
      )}
      {/* Sticky compact header */}
      <div style={{
        position: 'sticky', top: 0, zIndex: 20,
        background: 'var(--color-bg)', paddingTop: 12,
      }}>
        {/* Title row.
            Wraps: at 390px the title, count, three icon buttons, "Toevoegen"
            and "Selecteer" do not fit on one line, and without wrapping the
            last control is simply clipped off the right edge — invisible to a
            document-level overflow check, because the row spills inside a
            clipping parent rather than widening the page. */}
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          flexWrap: 'wrap', rowGap: 8,
          padding: '0 16px 8px',
        }}>
          <h1 style={{
            fontFamily: 'var(--font-heading)', fontWeight: 500,
            fontSize: 22, letterSpacing: '-0.01em',
            color: 'var(--color-text)', margin: 0,
            display: 'flex', alignItems: 'center', gap: 10,
          }}>
            {t.plantsPage.title}.
            <span style={{
              fontFamily: 'var(--font-mono)', fontSize: 10,
              fontWeight: 400, color: 'var(--color-text-muted)',
              background: 'var(--color-surface)', padding: '2px 8px',
              borderRadius: 20, border: '1px solid var(--color-border)',
            }}>{filtered.length}</span>
          </h1>
          <div style={{
            display: 'flex', gap: 6, alignItems: 'center',
            flexWrap: 'wrap', justifyContent: 'flex-end', marginLeft: 'auto',
          }}>
            {/* The photo round is a phone-in-the-garden activity, so it needs a
                door on the phone. Its first version only had one in the desktop
                header, which is the one place it is useless. */}
            {canEdit && (
              <>
                <button onClick={() => navigate('/photo-round')} style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  width: 34, height: 34, borderRadius: '50%',
                  background: 'var(--color-surface)', border: '1px solid var(--color-border)',
                  cursor: 'pointer', flexShrink: 0, color: 'var(--color-text-soft)',
                }} aria-label={t.photoRound.startFromPlants} title={t.photoRound.startFromPlants}>
                  <Glyph name="clipboard" size={16} aria-hidden />
                </button>
                <button onClick={() => navigate('/identify', { state: { mode: 'discover' } })} style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  width: 34, height: 34, borderRadius: '50%',
                  background: 'var(--color-surface)', border: '1px solid var(--color-border)',
                  cursor: 'pointer', flexShrink: 0, color: 'var(--color-text-soft)',
                }} aria-label={t.discovery.identifyWild}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                    <circle cx="12" cy="13" r="4"/>
                  </svg>
                </button>
                <button onClick={() => navigate('/plants/add')} style={{
                  fontFamily: 'var(--font-body)', fontSize: 12, fontWeight: 600,
                  color: 'var(--color-surface)', background: 'var(--color-primary)',
                  border: 'none', borderRadius: 100, padding: '6px 14px',
                  cursor: 'pointer', whiteSpace: 'nowrap',
                }}>
                  {t.plantsPage.addButton}
                </button>
                <button
                  onClick={() => isSelecting ? clearSelection() : setIsSelecting(true)}
                  style={{
                    fontFamily: 'var(--font-body)', fontSize: 12, fontWeight: 600,
                    color: isSelecting ? 'var(--color-primary)' : 'var(--color-text-soft)',
                    background: isSelecting ? 'var(--color-bg-warm)' : 'transparent',
                    border: '1px solid var(--color-border)', borderRadius: 100,
                    padding: '6px 14px', cursor: 'pointer', whiteSpace: 'nowrap',
                  }}
                >
                  {isSelecting ? t.common.cancel : t.plantsPage.select}
                </button>
              </>
            )}
          </div>
        </div>

        {/* Search bar */}
        <div style={{ padding: '0 16px 8px', position: 'relative' }}>
          <svg style={{ position: 'absolute', left: 28, top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-muted)', pointerEvents: 'none', zIndex: 1 }}
            width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
          >
            <circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>
          </svg>
          <input
            type="text" value={query}
            onChange={e => setFilter('query', e.target.value)}
            placeholder={t.plantsPage.searchPlaceholder}
            style={{
              width: '100%', padding: '10px 38px', borderRadius: 100,
              border: '1px solid var(--color-border)', background: 'var(--color-surface)',
              color: 'var(--color-text)', fontSize: 14,
              fontFamily: 'var(--font-heading)',
              boxSizing: 'border-box', outline: 'none',
            }}
            onFocus={e => { e.currentTarget.style.borderColor = 'var(--color-primary)'; }}
            onBlur={e => { e.currentTarget.style.borderColor = 'var(--color-border)'; }}
          />
        </div>

        {/* Tab toggle — mobile */}
                <nav aria-label={t.plantsPage.title} style={{ padding: '4px 16px 8px', display: 'flex', justifyContent: 'center' }}>
                  <div style={{
                    display: 'flex', gap: 2, padding: 3, borderRadius: 100,
                    border: '1px solid var(--color-border)', background: 'var(--color-bg-warm)',
                  }}>
                    {(['plants', 'journal'] as const).map((tab) => {
                      const active = activeTab === tab
                      return (
                        <button key={tab} onClick={() => setActiveTab(tab)} style={{
                          fontFamily: 'var(--font-heading)', fontSize: 13, fontWeight: active ? 600 : 500,
                          padding: '8px 16px', borderRadius: 100, cursor: 'pointer', border: 'none',
                          background: active ? 'var(--color-primary)' : 'transparent',
                          color: active ? '#fff' : 'var(--color-text-soft)',
                          display: 'flex', alignItems: 'center', gap: 6, transition: 'all 0.15s',
                        }}>
                          <Glyph name={tab === 'plants' ? 'sprout' : 'book'} size={15} strokeWidth={2} />
                          {tab === 'plants' ? t.discovery.myPlantsTab : t.discovery.journalTab}
                        </button>
                      )
                    })}
                  </div>
                </nav>

        {/* Filter bottom sheet (the trigger lives inline in ResultsBar) */}
        {showFilterSheet && (
          <>
            {/* Overlay */}
            <div
              onClick={() => setShowFilterSheet(false)}
              style={{
                position: 'fixed', inset: 0, zIndex: 200,
                background: 'rgba(0,0,0,0.4)',
              }}
            />
            {/* Sheet */}
            <div
              style={{
                position: 'fixed', bottom: 0, left: 0, right: 0, zIndex: 210,
                background: 'var(--color-surface)',
                borderTopLeftRadius: 24, borderTopRightRadius: 24,
                borderTop: '2px solid var(--color-primary)',
                boxShadow: '0 -8px 30px rgba(0,0,0,0.15)',
                paddingBottom: 'calc(env(safe-area-inset-bottom) + 16px)',
                maxHeight: '88vh', overflowY: 'auto',
                animation: 'slide-up 0.25s ease-out',
              }}
            >
              {/* Drag handle */}
              <button
                onClick={() => setShowFilterSheet(false)}
                aria-label={t.plantsPage.closeFilters}
                style={{
                  display: 'block', margin: '12px auto 8px',
                  padding: '8px 24px', background: 'none', border: 'none',
                  cursor: 'pointer',
                }}
              >
                <div style={{
                  width: 40, height: 4,
                  background: 'var(--color-border)',
                  borderRadius: 999,
                }} />
              </button>
              <div style={{ padding: '12px 20px', display: 'flex', flexDirection: 'column', gap: 20 }}>
                {/* Location */}
                <div>
                  <p style={{
                    fontFamily: 'var(--font-mono)', fontSize: 10,
                    textTransform: 'uppercase', letterSpacing: '0.2em',
                    color: 'var(--color-text-muted)', margin: '0 0 8px 0',
                  }}>
                    {t.plantsPage.filterLocation}
                  </p>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <FilterChip active={filterArea === 'all'} onClick={() => setFilter('area', 'all')}>
                      {t.plantsPage.filterAll}<Count>{plants.length}</Count>
                    </FilterChip>
                    <FilterChip active={filterArea === 'huis'} onClick={() => setFilter('area', 'huis')}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <Glyph name="home" size={15} strokeWidth={2} />
                        {t.plantsPage.filterHouse}<Count>{huisCount}</Count>
                      </span>
                    </FilterChip>
                    <FilterChip active={filterArea === 'tuin'} onClick={() => setFilter('area', 'tuin')}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <Glyph name="leaf" size={15} strokeWidth={2} />
                        {t.plantsPage.filterGarden}<Count>{tuinCount}</Count>
                      </span>
                    </FilterChip>
                  </div>
                </div>

                {/* Type */}
                <div>
                  <p style={{
                    fontFamily: 'var(--font-mono)', fontSize: 10,
                    textTransform: 'uppercase', letterSpacing: '0.2em',
                    color: 'var(--color-text-muted)', margin: '0 0 8px 0',
                  }}>
                    {t.plantsPage.filterType}
                  </p>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <FilterChip label={t.plantsPage.filterAll} count={typeCounts.all}
                      active={filterType === 'all'} onClick={() => setFilter('type', 'all')} />
                    {Object.entries(PLANT_TYPE_LABELS).map(([key, label]) => {
                      const count = typeCounts[key] || 0
                      if (count === 0) return null
                      return (
                        <FilterChip key={key} label={label} count={count}
                          active={filterType === key}
                          onClick={() => setFilter('type', filterType === key ? 'all' : key)}
                        />
                      )
                    })}
                  </div>
                </div>

                {/* Form */}
                <div>
                  <p style={{
                    fontFamily: 'var(--font-mono)', fontSize: 10,
                    textTransform: 'uppercase', letterSpacing: '0.2em',
                    color: 'var(--color-text-muted)', margin: '0 0 8px 0',
                  }}>
                    {t.plantsPage.filterForm}
                  </p>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    {Object.entries(FORM_LABELS).map(([key, label]) => {
                      const count = formCounts[key] || 0
                      const disabled = count === 0 && key !== 'all'
                      return (
                        <FilterChip key={key} label={label} count={count}
                          active={filterForm === key}
                          onClick={() => setFilter('form', filterForm === key ? 'all' : key)}
                          disabled={disabled} variant="terra"
                        />
                      )
                    })}
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Main content */}
      <div style={{ padding: '0 16px' }}>
        {activeTab === 'journal' && (
          <Suspense fallback={<div style={{ padding: 24, color: 'var(--color-text-soft)' }}>...</div>}>
            <DiscoveriesSection />
          </Suspense>
        )}
        {activeTab === 'plants' && alertsOnly && (
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '8px 12px', marginBottom: 10,
            background: '#fffac2', borderRadius: 10, border: '1px solid var(--color-due)',
          }}>
            <p style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--color-text)' }}>
              {t.plantsPage.alertBanner}
            </p>
            <button onClick={() => navigate('/plants')} style={{
              fontSize: 12, color: 'var(--color-text)', background: 'none',
              border: 'none', cursor: 'pointer', padding: 0, textDecoration: 'underline',
            }}>
              {t.plantsPage.alertShowAll}
            </button>
          </div>
        )}

        {activeTab === 'plants' && !isSelecting && <PlantFactCard />}
        {activeTab === 'plants' && collection}
        {activeTab === 'plants' && !isSelecting && <RecentCareSection />}
        {canEdit && isSelecting && bulkBar}
      </div>
    </div>
  )
}
