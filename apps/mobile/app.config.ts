import type { ExpoConfig } from 'expo/config'

// iOS has one message for every use, and each plugin that names it writes it.
const MICROPHONE =
  'Hexbot turns what you say into text, and records sound with the videos you take for your bots.'
const CAMERA = 'Hexbot scans pairing codes and takes photos and videos to send to your bots.'

const config: ExpoConfig = {
  icon: './assets/icon.png',
  backgroundColor: '#ffffff',
  name: 'Hexbot',
  slug: 'hexbot-mobile',
  owner: 'the1uneed',
  extra: {
    eas: { projectId: '3d292b3c-aaff-4a09-927a-9d143e90c7c7' }
  },
  version: '0.1.0',
  scheme: 'hexbot',
  // Every orientation: phones turn sideways, and a foldable opens to a wide screen.
  orientation: 'default',
  userInterfaceStyle: 'automatic',
  ios: {
    bundleIdentifier: 'app.hexbot.mobile',
    supportsTablet: true,
    entitlements: { 'com.apple.developer.healthkit': true },
    infoPlist: {
      NSHealthShareUsageDescription:
        'Hexbot reads the Health categories you select to answer questions through bots you authorize. Results go to your Hexbot daemon and the bot’s model provider.',
      // App Store Connect checks both descriptions even when HealthKit requests only reads.
      NSHealthUpdateUsageDescription:
        'Hexbot only reads the Health data you choose so your bots can answer questions. It never writes to Apple Health.',
      NSLocalNetworkUsageDescription: 'Hexbot connects to your daemons on your local network.',
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true, NSAllowsArbitraryLoads: true },
      ITSAppUsesNonExemptEncryption: false
    }
  },
  android: {
    package: 'app.hexbot.mobile',
    predictiveBackGestureEnabled: true,
    permissions: ['INTERNET', 'ACCESS_NETWORK_STATE']
  },
  plugins: [
    'expo-router',
    'expo-secure-store',
    'expo-font',
    'expo-web-browser',
    './plugins/firebase.cjs',
    './plugins/notification-sounds.cjs',
    './plugins/notification-extension.cjs',
    [
      'expo-image-picker',
      {
        photosPermission: 'Hexbot sends the photos and videos you choose to your bots.',
        cameraPermission: CAMERA,
        microphonePermission: MICROPHONE
      }
    ],
    [
      'expo-camera',
      { cameraPermission: CAMERA, microphonePermission: MICROPHONE, recordAudioAndroid: false }
    ],
    // Voice: the microphone button beside Send. Adds Android's RECORD_AUDIO.
    ['expo-audio', { microphonePermission: MICROPHONE }],
    // This phone's calendar and where it is, each off until the user shares
    // it with bots in Settings, This phone (src/core/phone.ts). Never in
    // the background, and reminders are never read.
    [
      'expo-calendar',
      {
        calendarPermission:
          'Hexbot shows and changes your events for bots you gave Phone calendar, only while you share it with bots.',
        remindersPermission: false
      }
    ],
    [
      'expo-location',
      {
        locationWhenInUsePermission:
          'Hexbot tells bots you gave Location where your phone is when they ask, only while you share it with bots.',
        locationAlwaysAndWhenInUsePermission: false,
        locationAlwaysPermission: false,
        isIosBackgroundLocationEnabled: false,
        isAndroidBackgroundLocationEnabled: false,
        isAndroidForegroundServiceEnabled: false
      }
    ],
    ['./plugins/local-network.cjs']
  ],
  web: { bundler: 'metro' }
}
export default config
