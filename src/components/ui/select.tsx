import * as Select from '@radix-ui/react-select'
import { Check, ChevronDown } from 'lucide-react'
import { cn } from '../../lib/cn'

interface SelectOption {
  value: string
  label: string
}

interface AppSelectProps {
  value: string
  onValueChange: (value: string) => void
  options: SelectOption[]
  placeholder?: string
  className?: string
}

export function AppSelect({
  value,
  onValueChange,
  options,
  placeholder,
  className,
}: AppSelectProps) {
  return (
    <Select.Root value={value} onValueChange={onValueChange}>
      <Select.Trigger
        className={cn(
          'h-10 w-full rounded-lg border border-[rgb(var(--accent))]/30 bg-[linear-gradient(160deg,rgba(11,16,27,0.86),rgba(15,22,35,0.74))] px-3 text-sm shadow-[0_0_0_1px_rgba(var(--accent),0.08)]',
          'flex items-center justify-between gap-2',
          'focus:outline-none focus-visible:ring-2 focus-visible:ring-[rgb(var(--accent))] focus-visible:ring-offset-2 focus-visible:ring-offset-[rgb(var(--bg))]',
          className,
        )}
        aria-label={placeholder}
      >
        <Select.Value placeholder={placeholder} />
        <Select.Icon className="text-[rgb(var(--muted))]">
          <ChevronDown className="h-4 w-4" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          position="popper"
          className={cn(
            // Must be above our modal overlays (z~240+)
            'z-[260] w-[var(--radix-select-trigger-width)] overflow-hidden rounded-lg border border-[rgb(var(--accent))]/30 bg-[linear-gradient(165deg,rgba(10,14,24,0.96),rgba(15,20,32,0.9))] shadow-[0_20px_50px_rgba(2,6,23,0.45),0_0_0_1px_rgba(var(--accent),0.1)]',
          )}
        >
          <Select.Viewport className="p-1">
            {options.map((option) => (
              <Select.Item
                key={option.value}
                value={option.value}
                className={cn(
                  'relative flex select-none items-center rounded-md py-2 pl-8 pr-3 text-sm outline-none transition-all duration-150',
                  'hover:bg-[rgb(var(--accent))]/20 hover:text-[rgb(var(--fg))]',
                  'data-[highlighted]:bg-[rgb(var(--accent))]/20 data-[highlighted]:text-[rgb(var(--fg))]',
                )}
              >
                <Select.ItemIndicator className="absolute left-2 inline-flex items-center">
                  <Check className="h-4 w-4" />
                </Select.ItemIndicator>
                <Select.ItemText>{option.label}</Select.ItemText>
              </Select.Item>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  )
}

