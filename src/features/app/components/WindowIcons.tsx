export function WindowMinimizeIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <path d="M3 8H13" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

export function WindowMaximizeIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <rect x="4" y="4" width="8" height="8" rx="1.2" stroke="currentColor" strokeWidth="2" />
    </svg>
  )
}

export function WindowRestoreIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" className={className}>
      <rect x="3.5" y="7.5" width="7" height="7" rx="1.2" stroke="currentColor" strokeWidth="2" />
      <rect x="5.5" y="3.5" width="7" height="7" rx="1.2" stroke="currentColor" strokeWidth="2" opacity="0.9" />
    </svg>
  )
}
