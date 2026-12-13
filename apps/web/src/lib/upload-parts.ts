// A ping waits behind the current upload. On iOS bufferedAmount can stay
// zero throughout, so the phone has no sign of progress until a part lands.
// Start with 32 KiB on the wire (about 8 s at 32 kbit/s), then aim for 3 s
// per part, growing to twice the previous 192 KiB limit on a fast link.
export const FIRST_PART_BYTES = 24 * 1024
export const MAX_PART_BYTES = 384 * 1024

/** Send one part per iteration. Whole triples of bytes also slice base64 cleanly. */
export function* uploadParts(bytes: number) {
  let offset = 0
  let size = FIRST_PART_BYTES

  do {
    const start = Date.now()

    yield { offset, size }
    offset += size

    const elapsed = Math.max(1, Date.now() - start)
    const triples = Math.floor((size / 3) * (3000 / elapsed))
    size = Math.min(MAX_PART_BYTES, Math.max(6 * 1024, triples * 3))
  } while (offset < bytes)
}
