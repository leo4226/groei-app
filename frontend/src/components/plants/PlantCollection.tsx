import { memo } from 'react'
import { useT } from '../../context/LanguageContext'
import type { Plant, PlantIcon } from '../../types'
import PageDecor from '../PageDecor'
import PlantCard from './PlantCard'

type ResultsBarProps = {
  isMobile: boolean
  searching: boolean
  shown: number
  sectionLabel: string
  activeFilterCount: number
  onOpenFilters: () => void
}

/** The count above the grid, with the filter button (phone) or section name. */
export function ResultsBar({ isMobile, searching, shown, sectionLabel, activeFilterCount, onOpenFilters }: ResultsBarProps) {
  const t = useT()
  const hasActiveFilters = activeFilterCount > 0
  return (
    <div style={{
      display: 'flex', justifyContent: 'space-between', alignItems: 'center',
      padding: '12px 0 14px',
      borderBottom: '1px solid var(--color-border)',
      marginBottom: 14,
    }}>
      <p style={{
        margin: 0, fontFamily: 'var(--font-heading)', fontStyle: 'italic',
        fontSize: isMobile ? 13 : 15, color: 'var(--color-text-soft)',
      }}>
        {searching
          ? t.plantsPage.found(shown)
          : t.plantsPage.showAll(shown)
        }
      </p>
      {isMobile ? (
        // Filter trigger sits beside the count on mobile (no longer floating
        // above the fun-fact card). Font tuned to sit level with the italic
        // count text next to it.
        <button
          onClick={onOpenFilters}
          style={{
            display: 'flex', alignItems: 'center', gap: 5,
            padding: '5px 12px', borderRadius: 100,
            border: '1px solid var(--color-border)',
            background: hasActiveFilters ? 'var(--color-primary)' : 'transparent',
            color: hasActiveFilters ? 'var(--color-surface)' : 'var(--color-text-soft)',
            fontFamily: 'var(--font-heading)', fontSize: 13, fontWeight: 500,
            cursor: 'pointer', whiteSpace: 'nowrap', transition: 'all 0.15s ease',
          }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" strokeWidth="2" strokeLinecap="round"
          >
            <path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3" />
            <circle cx="4" cy="14" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="20" cy="16" r="2" />
          </svg>
          {t.plantsPage.filterButton}
          {hasActiveFilters && (
            <span style={{
              background: 'var(--color-surface)', color: 'var(--color-primary)',
              fontSize: 9, fontWeight: 600, borderRadius: 20,
              padding: '1px 6px', lineHeight: '16px',
            }}>
              {activeFilterCount}
            </span>
          )}
        </button>
      ) : (
        <span style={{
          fontFamily: 'var(--font-mono)', fontSize: 10, textTransform: 'uppercase',
          letterSpacing: '0.2em', color: 'var(--color-text-muted)',
        }}>
          {sectionLabel}
        </span>
      )}
    </div>
  )
}

const gridStyle = (isMobile: boolean) => ({
  display: 'grid',
  gridTemplateColumns: isMobile ? 'repeat(2, 1fr)' : 'repeat(auto-fill, minmax(180px, 1fr))',
  gap: isMobile ? 10 : 16,
})

export function PlantGridSkeleton({ isMobile }: { isMobile: boolean }) {
  return (
    <div style={gridStyle(isMobile)}>
      {[1, 2, 3, 4].map((i) => (
        <div key={i} className="card" style={{ borderRadius: 14 }}>
          <div className="skeleton" style={{ aspectRatio: '1', borderRadius: '12px 12px 0 0' }} />
          <div style={{ padding: '10px 12px 12px' }}>
            <div className="skeleton" style={{ height: 14, width: '70%', marginBottom: 4 }} />
            <div className="skeleton" style={{ height: 10, width: '50%' }} />
          </div>
        </div>
      ))}
    </div>
  )
}

export function PlantGridEmpty({ isMobile, filtering }: { isMobile: boolean; filtering: boolean }) {
  const t = useT()
  return (
    <div style={{
      position: 'relative', overflow: 'hidden', textAlign: 'center',
      padding: isMobile ? '40px 20px' : '80px 20px', minHeight: isMobile ? 260 : 340,
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
    }}>
      <PageDecor variant="sparse" />
      <p style={{
        position: 'relative',
        fontFamily: 'var(--font-heading)', fontStyle: 'italic',
        fontSize: isMobile ? 14 : 16, color: 'var(--color-text-soft)',
        margin: '0 0 6px',
      }}>
        {filtering ? t.plantsPage.emptySearch : t.plantsPage.emptyNoPlants}
      </p>
      <p style={{ position: 'relative', fontSize: 13, color: 'var(--color-text-muted)', margin: 0 }}>
        {filtering ? t.plantsPage.emptySearchHint : t.plantsPage.emptyNoPlantsHint}
      </p>
    </div>
  )
}

type PlantGridProps = {
  plants: Plant[]
  iconMap: Map<string, PlantIcon>
  isMobile: boolean
  isSelecting: boolean
  selectedIds: Set<number>
  onToggle: (id: number) => void
}

export const PlantGrid = memo(function PlantGrid({ plants, iconMap, isMobile, isSelecting, selectedIds, onToggle }: PlantGridProps) {
  return (
    <div className="plants-grid" style={gridStyle(isMobile)}>
      {plants.map((plant) => (
        <PlantCard
          key={plant.id}
          plant={plant}
          icon={(plant.icon_key && iconMap.get(plant.icon_key)) || null}
          isSelecting={isSelecting}
          selected={selectedIds.has(plant.id)}
          onToggle={onToggle}
        />
      ))}
    </div>
  )
})
