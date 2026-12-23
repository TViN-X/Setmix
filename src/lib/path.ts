export function basename(filePath: string) {
  const normalized = filePath.replaceAll('\\', '/')
  const last = normalized.split('/').pop()
  return last && last.length > 0 ? last : filePath
}

export function withoutExtension(name: string) {
  const idx = name.lastIndexOf('.')
  if (idx <= 0) return name
  return name.slice(0, idx)
}

