import { memo, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { PLANT_ICONS } from '../../constants/plantIcons'
import { useCategoryLabels, useFormLabels } from '../../constants/plantLabels'
import { useT } from '../../context/LanguageContext'
import { useFloreren } from '../../store/useFloreren'
import type { Plant, PlantIcon } from '../../types'
import { resolveIconUrl } from '../../utils/icons'
import { plantDisplayName } from '../../utils/plantDisplayName'
import { stripLabelEmoji } from './stripLabelEmoji'

const TYPE_BG: Record<string, string> = {
  tree:       '#160572',
  shrub:      '#2544a0',
  grass:      '#24e34c',
  herb:       '#24e3dc',
  flower:     '#d98199',
  bulb:       '#d64e2e',
  succulent:  '#e29675',
  fern:       '#4b0f4d',
  edible:     '#ff7701',
  houseplant: '#160572',
  cactus:     '#f9e44d',
  climber:    '#2544a0',
  unknown:    '#909090',
}

function PlantIconWell({ plant, altName }: { plant: Plant; altName: string }) {
  if (plant.icon_key) {
    return (
      <div style={{
        aspectRatio: '1',
        background: 'linear-gradient(145deg, #FDFAF1 0%, #F4EEDB 100%)',
        borderBottom: '1px solid var(--color-border-soft)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: '16%', position: 'relative',
      }}>
        <img src={resolveIconUrl(plant.icon_key)!} alt={altName} loading="lazy" decoding="async"
          style={{ width: '100%', height: '100%', objectFit: 'contain', transition: 'transform 0.3s cubic-bezier(0.2,0.8,0.2,1)' }}
          className="card-icon"
        />
      </div>
    )
  }

  const type = plant.plant_type || 'unknown'
  const accentColor = TYPE_BG[type] || TYPE_BG.unknown
  const iconBody = PLANT_ICONS[type] || PLANT_ICONS['unknown']

  return (
    <div style={{
      aspectRatio: '1',
      background: 'linear-gradient(145deg, #FDFAF1 0%, #F4EEDB 100%)',
      borderBottom: '1px solid var(--color-border-soft)',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: '18%', position: 'relative',
    }}>
      <div style={{
        position: 'absolute', bottom: 0, left: 0, right: 0, height: 3,
        background: accentColor, opacity: 0.4, borderRadius: '0 0 0 3px',
      }} />
      <svg viewBox="0 0 100 100"
        style={{ width: '100%', height: '100%', transition: 'transform 0.3s cubic-bezier(0.2,0.8,0.2,1)' }}
        className="card-icon"
        dangerouslySetInnerHTML={{ __html: iconBody }}
      />
    </div>
  )
}

type PlantCardProps = {
  plant: Plant
  icon: PlantIcon | null
  isSelecting: boolean
  selected: boolean
  /** Must keep its identity between renders, or every card draws again. */
  onToggle: (id: number) => void
}

function PlantCard({ plant, icon, isSelecting, selected, onToggle }: PlantCardProps) {
  const CATEGORY_LABELS = useCategoryLabels()
  const FORM_LABELS = useFormLabels()
  const updatePlant = useFloreren((s) => s.updatePlant)
  const t = useT()
  const [isEditing, setIsEditing] = useState(false)
  const [editName, setEditName] = useState(plant.name)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  // Enter disables the field, which blurs it, which would save a second time.
  const savingRef = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const displayName = plantDisplayName(plant, t.locale)
  const typeLabel = icon?.cat || plant.plant_type || null
  const typeDisplay = typeLabel ? stripLabelEmoji(CATEGORY_LABELS[typeLabel] || typeLabel) : null
  const formLabel = icon?.form || null
  const formDisplay = formLabel ? stripLabelEmoji(FORM_LABELS[formLabel] || formLabel) : null
  const familyName = icon?.family || null

  useEffect(() => {
    if (isEditing) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [isEditing])

  useEffect(() => {
    if (!isEditing) setEditName(plant.name)
  }, [plant.name, isEditing])

  async function commitEdit() {
    if (savingRef.current) return
    const trimmed = editName.trim()
    if (!trimmed || trimmed === plant.name) {
      setIsEditing(false)
      setEditName(plant.name)
      return
    }
    savingRef.current = true
    setSaving(true)
    setFailed(false)
    try {
      await updatePlant(plant.id, { name: trimmed })
      setIsEditing(false)
    } catch (e) {
      console.warn(e)
      setFailed(true) // the typed name stays in the field
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  function startEdit(e: React.MouseEvent) {
    e.preventDefault()
    e.stopPropagation()
    setEditName(plant.name)
    setFailed(false)
    setIsEditing(true)
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') { e.preventDefault(); commitEdit() }
    if (e.key === 'Escape') { setIsEditing(false); setEditName(plant.name) }
  }

  const nameRow = (
    <>
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, overflow: 'hidden' }}>
      {isEditing ? (
        <input
          ref={inputRef}
          value={editName}
          onChange={e => setEditName(e.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={commitEdit}
          disabled={saving}
          style={{
            flex: 1, minWidth: 0,
            fontFamily: 'var(--font-heading)', fontWeight: 500,
            fontSize: 14, lineHeight: 1.2, color: 'var(--color-text)',
            letterSpacing: '-0.01em', border: 'none', outline: 'none',
            background: 'transparent', padding: 0, margin: 0,
          }}
        />
      ) : (
        <>
          <h3 style={{
            margin: 0, flex: 1, fontFamily: 'var(--font-heading)', fontWeight: 500,
            fontSize: 14, lineHeight: 1.2, color: 'var(--color-text)',
            letterSpacing: '-0.01em', whiteSpace: 'nowrap',
            overflow: 'hidden', textOverflow: 'ellipsis',
          }}>
            {displayName}
          </h3>
          {!isSelecting && (
            <button
              onClick={startEdit}
              aria-label={t.plantsPage.renameHint}
              style={{
                flexShrink: 0, background: 'none', border: 'none', cursor: 'pointer',
                padding: 2, color: 'var(--color-text-muted)', opacity: 0.5,
                display: 'flex', alignItems: 'center',
              }}
            >
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
              </svg>
            </button>
          )}
        </>
      )}
    </div>
    {isEditing && failed && (
      <p role="alert" style={{ margin: '2px 0 0', fontSize: 11, color: 'var(--color-overdue)' }}>
        {t.plantsPage.renameFailed}
      </p>
    )}
    </>
  )

  if (isSelecting) {
    return (
      <div onClick={() => onToggle(plant.id)}
        className="card card-glow block"
        style={{ borderRadius: 14, overflow: 'hidden', color: 'inherit', cursor: 'pointer',
          outline: selected ? '2px solid var(--color-primary)' : undefined,
          outlineOffset: selected ? -2 : undefined,
          transition: 'outline 0.15s, opacity 0.15s', opacity: selected ? 1 : 0.75,
        }}
      >
        <div style={{ position: 'relative' }}>
          <PlantIconWell plant={plant} altName={displayName} />
          <div style={{
            position: 'absolute', top: 6, right: 6,
            width: 22, height: 22, borderRadius: 22,
            border: selected ? 'none' : '2px solid var(--color-border)',
            background: selected ? 'var(--color-primary)' : 'rgba(251,247,238,0.92)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            {selected && (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--color-surface)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            )}
          </div>
        </div>
        <div style={{ padding: '10px 12px 12px' }}>
          {nameRow}
          {plant.species && (
            <p style={{
              margin: '1px 0 0', fontFamily: 'var(--font-heading)', fontStyle: 'italic',
              fontSize: 11, color: 'var(--color-text-soft)',
              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
            }}>
              {plant.species}
            </p>
          )}
        </div>
      </div>
    )
  }

  return (
    <Link to={`/plants/${plant.id}`}
      className="card card-glow no-underline block"
      style={{ borderRadius: 14, overflow: 'hidden', color: 'inherit', textDecoration: 'none' }}
      onClick={isEditing ? e => e.preventDefault() : undefined}
    >
      <div style={{ position: 'relative' }}>
        <PlantIconWell plant={plant} altName={displayName} />
        {typeDisplay && (
          <span style={{
            position: 'absolute', top: 6, left: 6,
            fontFamily: 'var(--font-mono)', fontSize: 7, textTransform: 'uppercase',
            letterSpacing: '0.1em', color: 'var(--color-text-muted)',
            background: 'rgba(251,247,238,0.92)', padding: '2px 6px',
            borderRadius: 4, border: '1px solid var(--color-border-soft)',
          }}>
            {typeDisplay}
          </span>
        )}
        {formLabel && (
          <span style={{
            position: 'absolute', bottom: 6, right: 6,
            fontFamily: 'var(--font-mono)', fontSize: 7, textTransform: 'uppercase',
            letterSpacing: '0.1em',
            color: formLabel === 'potted' ? 'var(--color-primary)' : 'var(--color-secondary)',
            background: 'rgba(251,247,238,0.92)', padding: '2px 6px',
            borderRadius: 4, border: '1px solid var(--color-border-soft)',
          }}>
            {formDisplay}
          </span>
        )}
      </div>
      <div style={{ padding: '10px 12px 12px' }}>
        {nameRow}
        {plant.species && (
          <p style={{
            margin: '1px 0 0', fontFamily: 'var(--font-heading)', fontStyle: 'italic',
            fontSize: 11, color: 'var(--color-text-soft)',
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          }}>
            {plant.species}
          </p>
        )}
        {familyName && (
          <p style={{
            margin: '6px 0 0', paddingTop: 6,
            borderTop: '1px dashed var(--color-border)',
            fontFamily: 'var(--font-mono)', fontSize: 8,
            textTransform: 'uppercase', letterSpacing: '0.1em',
            color: 'var(--color-text-muted)',
          }}>
            {familyName}
          </p>
        )}
      </div>
    </Link>
  )
}

// Searching and filtering only add and remove cards; the rest stay as they are.
export default memo(PlantCard)
