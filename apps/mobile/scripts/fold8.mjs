// Native Android smoke test. Run on the disposable AVD started by fold8.sh.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { _android, expect } from '@playwright/test'

const exec = promisify(execFile)
const pkg = 'app.hexbot.mobile'
const serial = process.env.ANDROID_SERIAL
const adb = async (...args) =>
  (await exec('adb', ['-s', serial, ...args], { timeout: 30000 })).stdout.trim()
const shell = command => adb('shell', command)
const launch = () => shell(`am start -W -n ${pkg}/.MainActivity`)

export async function testFold8({
  artifacts,
  port,
  code,
  rpc,
  room,
  workspace,
  connectionCheck,
  firstSentence,
  userPrompts,
  finishReply
}) {
  assert.match(serial ?? '', /^emulator-\d+$/)
  assert.match(await shell('getprop ro.boot.qemu.avd_name'), /^HexbotFold8\d+$/)
  assert.equal(await shell('getprop ro.build.version.sdk'), '37')
  const pageSize = Number(await shell('getconf PAGE_SIZE'))
  const abi = (await shell(`dumpsys package ${pkg}`)).match(/primaryCpuAbi=(\S+)/)?.[1]
  assert.equal(pageSize, process.env.FOLD8_16K === '1' ? 16384 : 4096)
  assert.equal(abi, process.env.FOLD8_ARM64 === '1' ? 'arm64-v8a' : 'x86_64')
  const devices = await _android.devices()
  const phone = devices.find(d => d.serial() === serial)
  assert(phone, `No Android emulator at ${serial}`)
  phone.setDefaultTimeout(15000)
  const waitFor = selector =>
    expect(
      async () => phone.wait({ pkg, ...selector }),
      `Waiting for ${selector.res ?? selector.text}`
    ).toPass({ timeout: 30000 })
  const visible = (res, props = {}) => waitFor({ res, ...props })
  const tap = async res => {
    await visible(res, { enabled: true })
    await phone.tap({ pkg, res, enabled: true })
  }
  const fill = async (res, text) => {
    await visible(res)
    await phone.fill({ pkg, res }, text)
    await visible(res, { text })
  }
  const keyboardTop = async () => {
    const windows = await shell('dumpsys window displays')
    return Number(windows.match(/type=ime frame=\[0,(\d+)\].*visible=true/)?.[1] ?? 0)
  }
  const hideKeyboard = async () => {
    if (await keyboardTop()) await shell('input keyevent BACK')
    await expect.poll(keyboardTop).toBe(0)
  }
  // A field can be focused but hidden behind the software keyboard.
  const aboveKeyboard = res =>
    expect
      .poll(
        async () => {
          const ime = await keyboardTop()
          if (!ime) return 'No keyboard'
          const { bounds } = await phone.info({ pkg, res })
          return bounds.height > 0 && bounds.y + bounds.height <= ime ? 'clear' : bounds
        },
        { timeout: 10000 }
      )
      .toBe('clear')
  const scenarios = []
  const captures = []
  const shot = async name => {
    // Window metrics change before Android finishes animating a rotation.
    await expect
      .poll(() => shell('dumpsys SurfaceFlinger --list'), { timeout: 15000 })
      .not.toContain('Transition Root:')
    const display = await shell("dumpsys display | grep 'DisplayDeviceInfo{' | grep 'state ON'")
    const [, id] = display.match(/uniqueId="local:(\d+)"/)
    const png = await phone.shell(`screencap -p -d ${id}`)
    await writeFile(path.join(artifacts, name + '.png'), png)
    const width = png.readUInt32BE(16)
    const height = png.readUInt32BE(20)
    captures.push({ name, width, height })
    console.log(name, width, height)
  }
  const posture = async (angle, rotation = 0) => {
    const closed = angle === 0
    const state = closed ? '0' : angle === 90 ? '1' : '2'
    const [w, h] = closed ? [1248, 1972] : [2448, 1848]
    await adb('emu', 'sensor', 'set', 'hinge-angle0', String(angle))
    await expect.poll(() => shell('cmd device_state print-state')).toBe(state)
    await expect.poll(() => shell('wm size')).toBe(`Physical size: ${w}x${h}`)
    await shell('input keyevent WAKEUP; wm dismiss-keyguard')
    const size = rotation ? [h, w] : [w, h]
    await expect
      // Android can reset the rotation lock while switching displays.
      .poll(
        () =>
          shell(`wm user-rotation lock ${rotation}; dumpsys window | grep mGlobalConfiguration`),
        { timeout: 15000 }
      )
      .toContain(`mBounds=Rect(0, 0 - ${size.join(', ')})`)
    // WindowManager can finish a fold before the old panel powers down.
    // Wait until only the intended physical panel is on before capturing it.
    await expect
      .poll(
        () => shell("dumpsys display | grep 'DisplayDeviceInfo{' | grep 'state ON' | cut -d, -f2"),
        { timeout: 10000 }
      )
      .toBe(`${w} x ${h}`)
  }
  async function continuity() {
    await tap('bot-row-owl')
    await tap('chat-input')
    await fill('chat-input', connectionCheck)
    const draft = async name => {
      await visible('chat-input', { text: connectionCheck, focused: true })
      await visible('chat-send', { enabled: true })
      await aboveKeyboard('chat-input')
      await shot(name)
    }
    await draft('cover-draft')
    await posture(180)
    await draft('open-draft')
    await posture(90)
    await draft('half-draft')
    await posture(180, 1)
    await draft('rotated-draft')
    await posture(0)
    await draft('refolded-draft')
    scenarios.push('Keep the same draft and keyboard in five display and hinge configurations')
    await tap('chat-send')
    await waitFor({ text: firstSentence })
    await posture(180)
    await waitFor({ text: firstSentence })
    await shot('open-streaming')
    finishReply()
    const answer = `${firstSentence} The connection is working.`
    await waitFor({ text: answer })
    await shot('open-answer')
    scenarios.push('Unfold during a streaming reply')
    await hideKeyboard()
    await tap('chat-search')
    await fill('search-field', 'received')
    await visible(/^search-hit-.*/)
    await posture(0)
    await visible('search-field', { text: 'received' })
    await tap(/^search-hit-.*/)
    await visible('chat-attach')
    scenarios.push('Search in chat, fold and open a matching message')
    await hideKeyboard()
    await tap('chat-attach')
    await visible('chat-attach-files')
    await posture(0, 1)
    await visible('chat-attach-device')
    await shot('cover-landscape-menu')
    await tap('chat-attach-device')
    await visible('resource-search')
    await tap('resource-sheet-close')
    scenarios.push('Rotate the attachment menu and open the device picker')
    await posture(180)
    await tap('chat-settings')
    await fill('field-title', 'Trip planner')
    await aboveKeyboard('field-title')
    await shot('open-role')
    await posture(0)
    await visible('field-title', { text: 'Trip planner' })
    await aboveKeyboard('field-title')
    await hideKeyboard()
    await shot('cover-profile')
    scenarios.push('Keep Role above the keyboard while folding')
    await tap('management-sheet-close')
    await tap('chat-bar-back')
    await tap(`room-row-${room.id}`)
    await fill('chat-input', 'Check our team on mobile')
    await tap('chat-send')
    await waitFor({ text: /.*The mobile room is working.*/ })
    await hideKeyboard()
    await shot('cover-room')
    scenarios.push('Send a room message and receive a reply')
    await shell('input keyevent HOME')
    await posture(180)
    await launch()
    await visible('chat-input')
    await hideKeyboard()
    await shell('input keyevent BACK')
    await tap('home-settings')
    await visible('settings-bar-back')
    await shot('open-settings')
    scenarios.push('Background the app, unfold, resume and use Android Back')
    await shell(`am force-stop ${pkg}`)
    // Changing the font scale recreates Android activities. Test the cold
    // start with larger type, then switch the running chat to dark mode.
    await shell('settings put system font_scale 1.3')
    await expect.poll(() => shell('dumpsys window | grep mGlobalConfiguration')).toContain('{1.3 ')
    await launch()
    await tap('bot-row-owl')
    await waitFor({ text: answer })
    await shot('restored-chat')
    await shell('cmd uimode night yes')
    await expect
      .poll(() => shell('dumpsys window | grep mGlobalConfiguration'))
      .toMatch(/1\.3 .*night/)
    await waitFor({ text: answer })
    await shot('large-text-dark')
    scenarios.push('Restore the chat at 130% font size and switch to dark mode')
    const task = () => shell(`dumpsys activity activities | grep -F ':${pkg} ' | sed -n '1p'`)
    const taskId = (await task()).match(/#(\d+) /)?.[1]
    assert(taskId, 'Missing Android task for Hexbot')
    await shell('am start -W -a android.settings.SETTINGS')
    await shell(`wm shell splitscreen moveToSideStage ${taskId} 1`)
    await expect.poll(task).toContain('visible=true visibleRequested=true mode=multi-window')
    const offlineDraft = 'Hello from split screen'
    await fill('chat-input', offlineDraft)
    await aboveKeyboard('chat-input')
    await shot('split-screen')
    await hideKeyboard()
    await shell(`wm shell splitscreen exitSplitScreen ${taskId}`)
    await expect.poll(task).toContain('visible=true visibleRequested=true mode=fullscreen')
    await visible('chat-input', { text: offlineDraft })
    scenarios.push('Keep a draft when leaving split screen')
    // Drop both transports. Send the draft with no route, then let Android
    // bring the connection back while the same conversation stays open.
    const network = () => shell('dumpsys connectivity | grep "Active default network:"')
    try {
      await shell('svc wifi disable; svc data disable')
      await expect.poll(network, { timeout: 15000 }).toContain('none')
      await tap('chat-send')
      await shot('offline-send')
    } finally {
      await shell('svc wifi enable; svc data enable')
    }
    await expect.poll(network, { timeout: 15000 }).toMatch(/network: \d+/)
    await waitFor({ text: 'Your native message reached the daemon and Pi.' })
    await shot('reconnected')
    for (const message of [connectionCheck, offlineDraft]) {
      assert.equal(userPrompts().filter(text => text === message).length, 1, message)
    }
    scenarios.push('Send offline and confirm one delivery after reconnecting')
    // The Android picker backgrounds Hexbot. Change displays in the picker
    // and again with the uploaded file still in the composer.
    await posture(0)
    await hideKeyboard()
    await shell(
      'echo "From the emulator" > /sdcard/Download/fold-check.txt; ' +
        'am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Download/fold-check.txt'
    )
    await tap('chat-attach')
    await tap('chat-attach-files')
    await expect
      .poll(() => shell('dumpsys window displays | grep mCurrentFocus'))
      .toContain('documentsui')
    await posture(180)
    const file = { text: 'fold-check.txt' }
    const systemControl = selector =>
      expect(async () => phone.wait(selector)).toPass({ timeout: 5000 })
    try {
      await systemControl(file)
    } catch {
      // The picker may open on Recent before the file has been indexed.
      await phone.tap({ desc: 'Show roots' })
      await systemControl({ text: 'Downloads' })
      await phone.tap({ text: 'Downloads' })
      await systemControl(file)
    }
    await shot('picker')
    await phone.tap(file)
    await visible(/^chat-attachment-remove-.*/)
    await posture(0)
    await visible(/^chat-attachment-remove-.*/)
    await shot('pending-file')
    await tap('chat-send')
    await waitFor({ text: 'The mobile attachment reached Pi.' })
    assert.match(userPrompts().at(-1), /fold-check\.txt/)
    await shot('sent-file')
    scenarios.push('Pick and send a text file across display changes')
    await hideKeyboard()
    await tap('chat-files')
    await tap('recent-file-fold-check.txt')
    await waitFor({ text: /From the emulator\s*/ })
    await posture(180)
    await waitFor({ text: /From the emulator\s*/ })
    await shot('file-preview')
    scenarios.push('Reopen the file from Recent files and verify its contents after unfolding')
    await tap('file-sheet-close')
    await posture(0)
    await tap('chat-attach')
    await tap('chat-attach-camera')
    const deny = { res: /.*:id\/permission_deny_button/ }
    await systemControl(deny)
    await phone.tap(deny)
    await waitFor({ text: /.*Hexbot cannot use the camera.*/ })
    await shot('camera-denied')
    scenarios.push('Handle a denied Android camera permission')
  }
  try {
    await posture(0)
    await launch()
    await visible('connection-address')
    await shot('cover-connect')
    // The emulator's virtual router reaches the host's loopback interface here.
    await fill('connection-address', `10.0.2.2:${port}`)
    await aboveKeyboard('connection-address')
    await shell('input keyevent ENTER')
    await visible('connection-code', { focused: true })
    await fill('connection-code', code)
    await shell('input keyevent ENTER')
    await visible('connect-setup', { enabled: true })
    await tap('connect-setup-done')
    await visible('bot-row-owl')
    const client = (await rpc('hexbot.devices.list')).devices.find(d => d.platform === 'android')
    assert(client, 'Pairing must register an Android client')
    await tap('home-notifications-dismiss')
    await shot('cover-home')
    if (process.argv.includes('--actions')) {
      const { testActions } = await import('./fold8-actions.mjs')
      await testActions({
        phone,
        pkg,
        rpc,
        workspace,
        room,
        shell,
        tap,
        fill,
        visible,
        waitFor,
        aboveKeyboard,
        hideKeyboard,
        posture,
        shot,
        scenarios,
        userPrompts
      })
    } else {
      await continuity()
    }
    await rpc('hexbot.devices.revoke', { id: client.id })
    await visible('connection-address')
    await shot('revoked')
    const report = {
      passed: true,
      android: await shell('getprop ro.build.version.release'),
      abi,
      pageSize,
      density: await shell('wm density'),
      scenarios,
      captures
    }
    await writeFile(path.join(artifacts, 'fold8.json'), JSON.stringify(report, null, 2) + '\n')
    console.log('Fold8 Android smoke passed', artifacts)
  } catch (error) {
    await shot('failure').catch(() => {})
    throw error
  } finally {
    await shell('am force-stop com.microsoft.playwright.androiddriver').catch(() => {})
    await Promise.all(devices.map(device => device.close()))
  }
}
