import { AudioLines, CirclePlay, ImageIcon, RotateCw, Video } from 'lucide-react'
import { type MouseEvent, type ReactNode, useEffect, useState } from 'react'

import { Button } from '../../components/ui/button'
import { filesRead, videoThumbnail } from '../../lib/api'
import { imageFrame, type ImageSize } from '../../lib/media'
import { useConnection } from '../../stores/connection'

import { blobFromDataUrl } from './file-tab'
import { WhenNearby } from './when-nearby'

/**
 * Use the daemon's HTTP stream for remote media. Older daemons return bytes
 * inline, which the player can open through a temporary blob URL.
 */
function useMediaUrl(
  url: string | undefined,
  path: string | undefined,
  sessionId: string | undefined,
  attempt: number,
  connects: number
): { failed: boolean; src: string | undefined } {
  const [read, setRead] = useState<{ attempt: number; failed: boolean; src: string | undefined }>({
    attempt,
    failed: false,
    src: undefined
  })

  useEffect(() => {
    if (url || !path || !sessionId) {
      return
    }

    let live = true
    let made: string | undefined

    filesRead(sessionId, path)
      .then(file => {
        if (file.mediaUrl) {
          if (live) {
            setRead({ attempt, failed: false, src: file.mediaUrl })
          }

          return
        }

        const blob = file.data_url ? blobFromDataUrl(file.data_url) : null

        if (!blob) {
          throw new Error('not a media file')
        }

        made = URL.createObjectURL(blob)

        if (live) {
          setRead({ attempt, failed: false, src: made })
        } else {
          URL.revokeObjectURL(made)
        }
      })
      .catch(() => live && setRead({ attempt, failed: true, src: undefined }))

    return () => {
      live = false

      if (made) {
        URL.revokeObjectURL(made)
      }
    }
  }, [attempt, connects, path, sessionId, url])

  return url || read.attempt !== attempt ? { failed: false, src: url } : read
}

/**
 * Shows a picture over the chat. `whole` reads it as bytes, for a picture
 * shown from the daemon's stream that Mark up opens in the editor.
 */
export type ImageOpener = (
  source: string,
  name?: string,
  whole?: () => Promise<string | undefined>
) => void

/**
 * The picture Mark up opens: bytes already here as they are, a streamed one
 * read whole, or nothing when that read fails (the editor can't export a
 * picture drawn from the daemon's link).
 */
export async function markupSource(
  src: string,
  whole?: () => Promise<string | undefined>
): Promise<string | undefined> {
  if (/^(data|blob):/.test(src) || !whole) {
    return src
  }

  return whole().catch(() => undefined)
}

/**
 * A picture, video or audio file in the chat. A picture opens over the chat;
 * a video or audio file plays where it is. While the daemon's copy loads the
 * space it will take is held; a file that cannot be read is its card.
 */
interface MediaProps {
  dimensions?: ImageSize
  fallback: ReactNode
  kind: 'audio' | 'image' | 'video'
  name: string
  onImage: ImageOpener
  path?: string
  sessionId?: string
  url?: string
}

// A stable fallback for older daemons and unreadable headers.
const frames = {
  audio: 'h-[54px] w-72 rounded-full',
  image: 'aspect-[4/3] w-80 rounded-panel',
  video: 'aspect-video w-80 rounded-panel'
}

function LoadingMedia({ kind, name }: Pick<MediaProps, 'kind' | 'name'>) {
  const Icon = kind === 'image' ? ImageIcon : kind === 'video' ? Video : AudioLines

  return (
    <div
      aria-busy
      aria-label={`Loading ${name}`}
      className="pointer-events-none absolute inset-0 flex flex-wrap content-center items-center justify-center gap-2 bg-bubble text-center text-sm text-muted"
      role="status"
    >
      <Icon aria-hidden size={18} />
      Loading {kind}…
    </div>
  )
}

export function MediaView(props: MediaProps) {
  const [localFailed, setLocalFailed] = useState(false)

  if (localFailed && (!props.path || !props.sessionId)) {
    return props.fallback
  }

  const media = (
    <MediaContent
      {...props}
      onUnavailable={() => setLocalFailed(true)}
      url={localFailed ? undefined : props.url}
    />
  )

  const size = props.kind === 'image' && props.dimensions && imageFrame(props.dimensions, 320, 320)

  return (
    <div
      className={`relative max-w-full self-start overflow-hidden bg-bubble ${frames[props.kind]}`}
      data-testid="media-frame"
      style={size ? { aspectRatio: size.width / size.height, width: size.width } : undefined}
    >
      {props.kind !== 'audio' && !props.url ? (
        <WhenNearby placeholder={<LoadingMedia {...props} />}>{media}</WhenNearby>
      ) : (
        media
      )}
    </div>
  )
}

