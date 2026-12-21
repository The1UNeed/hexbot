// What a message plays or shows: files you attached, kept by the daemon, and
// the files a bot's media tools made. Shared by the web and mobile apps.

/** The tools whose results name a file the chat shows, each as `MEDIA:<path>`. */
export const MEDIA_TOOLS = new Set(['image_generate', 'text_to_speech', 'video_generate'])

export type MediaKind = 'audio' | 'file' | 'image' | 'pdf' | 'video'

export interface ImageSize {
  width: number
  height: number
}

export type ImageDimensions = Record<string, ImageSize>

/** A picture fills its frame without cropping, including before the first byte arrives. */
export function imageFrame(size: ImageSize | undefined, maxWidth: number, maxHeight: number) {
  const image = size && size.width > 0 && size.height > 0 ? size : undefined
  const ratio = image ? image.width / image.height : 4 / 3
  const width = Math.min(maxWidth, maxHeight * ratio, image?.width ?? maxWidth)

  // Extreme banners and tiny icons still need a tappable frame.
  return { width: Math.max(44, width), height: Math.max(44, width / ratio) }
}

export function toolImageSize(calls: { imageDimensions?: ImageDimensions }[] | undefined, path: string) {
  return calls?.find(call => call.imageDimensions?.[path])?.imageDimensions?.[path]
}

export interface MediaFile {
  dimensions?: ImageSize
  kind: MediaKind
  mime: string
  name: string
  path: string
}

/** Resolve only the daemon's opaque media link, on the connection that issued it. */
export function mediaSource(origin: string | undefined, path?: string): string | undefined {
  if (!path) {
    return undefined
  }

  if (!origin || !/^\/api\/media\/[0-9a-f]{32}$/.test(path)) {
    throw new Error('Invalid media link.')
  }

  const url = new URL(path, origin)

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Invalid media origin.')
  }

  return url.href
}

const MIMES: Record<string, string> = {
  aac: 'audio/aac',
  csv: 'text/csv',
  flac: 'audio/flac',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  json: 'application/json',
  m4a: 'audio/mp4',
  m4v: 'video/mp4',
  md: 'text/markdown',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  pdf: 'application/pdf',
  png: 'image/png',
  txt: 'text/plain',
  wav: 'audio/wav',
  webm: 'video/webm',
  webp: 'image/webp'
}

export function mimeOf(name: string): string {
  return MIMES[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'
}

export function mediaKind(mime: string, name = ''): MediaKind {
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') {
    return 'image'
  }

  if (mime.startsWith('video/')) {
    return 'video'
  }

  if (mime.startsWith('audio/')) {
    return 'audio'
  }

  return mime === 'application/pdf' || name.toLowerCase().endsWith('.pdf') ? 'pdf' : 'file'
}

/** The file's own name: an attachment is kept as `<32-hex id>-<name>`. */
export function baseName(path: string): string {
  return (path.split(/[\\/]/).pop() || path).replace(/^[0-9a-f]{32}-(?=.)/, '')
}

function mediaFile(path: string): MediaFile {
  const name = baseName(path)
  const mime = mimeOf(name)

  return { kind: mediaKind(mime, name), mime, name, path }
}

const ATTACHED = '\n\nAttached files:\n'

/**
 * What a message says when it has files and no words, in the web and mobile
 * apps. The daemon's `FILES_PROMPT` (backend/hexbot-core/src/runtime.rs),
 * which it uses for an app that sends no words, must match it.
 */
export function attachmentPrompt(text: string, hasAttachments: boolean): string {
  return text.trim() || (hasAttachments ? 'Please review the attached files.' : '')
}

/** A file the daemon kept for a message: `<chat>/attachments/<32-hex id>-<name>`. */
const KEPT = /[\\/]attachments[\\/][0-9a-f]{32}-[^\\/]+$/

/**
 * Your words and the files listed under "Attached files:". Photos go to
 * the bot as image blocks, so history names those files separately.
 */
export function splitAttached(
  text: string,
  imagePaths?: unknown,
  dimensions?: ImageDimensions
): { files: MediaFile[]; text: string } {
  // The daemon adds its list last; words you wrote under that heading stay words.
  const start = `\n\n${text}`.lastIndexOf(ATTACHED)
  const paths = start < 0 ? [] : `\n\n${text}`.slice(start + ATTACHED.length).split('\n')

  const attached = paths.length > 0 && paths.every(path => KEPT.test(path))
  const files = attached ? paths.map(mediaFile) : []

  if (Array.isArray(imagePaths)) {
    for (const path of new Set(imagePaths)) {
      if (typeof path === 'string' && KEPT.test(path) && !(attached && paths.includes(path))) {
        const photo = mediaFile(path)

        if (photo.kind === 'image') {
          files.push(photo)
        }
      }
    }
  }

  for (const file of files) {
    if (file.kind === 'image' && dimensions?.[file.path]) {
      file.dimensions = dimensions[file.path]
    }
  }

  return {
    files,
    text: attached ? text.slice(0, Math.max(0, start - 2)) : text
  }
}

/** Every `MEDIA:<path>` in a tool's result, as a Pi result object or its text. */
function mediaPaths(value: unknown, found: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value.startsWith('MEDIA:')) {
      found.push(value.slice('MEDIA:'.length).trim())
    } else if (/^\s*[[{]/.test(value)) {
      try {
        mediaPaths(JSON.parse(value), found)
      } catch {
        // Text that only looks like JSON names no file.
      }
    }
  } else if (Array.isArray(value)) {
    value.forEach(item => mediaPaths(item, found))
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach(item => mediaPaths(item, found))
  }

  return found
}

/** The files a bot's finished media tools made in one message, once each, in order. */
export function mediaOf(calls: { name: string; result: unknown; status: string }[]): MediaFile[] {
  const seen = new Set<string>()

  return calls.flatMap(call =>
    call.status === 'ok' && MEDIA_TOOLS.has(call.name)
      ? mediaPaths(call.result)
          .filter(path => path && !seen.has(path) && seen.add(path))
          .map(mediaFile)
      : []
  )
}
