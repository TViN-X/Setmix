import * as Progress from '@radix-ui/react-progress'
import { cn } from '../../lib/cn'

interface AppProgressProps {
  value: number
  className?: string
}

export function AppProgress({ value, className }: AppProgressProps) {
  const clamped = Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0
  return (
    <Progress.Root
      value={clamped}
      className={cn(
        'relative h-2 w-full overflow-hidden rounded-full bg-black/10 dark:bg-white/10',
        className,
      )}
    >
      <Progress.Indicator
        className="h-full w-full bg-[rgb(var(--accent))] transition-transform duration-300"
        style={{ transform: `translateX(-${100 - clamped}%)` }}
      />
    </Progress.Root>
  )
}

