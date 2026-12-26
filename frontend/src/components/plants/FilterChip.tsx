export default function FilterChip({
  active, onClick, label, count, disabled, variant, compact, children,
}: {
  active?: boolean
  onClick?: () => void
  label?: string
  count?: number
  disabled?: boolean
  variant?: 'green' | 'terra'
  compact?: boolean
  children?: React.ReactNode
}) {
  const display = children ?? (
    <>{label}{count !== undefined && <Count>{count}</Count>}</>
  )
  const activeBg = variant === 'terra' ? 'var(--color-secondary)' : 'var(--color-primary)'
  const activeBorder = variant === 'terra' ? 'var(--color-secondary)' : 'var(--color-primary)'

  return (
    <button onClick={onClick} disabled={disabled} style={{
      padding: compact ? '5px 10px' : variant === 'terra' ? '5px 12px' : '7px 15px',
      borderRadius: 100, fontSize: compact ? 10 : variant === 'terra' ? 11 : 13,
      fontWeight: 500, fontFamily: 'var(--font-body)',
      border: active ? `1px solid ${activeBorder}` : '1px solid var(--color-border)',
      background: active ? activeBg : 'transparent',
      color: active ? 'var(--color-surface)' : 'var(--color-text-soft)',
      cursor: disabled ? 'not-allowed' : 'pointer',
      transition: 'all 0.15s ease',
      opacity: disabled && !active ? 0.35 : 1,
      whiteSpace: 'nowrap', flexShrink: 0,
    }}>
      {display}
    </button>
  )
}

export function Count({ children }: { children: React.ReactNode }) {
  return (
    <span style={{ marginLeft: 4, opacity: 0.65, fontVariantNumeric: 'tabular-nums' }}>
      {children}
    </span>
  )
}
