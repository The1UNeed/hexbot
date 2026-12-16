import { type CapturedWindow, getBridge } from './bridge'

function pngBytes(image: string) {
  const binary = atob(image.slice(image.indexOf(',') + 1))
  const bytes = new Uint8Array(binary.length)

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }

  return bytes
}

/** Keep the window title and icon local. Only the PNG goes with the message. */
export class Screenshot extends File {
  readonly source?: Omit<CapturedWindow, 'image'>

  constructor(capture: CapturedWindow | string, name = 'Screenshot.png') {
    super([pngBytes(typeof capture === 'string' ? capture : capture.image)], name, {
      type: 'image/png'
    })

    if (typeof capture !== 'string') {
      const { app, title, icon } = capture
      this.source = { app, title, icon }
    }
  }
}

export function screenFiles(images: string[]) {
  return images.map((image, index) => new Screenshot(image, `Screenshot ${index + 1}.png`))
}

export async function pickScreen(target: 'pick' | 'recent' = 'pick'): Promise<File[]> {
  if (target === 'recent') {
    const shot = await getBridge()?.screen?.captureWindow('recent')

    return shot ? [new Screenshot(shot)] : []
  }

  const native = getBridge()?.pickScreen

  if (native) {
    return screenFiles((await native())?.images ?? [])
  }

  // The browser's own picker supplies a tab, window or screen. Stop every
  // track immediately after the first frame, including on cancellation.
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })

  try {
    const video = document.createElement('video')
    video.muted = true
    video.srcObject = stream
    await video.play()
    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const context = canvas.getContext('2d')

    if (!context) {
      throw new Error('Could not capture the screen.')
    }

    context.drawImage(video, 0, 0)
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))

    if (!blob) {
      throw new Error('Could not capture the screen.')
    }

    return [new File([blob], 'Screenshot.png', { type: 'image/png' })]
  } finally {
    stream.getTracks().forEach(track => track.stop())
  }
}
