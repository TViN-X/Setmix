import { type ButtonHTMLAttributes } from 'react'
import { cn } from '../../lib/cn'

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger'
  size?: 'sm' | 'md'
}

export function Button({
  className,
  variant = 'primary',
  size = 'md',
  disabled,
  ...props
}: ButtonProps) {
  return (
    <button
      className={cn(
        'inline-flex items-center justify-center gap-2 rounded-lg font-medium',
        'transition focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--accent))] focus-visible:ring-offset-2 focus-visible:ring-offset-[rgb(var(--bg))]',
        'disabled:opacity-50 disabled:pointer-events-none',
        size === 'sm' ? 'h-9 px-3 text-sm' : 'h-10 px-4 text-sm',
        variant === 'primary' &&
          'bg-[rgb(var(--fg))] text-[rgb(var(--bg))] hover:opacity-90',
        variant === 'secondary' &&
          'bg-[rgb(var(--card))] text-[rgb(var(--fg))] border border-[rgb(var(--border))] hover:bg-black/5 dark:hover:bg-white/5',
        variant === 'ghost' &&
          'bg-transparent text-[rgb(var(--fg))] hover:bg-black/5 dark:hover:bg-white/5',
        variant === 'danger' &&
          'bg-[rgb(var(--danger))] text-white hover:opacity-90',
        className,
      )}
      disabled={disabled}
      {...props}
    />
  )
}