function MediaContent({
  kind,
  name,
  onImage,
  onUnavailable,
  path,
  sessionId,
  url
}: MediaProps & { onUnavailable: () => void }) {
  const [playOn, setPlayOn] = useState<number>()
  const [attempt, setAttempt] = useState(0)
  const [broken, setBroken] = useState<string>()
  const connects = useConnection(state => state.connects)
  // A decoded picture can stay on screen. Only a new reader (e.g. the
  // lightbox) needs a new link after its issuing socket closed.
  const [ready, setReady] = useState<{ src: string; connects: number }>()
  const loadedAt = kind === 'image' ? ready?.connects : undefined
  const deferred = kind === 'video' ? Boolean(path) : !url && kind === 'audio'

  const { failed, src } = useMediaUrl(
    url,
    deferred && !attempt ? undefined : path,
    sessionId,
    attempt,
    loadedAt ?? connects
  )

  const retry = failed || Boolean(src && broken === src)

  const onError = () => {
    if (url) {
      onUnavailable()

      return
    }

    setReady(undefined)
    setBroken(src)
  }

  const reload = () => {
    setBroken(undefined)
    setAttempt(value => value + 1)
  }

  // A short drop need not tear down the socket. Retry a failed picture
  // once even if no reconnect event arrives. The button remains available.
  useEffect(() => {
    if (!retry || url || kind !== 'image' || attempt) {
      return
    }

    const timer = window.setTimeout(reload, 1000)

    return () => window.clearTimeout(timer)
  }, [attempt, kind, retry, url])

  // Replacing a link on reconnect is not a new request to play.
  const play = () => {
    setPlayOn(connects)
    reload()
  }

  if (!retry && deferred && !attempt && (sessionId || url) && kind === 'video') {
    return <VideoPreview name={name} onPlay={play} path={path} sessionId={sessionId} />
  }

  if (retry || (deferred && !attempt && sessionId)) {
    return (
      <Button
        aria-label={`${retry ? 'Reload' : 'Load'} ${name}`}
        className={`size-full rounded-none ${kind === 'video' ? 'flex-col' : ''}`}
        icon={retry ? <RotateCw size={16} /> : <CirclePlay size={22} />}
        onClick={kind === 'video' ? play : reload}
        variant="ghost"
      >
        <span className="max-w-full truncate">{retry ? `Reload ${name}` : name}</span>
      </Button>
    )
  }

  const loading = (!src || ready?.src !== src) && <LoadingMedia kind={kind} name={name} />

  if (!src) {
    return loading
  }

  if (kind === 'image') {
    const open = ({ currentTarget }: MouseEvent<HTMLButtonElement>) => {
      if (!path || !sessionId || url) {
        onImage(src, name)

        return
      }

      const whole = () => filesRead(sessionId, path, false).then(file => file.data_url)

      if (loadedAt !== undefined && loadedAt !== connects && !src.startsWith('blob:')) {
        void filesRead(sessionId, path).then(file => {
          const fresh = file.mediaUrl ?? file.data_url

          if (!currentTarget.isConnected) {
            return
          }

          if (fresh) {
            onImage(fresh, name, whole)
          } else {
            onError()
          }
        }, onError)
      } else {
        onImage(src, name, whole)
      }
    }

    return (
      <>
        <button
          aria-label={`Open ${name}`}
          className="hex-focus absolute inset-0 rounded-panel"
          onClick={open}
          type="button"
        >
          <img
            alt={name}
            className="size-full object-scale-down"
            decoding="async"
            fetchPriority="low"
            onError={onError}
            onLoad={() => setReady({ src, connects })}
            src={src}
          />
        </button>
        {loading}
      </>
    )
  }

  const Player = kind === 'audio' ? 'audio' : 'video'
  // A browser that skips preloading needs a tap on the controls to fetch metadata.
  const showControls = () => setReady({ src, connects })

  return (
    <>
      <Player
        aria-label={name}
        autoPlay={kind === 'video' && playOn === connects}
        className={`absolute inset-0 size-full ${kind === 'video' ? 'bg-black object-contain' : ''}`}
        controls
        onError={onError}
        onLoadedMetadata={showControls}
        onSuspend={showControls}
        playsInline={kind === 'video'}
        preload="metadata"
        src={src}
      />
      {loading}
    </>
  )
}

/** The play button works while the poster loads, or if none is available. */
function VideoPreview({
  name,
  onPlay,
  path,
  sessionId
}: Pick<MediaProps, 'name' | 'path' | 'sessionId'> & { onPlay: () => void }) {
  const [poster, setPoster] = useState<string>()
  const connects = useConnection(state => state.connects)

  useEffect(() => {
    if (!path || !sessionId) {
      return
    }

    let live = true
    void videoThumbnail(sessionId, path).then(
      url => live && setPoster(url),
      () => {} // Older daemons have no preview request.
    )

    return () => {
      live = false
    }
  }, [connects, path, sessionId])

  return (
    <Button
      aria-label={`Load ${name}`}
      className="relative size-full flex-col rounded-none"
      onClick={onPlay}
      variant="ghost"
    >
      {poster && (
        <img
          alt=""
          className="absolute inset-0 size-full bg-black object-contain"
          onError={() => setPoster(undefined)}
          src={poster}
        />
      )}
      <CirclePlay className={poster ? 'relative rounded-full bg-black/60 text-white' : ''} size={40} />
      {!poster && <span className="max-w-full truncate">{name}</span>}
    </Button>
  )
}
