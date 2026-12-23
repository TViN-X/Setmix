import { useEffect, useRef, useState } from 'react'
import { cn } from '../../../lib/cn'

interface HoverCellTextProps {
  text: string
  className?: string
}

export function HoverCellText({ text, className }: HoverCellTextProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLSpanElement>(null)
  const [isOverflow, setIsOverflow] = useState(false)

  useEffect(() => {
    const measure = () => {
      const container = containerRef.current
      const content = contentRef.current
      if (!container || !content) return
      setIsOverflow(content.scrollWidth > container.clientWidth)
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [text])

  return (
    <div ref={containerRef} className={cn('min-w-0 overflow-hidden', className)}>
      {isOverflow ? (
        <div className="table-marquee-track flex w-max items-center gap-8 whitespace-nowrap">
          <span ref={contentRef}>{text}</span>
          <span>{text}</span>
        </div>
      ) : (
        <span ref={contentRef} className="block truncate">
          {text}
        </span>
      )}
    </div>
  )
}
