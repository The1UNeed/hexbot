import { describe, expect, it } from 'vitest'
import { describeDownload } from './downloadInfo'

const updates = 'https://updates.hexbot.app'

// Artifact names as electron-builder writes them (see nightly.test.ts).
describe('describeDownload', () => {
  it('reads a stable Mac build', () => {
    expect(describeDownload(`${updates}/full/mac/arm64/Hexbot-0.1.5-alpha.1-mac-arm64.dmg`)).toEqual({
      artifact: 'package', edition: 'full', os: 'mac', arch: 'arm64', format: 'dmg', version: '0.1.5-alpha.1', channel: 'stable',
    })
  })

  it('reads Linux builds, whose file names use the packager arch', () => {
    expect(describeDownload(`${updates}/full/linux/x64/Hexbot-0.1.5-nightly.20260922.17-linux-x86_64.AppImage`)).toEqual({
      artifact: 'package', edition: 'full', os: 'linux', arch: 'x64', format: 'AppImage', version: '0.1.5-nightly.20260922.17', channel: 'nightly',
    })
    expect(describeDownload(`${updates}/client/linux/x64/HexbotClient-0.1.6-linux-amd64.deb`)).toEqual({
      artifact: 'package', edition: 'client', os: 'linux', arch: 'x64', format: 'deb', version: '0.1.6', channel: 'stable',
    })
  })

  it('reads Hexbot Installer builds', () => {
    expect(describeDownload(`${updates}/install/0.1.6/HexbotInstaller-0.1.6-mac-arm64.dmg`)).toEqual({
      artifact: 'installer', os: 'mac', arch: 'arm64', format: 'dmg', version: '0.1.6', channel: 'stable',
    })
    expect(describeDownload(`${updates}/install/0.1.6-nightly.20261003.42/HexbotInstaller-0.1.6-nightly.20261003.42-linux-x86_64.AppImage`)).toEqual({
      artifact: 'installer', os: 'linux', arch: 'x64', format: 'AppImage', version: '0.1.6-nightly.20261003.42', channel: 'nightly',
    })
  })

  it('reads the Android app', () => {
    expect(describeDownload(`${updates}/android/Hexbot-0.1.6-nightly.20270102.150-android.apk`)).toEqual({
      artifact: 'package', os: 'android', format: 'apk', version: '0.1.6-nightly.20270102.150', channel: 'nightly',
    })
  })

  it('ignores other links', () => {
    expect(describeDownload(`${updates}/install/0.1.6/hexbot-install-0.1.6-macos-aarch64`)).toBeNull()
    expect(describeDownload('https://github.com/The1UNeed/hexbot/releases')).toBeNull()
    expect(describeDownload(`${updates}/full/linux/x64/latest-linux.yml`)).toBeNull()
  })
})

it('reads Windows NSIS editions and the CLI installer', () => {
  for (const [edition, prefix] of [['full', 'Hexbot'], ['client', 'HexbotClient']]) {
    expect(describeDownload(`${updates}/${edition}/win/x64/${prefix}-1.2.3-win-x64.exe`)).toEqual({
      artifact: 'package', edition, os: 'win', arch: 'x64', format: 'exe', version: '1.2.3', channel: 'stable',
    })
  }
  expect(describeDownload(`${updates}/install/1.2.3-nightly.20261102.1/hexbot-install-1.2.3-nightly.20261102.1-windows-x86_64.exe`)).toEqual({
    artifact: 'installer', os: 'win', arch: 'x64', format: 'exe', version: '1.2.3-nightly.20261102.1', channel: 'nightly',
  })
})
