import { getBridge } from './bridge'

export function screenFiles(images: string[]) {
  return images.map((image, index) => {
    const bytes = Uint8Array.from(atob(image.split(',')[1]!), char => char.charCodeAt(0))

    return new File([bytes], `Screenshot ${index + 1}.png`, { type: 'image/png' })
  })
}

export async function pickScreen(): Promise<File[]> {
  const native = getBridge()?.pickScreen

  if (native) {
    return screenFiles((await native([]))?.images ?? [])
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
