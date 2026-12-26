import { useT } from '../../context/LanguageContext'

type Props = {
  count: number
  busy: boolean
  failed: boolean
  onCancel: () => void
  onArchive: () => void
}

/** The bar at the bottom of the Plants page while selecting. */
export default function BulkArchiveBar({ count, busy, failed, onCancel, onArchive }: Props) {
  const t = useT()
  const disabled = count === 0 || busy
  return (
    <div style={{
      position: 'fixed', bottom: 0, left: 0, right: 0, zIndex: 100,
      background: 'var(--color-surface)',
      borderTop: '1px solid var(--color-border)',
      padding: '12px 16px',
      paddingBottom: 'calc(12px + env(safe-area-inset-bottom, 0px))',
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
      boxShadow: '0 -2px 12px rgba(0,0,0,0.06)',
    }}>
      <span role={failed ? 'alert' : undefined} style={{ fontSize: 14, fontWeight: 500, color: failed ? 'var(--color-overdue)' : 'var(--color-text)' }}>
        {failed ? t.plantsPage.bulkArchiveFailed : t.plantsPage.selected(count)}
      </span>
      <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
        <button onClick={onCancel} style={{
          fontFamily: 'var(--font-body)', fontSize: 13, fontWeight: 500,
          padding: '8px 16px', borderRadius: 100, cursor: 'pointer',
          border: '1px solid var(--color-border)', background: 'transparent',
          color: 'var(--color-text)',
        }}>
          {t.common.cancel}
        </button>
        <button onClick={onArchive} disabled={disabled} style={{
          fontFamily: 'var(--font-body)', fontSize: 13, fontWeight: 600,
          padding: '8px 16px', borderRadius: 100, cursor: disabled ? 'not-allowed' : 'pointer',
          border: 'none', background: disabled ? 'var(--color-border)' : 'var(--color-primary)',
          color: 'var(--color-surface)',
          opacity: disabled ? 0.5 : 1,
        }}>
          {t.plantsPage.bulkArchiveBtn(count)}
        </button>
      </div>
    </div>
  )
}
