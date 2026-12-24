/** Текущий язык для не-React кода (ошибки lib/worker, фильтры системных диалогов). */
export type StaticLocale = 'ru' | 'en'

export const LOCALE_STORAGE_KEY = 'setmix:locale:v1'

export function currentLocale(): StaticLocale {
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    if (saved === 'en' || saved === 'ru') return saved
  } catch {
    /* ignore */
  }
  return 'ru'
}

export function trStatic(ru: string, en: string) {
  return currentLocale() === 'en' ? en : ru
}
