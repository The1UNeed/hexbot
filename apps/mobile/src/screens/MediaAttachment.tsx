import { Ionicons } from '@expo/vector-icons'
import { setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus } from 'expo-audio'
import { useVideoPlayer, VideoView } from 'expo-video'
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { Image, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native'

import { imageFrame } from '../../../web/src/lib/media'
import { IconButton, radius, Text, useTheme } from '../ui'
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
  loadThumbnail,
  onOpen,
  onReload
}: {
  card: ReactNode
  /** Opens a picture on its card, to mark it up. */
  onOpen?: (origin: { x: number; y: number }) => void
  onReload?: () => void
  file: AttachmentView
  load?: (path: string, id: string) => Promise<string>
  loadThumbnail?: (path: string) => Promise<string | undefined>
}) {
  const theme = useTheme()
  const { width } = useWindowDimensions()
  const [read, setRead] = useState<{ uri?: string; failed?: boolean }>({})
  const [attempt, setAttempt] = useState(0)
  const playPending = useRef(false)
  // An upload's temporary local copy may disappear. If it does, read the
  // daemon's copy instead of trying the same missing URI over and over.
  const deferred = file.kind === 'video' ? !!file.path : !file.uri && file.kind === 'audio'
  const local = (!attempt || (deferred && attempt === 1)) && file.uri
  const uri = local || read.uri
  const [loaded, setLoaded] = useState(false)
  const failed = useCallback(() => {
    playPending.current = false
    setLoaded(false)
    setRead({ failed: true })
  }, [])
  const [poster, setPoster] = useState<string>()
  useEffect(() => {
    if (file.kind !== 'video' || attempt || !file.path || !loadThumbnail) return
    let live = true
    loadThumbnail(file.path).then(
      url => live && setPoster(url),
      () => {} // The play button also works without a thumbnail.
    )
    return () => {
      live = false
    }
  }, [file.kind, file.path, attempt, loadThumbnail])

  useEffect(() => {
    // Only the loader changes on reconnect. Keep a decoded picture, but
    // get a fresh link for an interrupted read or a streaming player.
    if (loaded || local || !file.path || !load || (deferred && !attempt)) return
    let live = true
    load(file.path, file.id).then(
      uri => live && setRead({ uri }),
      () => live && failed()
    )
    return () => {
      live = false
    }
  }, [file.id, file.path, local, load, loaded, deferred, attempt, failed])

  const canLoad = Boolean(file.path && load)
  const reload = () => {
    playPending.current = file.kind === 'video'
    setRead({})
    setAttempt(value => value + 1)
  }
  useEffect(() => {
    if (!read.failed || !canLoad || file.kind !== 'image' || attempt || onReload) return
    const timer = setTimeout(reload, 1000)
    return () => clearTimeout(timer)
  }, [read.failed, canLoad, file.kind, attempt, onReload])

  // A cached chat already knows the file's kind and path before it has a
  // connection to read it. Only fall back to a card if there is no source.
  if (!file.path && (!uri || (read.failed && !onReload))) return card

  const { kind, name } = file
  let content: ReactNode
  const retry = read.failed && (canLoad || !!onReload)
  const preview = !attempt && poster
  if (retry || (deferred && !attempt && (canLoad || local))) {
    content = (
      <Pressable
        accessibilityLabel={`${retry ? 'Reload' : 'Load'} ${name}`}
        accessibilityRole="button"
        onPress={onReload ?? reload}
        style={({ pressed }) => [
          styles.fill,
          styles.center,
          kind !== 'video' && styles.row,
          pressed && { backgroundColor: theme.pressed }
        ]}
        testID="chat-media-load"
      >
        {preview && (
          <Image
            accessible={false}
            onError={() => setPoster(undefined)}
            resizeMode="contain"
            source={{ uri: preview }}
            style={[StyleSheet.absoluteFill, styles.poster]}
          />
        )}
        <Ionicons
          color={preview ? '#fff' : theme.muted}
          name={retry ? 'refresh' : 'play-circle-outline'}
          size={kind === 'video' ? 40 : 24}
          style={preview ? styles.play : undefined}
        />
        {!preview && (
          <Text numberOfLines={1} style={styles.label} tone="muted" variant="footnote">
            {retry ? `Reload ${name}` : name}
          </Text>
        )}
      </Pressable>
    )
  } else if (!uri || read.failed) {
    content = <LoadingMedia kind={kind} name={name} />
  } else if (kind === 'image') {
    const picture = (
      <Image
        accessibilityLabel={name}
        onError={failed}
        onLoad={() => setLoaded(true)}
        resizeMode="contain"
        source={{ uri }}
        style={StyleSheet.absoluteFill}
      />
    )
    content = (
      <>
        {onOpen ? (
          <Pressable
            accessibilityHint="Opens it to mark up"
            accessibilityLabel={name}
            accessibilityRole="button"
            onPress={({ nativeEvent }) => onOpen({ x: nativeEvent.pageX, y: nativeEvent.pageY })}
            style={({ pressed }) => [styles.fill, { opacity: pressed ? 0.8 : 1 }]}
            testID={`chat-picture-${file.id}`}
          >
            {picture}
          </Pressable>
        ) : (
          picture
        )}
        {!loaded && <LoadingMedia kind={kind} name={name} />}
      </>
    )
  } else {
    const Player = kind === 'audio' ? AudioPlayer : VideoPlayer
    content = <Player key={uri} name={name} uri={uri} onError={failed} playPending={playPending} />
  }

  return (
    <View
      style={[
        styles.frame,
        // Explicit heights also reserve space in Android's wrapping rows.
        kind === 'audio'
          ? styles.audio
          : kind === 'image'
            ? imageFrame(file.dimensions, Math.min(240, (width - 28) * 0.82), 260)
            : styles.video,
        { backgroundColor: theme.fill }
      ]}
      testID={`chat-media-frame-${file.id}`}
    >
      {content}
    </View>
  )
}

