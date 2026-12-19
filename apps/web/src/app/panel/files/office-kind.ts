export const WORD = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const EXCEL = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const POWERPOINT =
  'application/vnd.openxmlformats-officedocument.presentationml.presentation'

/** The kind of Office file a name and type are, if the panel opens it. */
export function officeKind(name: string, mime: string): 'docx' | 'pptx' | 'xlsx' | null {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()

  if (mime === WORD || ext === 'docx') {
    return 'docx'
  }

  if (mime === EXCEL || ext === 'xlsx') {
    return 'xlsx'
  }

  if (mime === POWERPOINT || ext === 'pptx') {
    return 'pptx'
  }

  return null
}
