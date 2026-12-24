import { memo, useState } from 'react'
import { convertFileSrc } from '@tauri-apps/api/core'
import { Disc3 } from 'lucide-react'
import { cn } from '../../../lib/cn'
import { useI18n } from '../../../lib/i18n'

type TrackCoverProps = {
  /** Путь к файлу обложки от backend; null/undefined — обложки ещё нет или она отсутствует. */
  coverPath?: string | null
  /** Подпись для доступности (имя трека). */
  label: string
  size: 'sm' | 'lg'
}

const SIZE_CLASS: Record<TrackCoverProps['size'], string> = {
  sm: 'h-10 w-10 rounded-md',
  lg: 'h-14 w-14 rounded-lg',
}

/**
 * Квадратная миниатюра обложки альбома с аккуратной заглушкой,
 * если у трека нет встроенной/рядом лежащей обложки.
 */
export const TrackCover = memo(function TrackCover({ coverPath, label, size }: TrackCoverProps) {
  const { tr } = useI18n()
  // Если файл обложки исчез/не читается WebView — показываем заглушку.
  const [failedPath, setFailedPath] = useState<string | null>(null)
  const showImage = Boolean(coverPath) && failedPath !== coverPath

  return (
    <span
      className={cn(
        'relative inline-grid shrink-0 place-items-center overflow-hidden border border-white/10 bg-[linear-gradient(145deg,rgba(129,140,248,0.22),rgba(15,20,34,0.9))] text-[rgb(var(--muted))] shadow-[0_4px_12px_rgba(2,6,23,0.45)]',
        SIZE_CLASS[size],
      )}
    >
      {showImage && coverPath ? (
        <img
          src={convertFileSrc(coverPath)}
          alt={tr(`Обложка: ${label}`, `Cover: ${label}`)}
          loading="lazy"
          draggable={false}
          className="h-full w-full object-cover"
          onError={() => setFailedPath(coverPath)}
        />
      ) : (
        <Disc3 className={size === 'sm' ? 'h-5 w-5 opacity-70' : 'h-7 w-7 opacity-70'} aria-hidden />
      )}
    </span>
  )
})