function LoadingMedia({ kind, name }: Pick<AttachmentView, 'kind' | 'name'>) {
  const theme = useTheme()
  return (
    <View
      accessible
      accessibilityLabel={`Loading ${name}`}
      accessibilityState={{ busy: true }}
      pointerEvents="none"
      style={[
        StyleSheet.absoluteFill,
        styles.center,
        kind !== 'image' && styles.row,
        { backgroundColor: theme.fill }
      ]}
      testID="chat-media-loading"
    >
      <Ionicons
        color={theme.muted}
        name={
          kind === 'image'
            ? 'image-outline'
            : kind === 'video'
              ? 'videocam-outline'
              : 'musical-notes-outline'
        }
        size={18}
      />
      <Text style={styles.loading} tone="muted" variant="footnote">
        Loading {kind}…
      </Text>
    </View>
  )
}

type PlayerProps = { name: string; uri: string; onError: () => void }

function VideoPlayer({ playPending, name, uri, onError }: PlayerProps & { playPending: RefObject<boolean> }) {
  const player = useVideoPlayer(uri)
  const [ready, setReady] = useState(player.status === 'readyToPlay')
  useEffect(() => {
    const check = ({ status }: { status: typeof player.status }) => {
      if (status === 'error') onError()
      if (status === 'readyToPlay') {
        setReady(true)
        // A new stream after reconnect must not replay a paused clip.
        if (playPending.current) {
          playPending.current = false
          player.play()
        }
      }
    }
    const subscription = player.addListener('statusChange', check)
    check(player)
    return () => subscription.remove()
  }, [player, onError, playPending])
  return (
    <View accessibilityLabel={name} style={styles.fill} testID="chat-video">
      <VideoView contentFit="contain" nativeControls player={player} style={styles.player} />
      {!ready && <LoadingMedia kind="video" name={name} />}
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
  // On Android the player stops reporting loaded while buffering and at the end.
  const [ready, setReady] = useState(false)
  useEffect(() => {
    if (!ready && player.isLoaded) setReady(true)
  }, [player, ready, status])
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
    <View accessibilityLabel={name} style={styles.controls} testID="chat-audio">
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
      {!ready && <LoadingMedia kind="audio" name={name} />}
    </View>
  )
}

const styles = StyleSheet.create({
  audio: { borderRadius: radius.pill, height: 44 },
  center: { alignItems: 'center', gap: 8, justifyContent: 'center', paddingHorizontal: 12 },
  controls: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: 8,
    paddingLeft: 6,
    paddingRight: 12
  },
  fill: { flex: 1 },
  frame: { borderRadius: radius.card, maxWidth: '100%', overflow: 'hidden', width: 260 },
  loading: { textAlign: 'center' },
  label: { flexShrink: 1, maxWidth: '100%' },
  play: { backgroundColor: 'rgba(0,0,0,0.6)', borderRadius: radius.pill },
  poster: { backgroundColor: '#000' },
  played: { borderRadius: 2, height: 4 },
  player: { height: '100%', width: '100%' },
  row: { flexDirection: 'row' },
  track: { borderRadius: 2, flex: 1, height: 4, overflow: 'hidden' },
  video: { height: (260 * 9) / 16 }
})
