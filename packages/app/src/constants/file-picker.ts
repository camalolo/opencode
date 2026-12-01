export const ACCEPTED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"]

// Any file can be attached; the picker must not filter by type.
export const ACCEPTED_FILE_TYPES: string[] = []
export const ACCEPTED_FILE_EXTENSIONS: string[] = []

export function filePickerFilters(name: string, ext?: string[]) {
  if (!ext || ext.length === 0) return undefined
  return [{ name, extensions: ext }]
}
