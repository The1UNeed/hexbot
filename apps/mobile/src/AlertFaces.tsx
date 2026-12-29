import { useEffect, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import type Svg from 'react-native-svg'

import { alerts } from './core/alerts'
import { botPhoto } from './core/avatar'
import type { Bot } from './core/types'
import { FaceDrawing } from './ui/BotFace'
import { type FaceStyle, faceForName, faceWash } from './ui/faces'

const SIZE = 96

/**
 * Keeps every bot's face where this iPhone's alerts find it, also while the
 * app is closed. A drawn face is drawn once, unseen, to save it as a picture.
 */
export function AlertFaces({ bots, device }: { bots: Bot[]; device?: string }) {
  const [saved, setSaved] = useState<Record<string, string>>({})

  const faces = bots.map(bot => {
    const photo = botPhoto(bot)
    const style = bot.face ?? faceForName(bot.name)

    return { bot: bot.name, key: `${device}/${bot.name}`, look: photo ?? JSON.stringify(style), photo, style }
  })
  const names = faces.map(face => face.bot).join()

  const save = (face: (typeof faces)[number], image: string) => {
    if (!alerts || !device) return
    // Marked even if it fails: an alert without a face still shows.
    setSaved(now => ({ ...now, [face.key]: face.look }))
    void alerts.saveFace(device, face.bot, image).catch(() => undefined)
  }

  useEffect(() => {
    for (const face of faces)
      if (face.photo && saved[face.key] !== face.look) save(face, face.photo.slice(face.photo.indexOf(',') + 1))
  })

  useEffect(() => {
    // No bots means the list has not loaded: there is always a primary bot.
    if (!device || !names) return
    const kept = names.split(',')

    // A bot made again under a deleted one's name needs its face saved again.
    setSaved(now => Object.fromEntries(Object.entries(now).filter(([key]) => kept.some(bot => key === `${device}/${bot}`))))
    void alerts?.keepFaces(device, kept).catch(() => undefined)
  }, [device, names])

  if (!alerts || !device) return null

  return faces
    .filter(face => !face.photo && saved[face.key] !== face.look)
    .map(face => <Drawing key={face.key + face.look} onImage={image => save(face, image)} style={face.style} />)
}

function Drawing({ onImage, style }: { onImage: (image: string) => void; style: FaceStyle }) {
  const drawing = useRef<Svg>(null)
  const done = useRef(onImage)

  useEffect(() => {
    // By the next frame it is drawn.
    const frame = requestAnimationFrame(() => drawing.current?.toDataURL(image => done.current(image)))

    return () => cancelAnimationFrame(frame)
  }, [])

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={styles.unseen}
    >
      <FaceDrawing
        background={faceWash({ face: style, name: '' }, '#ffffff', 'light')}
        drawing={drawing}
        size={SIZE}
        style={style}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  unseen: { height: SIZE, left: 0, opacity: 0, position: 'absolute', top: 0, width: SIZE }
})
