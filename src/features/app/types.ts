export interface Job {
  jobId: string
  inputPath: string
  inputName: string
  inputBytes: number
  inputDurationSeconds?: number | null
  artist?: string | null
  title?: string | null
  analysisBpm?: string | null
  analysisCamelotKey?: string | null
  // TODO(Setmix): energy/loudness analysis disabled for now.
  // /** Энергия 0–100 (приближенная по RMS) */
  // analysisEnergy?: string | null
  // /** Громкость в dBFS (20*log10(RMS), отрицательное число) */
  // analysisLoudnessDb?: string | null
  /** Оценка 1–5 из тегов (и редактирование в таблице) */
  rating?: string | null
  /** Жанр из тегов */
  genre?: string | null
  status: 'queued' | 'running' | 'done' | 'error'
  progressPercent: number
  outputPath?: string
  errorMessage?: string
  /** true, если файл удалён или перемещён с исходного пути */
  missing?: boolean
}

export interface TaskContextMenuState {
  x: number
  y: number
  jobId: string
}

export type WorkspaceMode = 'set' | 'convert'

export type TagEditorFormState = {
  title: string
  artist: string
  album: string
  genre: string
  rating: string
  bpm: string
  initialKey: string
  /** Исходная обложка из файла (null — отсутствует). */
  coverPath: string | null
  /** Новое выбранное изображение, ещё не записанное в аудиофайл. */
  coverDraft: string | null
  /** Пользователь выбрал удалить или заменить обложку. */
  coverChanged: boolean
  /** WAV: обложка не поддерживается контейнером. */
  coverUnsupported: boolean
}
