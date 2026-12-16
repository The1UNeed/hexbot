import { setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus } from 'expo-audio'
import { useVideoPlayer, VideoView } from 'expo-video'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { Image, Pressable, StyleSheet, View } from 'react-native'

import { Button, IconButton, Text, useTheme } from '../ui'
import type { AttachmentView } from './types'

/** "0:07", "12:30": a player's time. */
const clock = (seconds: number) => {
  const whole = Math.max(0, Math.floor(seconds || 0))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

/**
 * A picture, video or audio file in a message. It plays from the phone's own
 * copy, or from the daemon's, read once through `load`. While that loads its
 * space is held; a file that cannot be read is its card.
 */
export function MediaAttachment({
  card,
  file,
  load,
  onOpen,
  onReload
}: {
  card: ReactNode
  /** Opens a picture on its card, to mark it up. */
  onOpen?: () => void
  onReload?: () => void
  file: AttachmentView
  load?: (path: string, id: string) => Promise<string>
}) {
  const theme = useTheme()
  const [read, setRead] = useState<{ uri?: string; failed?: boolean }>({})
  const [attempt, setAttempt] = useState(0)
  // An upload's temporary local copy may disappear. If it does, read the
  // daemon's copy instead of trying the same missing URI over and over.
  const local = !attempt && file.uri
  const uri = local || read.uri
  const loaded = useRef(false)
  const failed = useCallback(() => {
    loaded.current = false
    setRead({ failed: true })
  }, [])
  const deferred = !file.uri && file.kind !== 'image'

  useEffect(() => {
    // Only the loader changes on reconnect. Keep a decoded picture, but
    // get a fresh link for an interrupted read or a streaming player.
    if (loaded.current || local || !file.path || !load || (deferred && !attempt)) return
    let live = true
    load(file.path, file.id).then(
      uri => live && setRead({ uri }),
      () => live && setRead({ failed: true })
    )
    return () => {
      live = false
    }
  }, [file.id, file.path, local, load, deferred, attempt])

  const canLoad = Boolean(file.path && load)
  const reload = () => {
    setRead({})
    setAttempt(value => value + 1)
  }
  useEffect(() => {
    if (!read.failed || !canLoad || file.kind !== 'image' || attempt || onReload) return
    const timer = setTimeout(reload, 1000)
    return () => clearTimeout(timer)
  }, [read.failed, canLoad, file.kind, attempt, onReload])

  if ((!uri && !canLoad) || (read.failed && !canLoad && !onReload)) return card
  if (read.failed || (deferred && !uri)) {
    const label = read.failed ? `Reload ${file.name}` : file.name
    const busy = attempt > 0 && !read.failed
    return (
      <Button
        accessibilityLabel={read.failed ? label : `Load ${file.name}`}
        busy={busy}
        busyLabel={`Loading ${file.name}`}
        icon="download-outline"
        label={label}
        onPress={onReload ?? reload}
        testID="chat-media-load"
        variant="secondary"
      />
    )
  }
  if (!uri)
    return (
      <View
        accessibilityLabel={`Loading ${file.name}`}
        style={[
          file.kind === 'audio' ? styles.audio : styles.video,
          { backgroundColor: theme.fill }
        ]}
        testID="chat-media-loading"
      />
    )
  if (file.kind === 'image') {
    const picture = (
      <Image
        accessibilityLabel={file.name}
        onError={failed}
        onLoad={() => {
          loaded.current = true
        }}
        source={{ uri }}
        style={[styles.image, { backgroundColor: theme.fill }]}
      />
    )
    return onOpen ? (
      <Pressable
        accessibilityHint="Opens it to mark up"
        accessibilityLabel={file.name}
        accessibilityRole="button"
        onPress={onOpen}
        style={({ pressed }) => ({ opacity: pressed ? 0.8 : 1 })}
        testID={`chat-picture-${file.id}`}
      >
        {picture}
      </Pressable>
    ) : (
      picture
    )
  }
  return file.kind === 'audio' ? (
    <AudioPlayer name={file.name} uri={uri} onError={failed} />
  ) : (
    <VideoPlayer name={file.name} uri={uri} onError={failed} />
  )
}

type PlayerProps = { name: string; uri: string; onError: () => void }

function VideoPlayer({ name, uri, onError }: PlayerProps) {
  const player = useVideoPlayer(uri)
  useEffect(() => {
    const subscription = player.addListener('statusChange', ({ status }) => {
      if (status === 'error') onError()
    })
    if (player.status === 'error') onError()
    return () => subscription.remove()
  }, [player, onError])
  return (
    <View accessibilityLabel={name} style={styles.video} testID="chat-video">
      <VideoView contentFit="contain" nativeControls player={player} style={styles.fill} />
    </View>
  )
}

// iOS keeps an app quiet under the silent switch unless it says it plays anyway.
let audioMode: Promise<void> | undefined

/** Hexbot's own small player: play or pause, how far it is, and how long. */
function AudioPlayer({ name, uri, onError }: PlayerProps) {
  const theme = useTheme()
  const player = useAudioPlayer(uri)
  const status = useAudioPlayerStatus(player)
  useEffect(() => {
    // Android can emit an idle update immediately after its playback error.
    const check = ({ error, playbackState }: typeof status) => {
      if (error || playbackState === 'failed') onError()
    }
    const subscription = player.addListener('playbackStatusUpdate', check)
    check(player.currentStatus)
    return () => subscription.remove()
  }, [player, onError])
  const done = status.duration > 0 ? Math.min(1, status.currentTime / status.duration) : 0
  const toggle = async () => {
    if (status.playing) return player.pause()
    audioMode ??= setAudioModeAsync({ playsInSilentMode: true }).catch(() => {
      audioMode = undefined
    })
    await audioMode
    // A finished file plays again from the start.
    if (status.duration > 0 && status.currentTime >= status.duration - 0.05) void player.seekTo(0)
    player.play()
  }
  return (
    <View
      accessibilityLabel={name}
      style={[styles.audio, { backgroundColor: theme.fill }]}
      testID="chat-audio"
    >
      <IconButton
        accessibilityLabel={status.playing ? `Pause ${name}` : `Play ${name}`}
        icon={status.playing ? 'pause' : 'play'}
        iconSize={18}
        onPress={toggle}
        size={32}
        testID="chat-audio-play"
      />
      <View style={[styles.track, { backgroundColor: theme.hairline }]}>
        <View style={[styles.played, { backgroundColor: theme.text, width: `${done * 100}%` }]} />
      </View>
      <Text tone="muted" variant="caption">
        {clock(status.currentTime)} / {clock(status.duration)}
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  audio: {
    alignItems: 'center',
    borderRadius: 22,
    flexDirection: 'row',
    gap: 8,
    height: 44,
    paddingLeft: 6,
    paddingRight: 12,
    width: 260
  },
  image: { borderRadius: 16, height: 140, width: 180 },
  fill: { flex: 1 },
  played: { borderRadius: 2, height: 4 },
  track: { borderRadius: 2, flex: 1, height: 4, overflow: 'hidden' },
  video: {
    aspectRatio: 16 / 9,
    backgroundColor: '#000',
    borderRadius: 16,
    overflow: 'hidden',
    width: 260
  }
})
