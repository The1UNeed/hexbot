import { Camera, CameraView } from 'expo-camera'
import { useEffect, useRef, useState } from 'react'
import { AppState, Linking, Platform, StyleSheet, View } from 'react-native'

import { pairingQr } from '../core/links'
import { Banner, Button, Layer, radius, Text, useTheme } from '../ui'

export function PairingScanner({
  disabled,
  onRead
}: {
  disabled: boolean
  onRead: (link: string) => void
}) {
  const theme = useTheme()
  const [open, setOpen] = useState(false)
  const [requesting, setRequesting] = useState(false)
  const [active, setActive] = useState(AppState.currentState !== 'background')
  const [error, setError] = useState('')
  const [settings, setSettings] = useState(false)
  const [invalid, setInvalid] = useState(false)
  // Several frames may arrive before the camera has unmounted.
  const reading = useRef(false)
  useEffect(() => {
    const listener = AppState.addEventListener('change', state => setActive(state === 'active'))
    return () => {
      reading.current = false
      listener.remove()
    }
  }, [])

  const close = () => {
    reading.current = false
    setOpen(false)
  }
  const start = async () => {
    setRequesting(true)
    setError('')
    setSettings(false)
    setInvalid(false)
    try {
      const permission = await Camera.requestCameraPermissionsAsync()
      if (!permission.granted) {
        setSettings(!permission.canAskAgain && Platform.OS !== 'web')
        setError('Allow camera access to scan, or enter the address and code below.')
        return
      }
      reading.current = true
      setOpen(true)
    } catch {
      setError('The camera is unavailable. Enter the address and code instead.')
    } finally {
      setRequesting(false)
    }
  }
  return (
    <>
      <Button
        wide
        icon="qr-code-outline"
        testID="connection-scan"
        label="Scan QR code"
        busy={requesting}
        disabled={disabled}
        onPress={() => void start()}
      />
      {error ? (
        <Banner
          testID="scan-error"
          message={error}
          onDismiss={() => setError('')}
          actionLabel={settings ? 'Open Settings' : undefined}
          onAction={() => void Linking.openSettings().catch(() => setSettings(false))}
        />
      ) : null}
      <Layer visible={open} onClose={close} title="Scan QR code" testID="pairing-scanner">
        <View style={styles.content}>
          <Text align="center">
            Scan the pairing code on HexbotOS or in Hexbot’s Devices settings.
          </Text>
          <View style={[styles.preview, { backgroundColor: theme.fill }]}>
            {active && open ? (
              <CameraView
                facing="back"
                style={StyleSheet.absoluteFill}
                barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                onMountError={() => {
                  close()
                  setError('The camera is unavailable. Enter the address and code instead.')
                }}
                onBarcodeScanned={({ data }) => {
                  if (!reading.current) return
                  const link = pairingQr(data)
                  if (!link) {
                    setInvalid(true)
                    return
                  }
                  close()
                  onRead(link)
                }}
              />
            ) : null}
          </View>
          {invalid ? (
            <Banner
              testID="scan-invalid"
              message="That isn’t a Hexbot pairing code. Try another QR code."
            />
          ) : null}
          <Button wide testID="scan-cancel" variant="plain" label="Cancel" onPress={close} />
        </View>
      </Layer>
    </>
  )
}

const styles = StyleSheet.create({
  content: { alignItems: 'center', gap: 20 },
  preview: {
    width: '100%',
    maxWidth: 400,
    aspectRatio: 1,
    borderRadius: radius.panel,
    overflow: 'hidden'
  }
})
