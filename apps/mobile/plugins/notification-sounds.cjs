// Expo copies these WAVs into the iOS bundle and Android's raw resources.
// Render from the same scores as the picker, without checking in binaries.
const fs = require('node:fs')
const path = require('node:path')
const { withPlugins } = require('expo/config-plugins')
const {
  soundId,
  soundKinds,
  soundNames,
  soundWav
} = require('../../shared/src/notification-sounds.ts')

module.exports = config => {
  const dir = path.resolve(__dirname, '../.expo/notification-sounds')
  fs.mkdirSync(dir, { recursive: true })
  const sounds = soundKinds.flatMap(kind =>
    soundNames(kind)
      .slice(1)
      .map((_, i) => {
        const file = path.join(dir, soundId(kind, i + 1) + '.wav')
        fs.writeFileSync(file, soundWav(kind, i + 1))
        return file
      })
  )
  return withPlugins(config, [['expo-notifications', { sounds }]])
}
