import { useMemo } from 'react'
import { Alert, Linking } from 'react-native'
import { WebView, type WebViewMessageEvent } from 'react-native-webview'
import { type VisualFrameProps, visualHeight } from './core/visual'

export function VisualFrame({
  background,
  document,
  title,
  onHeight,
  scrollEnabled = true
}: VisualFrameProps) {
  const source = useMemo(() => ({ html: document }), [document])
  const receive = (event: WebViewMessageEvent) => {
    const height = visualHeight(event.nativeEvent.data)
    if (height) onHeight?.(height)
  }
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
  return (
    <WebView
      accessibilityLabel={title}
      source={source}
      onMessage={onHeight ? receive : undefined}
      scrollEnabled={scrollEnabled}
      nestedScrollEnabled={!!onHeight && scrollEnabled}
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
}
