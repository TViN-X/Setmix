import { clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...values: unknown[]) {
  return twMerge(clsx(values))
}

