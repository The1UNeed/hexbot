/**
 * Object URLs for files only this page holds, such as a PDF or video just
 * sent. A message plays or opens its file from one; once no message or side
 * tab shows it any more, it is released, so sending large files does not keep
 * every one of them for as long as the page is open.
 */

import { mimeOf } from '../lib/media'

import { useTranscripts } from './transcripts'
import { isFileTab, useVisuals } from './visuals'

const held = new Map<string, Blob>()
let timer: ReturnType<typeof setTimeout> | undefined

/** How long a copy outlives its last message or tab, so a row that is replaced in place keeps it. */
export const RELEASE_AFTER_MS = 5000

/**
 * Give an untyped PDF file its MIME type from its name, so a PDF dropped
 * without a MIME type still opens in the browser's viewer.
 */
function typedCopy(file: Blob): Blob {
  if (file.type && file.type !== 'application/octet-stream') {
    return file
  }

  const name = 'name' in file && typeof file.name === 'string' ? file.name : ''

  return mimeOf(name) === 'application/pdf' ? file.slice(0, file.size, 'application/pdf') : file
}

/** A URL for `file` that is released when nothing shows it. */
export function holdCopy(file: Blob): string {
  const copy = typedCopy(file)
  const url = URL.createObjectURL(copy)
  held.set(url, copy)
  schedule()

  return url
}

/**
 * The file behind a held URL. The app's CSP lets the page fetch only http(s),
 * so a viewer that needs the bytes (an Office file) reads them from here.
 */
export function heldFile(url: string): Blob | undefined {
  return held.get(url)
}

/** True while `url` from `holdCopy` has not been released. */
export function stillHeld(url: string): boolean {
  return held.has(url)
}

function inUse(): Set<string> {
  const used = new Set<string>()

  for (const transcript of Object.values(useTranscripts.getState().bySession)) {
    for (const message of transcript?.messages ?? []) {
      for (const attachment of message.attachments) {
        if (attachment.url) {
          used.add(attachment.url)
        }
      }
    }
  }

  for (const tab of useVisuals.getState().tabs) {
    if (isFileTab(tab) && tab.file.url) {
      used.add(tab.file.url)
    }
  }

  return used
}

function release() {
  timer = undefined
  const used = inUse()

  for (const url of held.keys()) {
    if (!used.has(url)) {
      held.delete(url)
      URL.revokeObjectURL(url)
    }
  }
}

function schedule() {
  if (held.size && timer === undefined) {
    timer = setTimeout(release, RELEASE_AFTER_MS)
  }
}

useTranscripts.subscribe(schedule)
useVisuals.subscribe(schedule)
