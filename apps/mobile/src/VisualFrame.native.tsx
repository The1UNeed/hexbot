import { useEffect, useMemo, useState } from 'react'
import { Alert, Linking } from 'react-native'
import { WebView, type WebViewMessageEvent } from 'react-native-webview'
import { type VisualFrameProps, visualHeight } from './core/visual'
import { Button } from './ui'

export function VisualFrame({
  background,
  document,
  title,
  onHeight,
  nestedScrollEnabled
}: VisualFrameProps) {
  const source = useMemo(() => ({ html: document }), [document])
  const receive = (event: WebViewMessageEvent) => {
    const height = visualHeight(event.nativeEvent.data)
    if (height) onHeight?.(height)
  }
  // iOS can reclaim a background WebView without unmounting the component.
  // Replace the dead view once, then let the user decide when to try again.
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<'loading' | 'slow' | 'ready'>('loading')
  const retry = (next: number) => {
    setState('loading')
    setAttempt(next)
  }
  const failed = () => retry(attempt + 1)
  // A stalled WebView can stay blank without an error. Let a slow page
  // finish in place, but give the user a way to restart it.
  useEffect(() => {
    if (attempt >= 2 || state !== 'loading') return
    const timer = setTimeout(() => setState('slow'), 12_000)
    return () => clearTimeout(timer)
  }, [attempt, state])
  const reload = (
    <Button
      label="Reload visual"
      onPress={() => retry(attempt === 0 ? 1 : 0)}
      testID="visual-reload"
      variant="secondary"
    />
  )
  if (attempt >= 2) return reload

  const open = (href: string) => {
    if (!/^https?:\/\//i.test(href)) return
    Alert.alert('Open link', href, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Open',
        onPress: () => {
          void Linking.openURL(href)
        }
      }
    ])
  }
  const frame = (
    <WebView
      key={attempt}
      accessibilityLabel={title}
      source={source}
      onMessage={onHeight ? receive : undefined}
      bounces={!onHeight}
      nestedScrollEnabled={nestedScrollEnabled}
      originWhitelist={['*']}
      incognito
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      sharedCookiesEnabled={false}
      thirdPartyCookiesEnabled={false}
      domStorageEnabled={false}
      javaScriptCanOpenWindowsAutomatically={false}
      setSupportMultipleWindows
      onContentProcessDidTerminate={failed}
      onRenderProcessGone={failed}
      onLoad={() => setState('ready')}
      onError={failed}
      onOpenWindow={e => open(e.nativeEvent.targetUrl)}
      onShouldStartLoadWithRequest={r => {
        if (r.url === 'about:blank') return true
        open(r.url)
        return false
      }}
      style={{ flex: 1, backgroundColor: background }}
      testID="visual-frame"
    />
  )
  return <>{frame}{state === 'slow' && reload}</>
}
