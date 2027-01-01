// Additional native workflows. Each run owns its daemon, bots and Android app data.
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from '@playwright/test'

export async function testActions({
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
}) {
  const step = async (name, run) => {
    console.log('Testing', name)
    await run()
    scenarios.push(name)
  }
  const press = async res => {
    await visible(res)
    // The transcript can still be settling on a search result.
    const menu = res.startsWith('chat-message-') ? 'message-menu' : 'row-menu'
    await expect(async () => {
      if (await element(menu)) return
      await phone.longTap({ pkg, res })
      await expect(async () => phone.wait({ pkg, res: menu })).toPass({ timeout: 2500 })
    }).toPass({ timeout: 10000 })
  }
  const element = async res => {
    try {
      return await phone.info({ pkg, res })
    } catch (error) {
      // Playwright's Android driver tries to read getClassName() on a missing node.
      if (
        /androidDevice.info: java.lang.NullPointerException: .*UiObject2.getClassName/.test(
          String(error)
        )
      )
        return null
      throw error
    }
  }
  const gone = res =>
    expect(async () => expect(await element(res)).toBeNull()).toPass({ timeout: 10000 })
  const back = () => shell('input keyevent BACK')
  const close = () => tap('management-sheet-close')
  const save = () => tap('management-sheet-action')
  const send = async message => {
    await fill('chat-input', message)
    await tap('chat-send')
  }
  const owl = async () => (await rpc('hexbot.bots.get', { name: 'owl' })).bot

  const groups = { chats, media, settings, organize, profile, addons }
  const selected = process.env.FOLD8_GROUP
  if (selected) assert(Object.hasOwn(groups, selected), 'Unknown Fold8 group')
  for (const [key, test] of Object.entries(groups)) {
    if (!selected || selected === key) await test()
  }
  async function chats() {
    await step('Pin, rename across displays and unpin', async () => {
      await press('bot-row-owl')
      await tap('row-menu-pin')
      await visible('pinned-bot-owl')
      await posture(180)
      await press('pinned-bot-owl')
      await tap('row-menu-rename')
      await fill('rename-name', 'Night Owl')
      await posture(0)
      await aboveKeyboard('rename-name')
      await shot('rename')
      await hideKeyboard()
      await tap('rename-sheet-action')
      await expect.poll(async () => (await owl()).display_name).toBe('Night Owl')
      await press('pinned-bot-owl')
      await tap('row-menu-pin')
      await visible('bot-row-owl')
      await expect.poll(async () => (await owl()).pinned_at).toBeNull()
    })

    await step('Global search opens the matching conversation after unfolding', async () => {
      await fill('home-search', 'Inbox update 119')
      await visible('found-message-0')
      await posture(180)
      await tap('found-message-0')
      await visible('chat-message-fern-119')
      await hideKeyboard()
    })
    const bubble = 'chat-message-fern-120'
    await step('React, remove the reaction and select text', async () => {
      await press(bubble)
      await tap('message-react-👍')
      await visible('chat-reactions-fern-120')
      await press(bubble)
      await tap('message-react-👍')
      await gone('chat-reactions-fern-120')
      await press(bubble)
      await tap('message-menu-select-text')
      await visible('select-text-body')
      await tap('select-text-close')
    })
    await step('Reply and remove a quote without losing the draft', async () => {
      await press(bubble)
      await tap('message-menu-reply')
      await visible('chat-quote-chip')
      await fill('chat-input', 'Check this')
      await posture(0)
      await aboveKeyboard('chat-input')
      await visible('chat-quote-chip')
      await shot('quoted-reply')
      await tap('chat-quote-remove')
      await gone('chat-quote-chip')
      await visible('chat-input', { text: 'Check this' })
      await hideKeyboard()
      await tap('chat-bar-back')
      await visible('home-screen')
      if (await element('home-search-clear')) await tap('home-search-clear')
      await hideKeyboard()
    })
    await posture(180)
    await tap('bot-row-owl')
    await step('Single and multiple choice questions across a fold', async () => {
      await send('Ask two questions')
      await visible('question-choice-Morning')
      await tap('question-choice-Morning')
      await tap('question-sheet-action')
      await tap('question-choice-One')
      await posture(0)
      await tap('question-choice-Two')
      await shot('questions')
      await tap('question-sheet-action')
      await waitFor({ text: 'Questions answered on mobile.' })
      assert.match(userPrompts().at(-1), /One.*Two/)
      await hideKeyboard()
    })
    await step('Write a note, then approve a protected write exactly once', async () => {
      await send('Write an ordinary note')
      await waitFor({ text: 'Your ordinary note is ready.' })
      assert.equal(await readFile(path.join(workspace, 'mobile-approval.txt'), 'utf8'), 'ordinary')
      await send('Ask for approval')
      const once = /^approval-.*-once$/
      await visible(once)
      const file = path.join(workspace, 'approval/AGENTS.md')
      await assert.rejects(access(file), { code: 'ENOENT' })
      await posture(180)
      await visible(once, { enabled: true })
      await shot('approval')
      await tap(once)
      await waitFor({ text: 'The mobile approval reached Pi.' })
      assert.equal(await readFile(file, 'utf8'), 'approved')
      await hideKeyboard()
    })
    await step('Expand and dismiss a bot visual', async () => {
      await send('Show a visual')
      await waitFor({ text: 'The mobile visual is ready.' })
      await hideKeyboard()
      await tap('visual-expand')
      await visible('visual-sheet-close')
      await posture(0)
      await shot('visual')
      await tap('visual-sheet-close')
      await visible('chat-input')
    })
    await tap('chat-bar-back')
    await visible('home-screen')
  }
  // UI Automator also reports clipped rows. Slide the scrollable content, not
  // the header, until the centre of the requested row is in the usable area.
  async function seek(res, direction = 1, container = 'management-sheet') {
    await visible(container)
    const { bounds: b } = await phone.info({ pkg, res: container })
    const swipe = async down => {
      const from = Math.round(b.y + b.height * 0.83)
      const to = Math.round(b.y + b.height * 0.38)
      const x = Math.round(b.x + b.width / 2)
      await shell(`input swipe ${x} ${down ? from : to} ${x} ${down ? to : from} 400`)
    }
    for (let i = 0; i < 10; i++) {
      const row = await element(res)
      if (row) {
        const centre = row.bounds.y + row.bounds.height / 2
        if (centre > b.y + 175 && centre < b.y + b.height - 36 && row.bounds.height >= 52) return
        direction = centre > b.y + b.height / 2 ? 1 : -1
      }
      await swipe(direction > 0)
    }
    assert.fail(`Cannot scroll to ${res} in ${container}`)
  }
  async function choose(res, direction, container) {
    await seek(res, direction, container)
    await tap(res)
  }
  async function profile() {
    await posture(180)
    await tap('bot-row-owl')
    await tap('chat-settings')
    await visible('field-title')
    await step('Change model and reasoning with the picker open through rotation', async () => {
      await choose('manage-models')
      const live = 'manage-models-menu-model-lmstudio-mobile-live'
      await visible(live)
      await tap('manage-models-menu-level-high')
      await posture(0)
      await posture(0, 1)
      await visible(live)
      await shot('model-landscape')
      await tap(live)
      await visible('manage-models-menu-no-thinking')
      await tap('manage-models-menu-model-lmstudio-mobile-test')
      await tap('manage-models-menu-level-high')
      await back()
      await posture(0)
      await save()
      await visible('chat-input')
      await expect.poll(async () => (await owl()).reasoning_effort).toBe('high')
    })
    await tap('chat-settings')
    await step('Choose a new face and verify its saved PNG', async () => {
      await tap('action-change-face')
      await visible('face-stage')
      await choose('face-picker-shape-star')
      await choose('face-picker-color-yellow')
      await expect.poll(async () => (await owl()).face).toEqual({ shape: 'star', color: 'yellow' })
      await expect.poll(async () => (await owl()).avatar?.mime).toBe('image/png')
      await shot('face-picker')
      await tap('management-sheet-back')
    })
    await step('Save a soul and private memory while preserving a pending role edit', async () => {
      await visible('field-title')
      await fill('field-title', 'Travel planner')
      await hideKeyboard()
      const soul = 'You are Owl. Keep the itinerary short.'
      const memory = 'The user prefers jasmine tea.'
      for (const [key, body] of [
        ['soul', soul],
        ['memory', memory]
      ]) {
        await choose('fingerprint-' + key)
        await tap('document-mode-edit')
        await fill('document-source', body)
        await posture(key === 'soul' ? 180 : 0)
        await visible('document-source', { text: body })
        await hideKeyboard()
        await shot('edit-' + key)
        await save()
        await visible('field-title', { text: 'Travel planner' })
      }
      assert.equal((await owl()).persona, soul)
      const read = async bot => (await rpc('hexbot.memory.bot.get', { bot })).memory_md
      assert.equal(await read('owl'), memory)
      assert.equal(await read('fox'), '')
      await save()
      await expect.poll(async () => (await owl()).title).toBe('Travel planner')
    })
    await step('Inspect tools and run the heartbeat checklist', async () => {
      await tap('chat-settings')
      await visible('field-title')
      await choose('manage-tools')
      await visible('tool-files-row')
      await tap('management-sheet-back')
      await visible('field-title')
      await choose('manage-heartbeat')
      await fill('field-text', '- Is flight BA 286 on Friday delayed?')
      await hideKeyboard()
      await save()
      await visible('field-title')
      await choose('manage-heartbeat')
      await choose('action-run-now')
      await waitFor({ text: /.*Told them BA 286 is late.*/ })
      await shot('heartbeat')
      await tap('management-sheet-back')
      await close()
      await waitFor({ text: 'Flight BA 286 is two hours late.' })
    })
    await tap('chat-bar-back')
    await visible('home-screen')
  }
  async function library() {
    // The floating dock may cover the final row of a long list.
    await visible('home-screen')
    await shell('input swipe 620 1430 620 620 350')
    await tap('home-library')
    await visible('library-jobs')
  }
  async function organize() {
    await posture(0)
    await step('Create, reschedule, pause and resume a job', async () => {
      await library()
      await tap('library-jobs')
      await tap('manage-job-create')
      await fill('field-name', 'Morning brief')
      await hideKeyboard()
      await fill('field-bot', 'owl')
      await hideKeyboard()
      await fill('field-prompt', 'Write a short briefing')
      await hideKeyboard()
      await save()
      const jobs = async () =>
        (await rpc('hexbot.jobs.list', { bot: 'owl', include_disabled: true })).jobs
      await expect.poll(jobs).toHaveLength(1)
      const [job] = await jobs()
      assert.equal(job.name, 'Morning brief')
      await tap('job-' + job.id)
      await fill('field-schedule', 'in 30m')
      await hideKeyboard()
      await save()
      await expect.poll(async () => (await jobs())[0].schedule.display).toBe('in 30m')
      await tap('job-' + job.id)
      await fill('field-name', 'Mobile brief')
      await hideKeyboard()
      await save()
      await expect.poll(async () => (await jobs())[0].name).toBe('Mobile brief')
      assert.equal((await jobs())[0].schedule.display, 'in 30m')
      await tap('job-' + job.id)
      await choose('action-pause-job')
      await expect.poll(async () => (await jobs())[0].enabled).toBe(false)
      await choose('action-resume-job')
      await expect.poll(async () => (await jobs())[0].enabled).toBe(true)
      await shot('job-resumed')
      await back()
      await visible('management-sheet-close')
      await close()
      await tap('library-bar-back')
    })
    await step('Archive and restore a room through All rooms', async () => {
      await tap('room-row-' + room.id)
      await tap('chat-settings')
      await visible('main-bot-owl')
      await choose('action-archive-room')
      await visible('home-screen')
      await gone('room-row-' + room.id)
      await library()
      await tap('library-rooms')
      await tap('managed-room-' + room.id)
      await choose('action-restore-room')
      await tap('library-bar-back')
      await visible('room-row-' + room.id)
    })
    await step('Create a room, change membership and choose its main bot', async () => {
      await tap('home-new')
      await tap('home-new-room')
      await fill('field-name', 'Fold plans')
      await hideKeyboard()
      await tap('member-owl')
      await tap('member-fox')
      await tap('main-bot-owl')
      await visible('main-bot-owl-selected')
      await posture(180)
      await shot('new-room')
      await save()
      await visible('chat-title', { desc: 'Fold plans' })
      await tap('chat-settings')
      await visible('main-bot-owl-selected')
      await choose('member-fox')
      await gone('main-bot-fox')
      await choose('member-fox')
      await visible('main-bot-fox')
      await close()
      await tap('chat-bar-back')
    })
    await step('Create a bot, reject an inexact confirmation and delete the test bot', async () => {
      await posture(0)
      await tap('home-new')
      await tap('home-new-bot')
      await tap('action-shuffle-face')
      await choose('field-name')
      await fill('field-name', 'robin')
      await hideKeyboard()
      await fill('field-display_name', 'Robin Red')
      await hideKeyboard()
      await save()
      await visible('chat-input')
      await tap('chat-settings')
      await visible('field-title')
      await choose('action-delete-bot')
      await fill('field-confirm-bot-name', 'robin red')
      await hideKeyboard()
      await visible('confirm-delete-bot', { enabled: false })
      await fill('field-confirm-bot-name', 'Robin Red')
      await hideKeyboard()
      await shot('delete-test-bot')
      await tap('confirm-delete-bot')
      await visible('home-screen')
      await expect
        .poll(async () => (await rpc('hexbot.bots.list')).bots.map(b => b.name))
        .not.toContain('robin')
    })
  }
  async function settings() {
    await posture(0)
    await tap('home-settings')
    const panel = async (area, control) => {
      await choose('daemon-' + area, 1, 'settings-list')
      await visible('management-sheet')
      await visible(control)
    }
    await step('Open the daemon switcher and return to settings', async () => {
      await tap('daemon-current')
      await visible('daemon-switcher')
      await tap('daemon-switcher-close')
      await visible('settings-list')
    })
    await step('Review providers and change usage views', async () => {
      await panel('providers', 'default-model')
      await close()
      await panel('usage', 'usage-range')
      await choose('usage-metric-tokens')
      await choose('usage-split-model')
      await shot('usage-models')
      await choose('usage-metric-cost', -1)
      await choose('usage-split-bot')
      await close()
    })
    await step(
      'Search plugins, verify account controls and return to installed plugins',
      async () => {
        await panel('plugins', 'plugin-pages-discover')
        await tap('plugin-pages-discover')
        await fill('plugin-search', 'Outlook')
        await hideKeyboard()
        await tap('plugin-connector:outlook')
        await choose('manage-connector')
        await choose('account-microsoft-sign-in')
        await visible('account-code')
        await choose('action-stop-signing-in')
        await gone('account-code')
        await tap('management-sheet-back')
        await tap('management-sheet-back')
        await tap('plugin-pages-mine')
        await shot('plugins')
        await close()
      }
    )
    await step(
      'Inspect the vault, device list, device search and Hex Connect settings',
      async () => {
        await panel('vault', 'manage-vault-add')
        await tap('manage-vault-add')
        await visible('management-sheet-back')
        await tap('management-sheet-back')
        await close()
        await panel('computer', 'devices-view-list')
        await tap('devices-view-list')
        await fill('devices-search', 'Hexbot on linux')
        await hideKeyboard()
        await choose('device-device:laptop')
        await tap('device-tabs-connection')
        await shot('device-connection')
        await tap('management-sheet-back')
        await tap('devices-view-map')
        await close()
        await panel('connect', 'connect-state')
        await visible('connect-setup', { enabled: true })
        await close()
      }
    )
    await step('Save About you, reopen it and inspect approval settings', async () => {
      await panel('daemon-memory', 'manage-about')
      await tap('manage-about')
      const about = 'I prefer short travel updates.'
      await fill('field-text', about)
      await hideKeyboard()
      await save()
      await visible('manage-about')
      await close()
      await panel('daemon-memory', 'manage-about')
      await tap('manage-about')
      await visible('field-text', { text: about })
      await tap('management-sheet-back')
      await close()
      await panel('approvals', 'default-model')
      await close()
    })
    await step('Preview a notification sound and verify the saved choice', async () => {
      await panel('notifications', 'notification-sound-message')
      await tap('notification-sound-message')
      await tap('notification-choice-4')
      await tap('notification-sounds-action')
      await visible('notification-sound-message', { desc: /.*Ripple.*/ })
      await close()
      await panel('notifications', 'notification-sound-message')
      await visible('notification-sound-message', { desc: /.*Ripple.*/ })
      await shot('notification-sounds')
      await close()
    })
    await step('Inspect updates, privacy, licenses and bot activity', async () => {
      await panel('updates', 'update-version')
      await close()
      await panel('privacy', 'settings-usage-docs')
      await close()
      await panel('licenses', 'licenses')
      await tap('license-Apache-2.0')
      await shot('license')
      await close()
      await choose('daemon-activity', 1, 'settings-list')
      await waitFor({ text: 'Bot activity' })
      await close()
    })
    await step('Enable and disable the experimental plugin table', async () => {
      const toggle = 'experimental-plugins-table'
      await panel('experimental', toggle)
      await tap(toggle)
      await visible(toggle, { checked: true })
      await tap(toggle)
      await visible(toggle, { checked: false })
      await close()
    })
    await tap('settings-bar-back')
    await visible('home-screen')
  }
  async function media() {
    await posture(0)
    await tap('bot-row-owl')
    const systemTap = async selector => {
      await expect(async () => phone.wait(selector)).toPass({ timeout: 12000 })
      await phone.tap(selector)
    }
    const remove = /^chat-attachment-remove-.*/
    await step(
      'Grant camera access, take a virtual photo and remove it after unfolding',
      async () => {
        await fill('chat-input', 'Keep my draft')
        await hideKeyboard()
        await tap('chat-attach')
        await tap('chat-attach-camera')
        await systemTap({ res: /.*:id\/permission_allow_foreground_only_button/ })
        const camera = { pkg: 'com.android.camera2' }
        const shutter = { ...camera, res: /.*:id\/shutter_button/ }
        await systemTap(shutter)
        await systemTap({ ...camera, res: /.*:id\/done_button/ })
        await visible(remove)
        await posture(180)
        await visible('chat-input', { text: 'Keep my draft' })
        await shot('camera-photo')
        await tap(remove)
        await gone(remove)
      }
    )
    await step('Cancel video capture and return to the same draft', async () => {
      await tap('chat-attach')
      await tap('chat-attach-video')
      await expect
        .poll(() => shell('dumpsys window displays | grep mCurrentFocus'))
        .toContain('com.android.camera2')
      await back()
      await visible('chat-input', { text: 'Keep my draft' })
      await gone(remove)
    })
    await step('Select a screenshot in Android Photos and send it after folding', async () => {
      const display = await shell("dumpsys display | grep 'DisplayDeviceInfo{' | grep 'state ON'")
      const [, id] = display.match(/uniqueId="local:(\d+)"/)
      const file = '/sdcard/Pictures/Screenshots/fold-check.png'
      await shell(
        `mkdir -p /sdcard/Pictures/Screenshots; screencap -d ${id} -p ${file}; am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://${file}`
      )
      await tap('chat-attach')
      await tap('chat-attach-screenshot')
      await systemTap({ desc: /Photo taken on .*/ })
      await systemTap({ text: 'Done' })
      await visible(remove)
      await posture(0)
      await visible('chat-input', { text: 'Keep my draft' })
      await fill('chat-input', 'Read the attachment')
      await tap('chat-send')
      await waitFor({ text: 'The mobile attachment reached Pi.' })
      await gone(remove)
      await shot('sent-photo')
    })
    await hideKeyboard()
    await tap('chat-bar-back')
    await visible('home-screen')
    await posture(0)
  }
  async function addons() {
    await posture(0)
    await tap('home-settings')
    await choose('daemon-plugins', 1, 'settings-list')
    await step('Turn PDF access off and back on for one bot', async () => {
      const enabled = async () =>
        (await rpc('hexbot.plugins.list')).skills.find(p => p.id === 'pdf').bots.includes('owl')
      assert.equal(await enabled(), true)
      await fill('plugin-search', 'pdf')
      await hideKeyboard()
      await tap('plugin-skill:pdf')
      await choose('plugin-bot-owl')
      await expect.poll(enabled).toBe(false)
      await choose('plugin-bot-owl')
      await expect.poll(enabled).toBe(true)
      await tap('management-sheet-back')
      await close()
    })
    await step(
      'Install Voice and inspect server and cloud choices without starting transcription',
      async () => {
        await tap('daemon-plugins')
        await visible('plugin-search')
        await phone.fill({ pkg, res: 'plugin-search' }, '')
        await hideKeyboard()
        await choose('plugin-voice-install')
        await expect.poll(async () => (await rpc('hexbot.voice.status')).installed).toBe(true)
        await close()
        await choose('daemon-voice', 1, 'settings-list')
        await tap('voice-kind-server')
        await visible('voice-use-server')
        await tap('voice-kind-cloud')
        await tap('voice-service-openai')
        await visible('voice-use-openai')
        await visible('voice-in-use', { desc: /.*Voice is off.*/ })
        await shot('voice-settings')
        await close()
      }
    )
    await step('Find a plugin collection and create a skill across displays', async () => {
      await choose('daemon-plugins', -1, 'settings-list')
      await tap('plugin-pages-discover')
      await fill('plugin-search', 'babysit-pr')
      await hideKeyboard()
      await tap('market-collection-tstack')
      await waitFor({ text: /.*1 of 10 skills selected.*/ })
      await tap('management-sheet-back')
      await close()
      await tap('daemon-plugins')
      await tap('plugin-pages-discover')
      await visible('plugin-search')
      await phone.fill({ pkg, res: 'plugin-search' }, '')
      await hideKeyboard()
      await choose('manage-skill-create')
      await fill('field-name', 'mobile-update')
      await hideKeyboard()
      await fill('field-description', 'Send brief updates from your phone')
      await hideKeyboard()
      await fill('field-instructions', 'Send a short update when the work is ready.')
      await posture(180)
      await visible('field-instructions', { text: 'Send a short update when the work is ready.' })
      await hideKeyboard()
      await visible('field-name', { text: 'mobile-update' })
      await shot('skill-editor')
      await save()
      await expect
        .poll(async () =>
          (await rpc('hexbot.skills.list')).skills.some(s => s.name === 'mobile-update')
        )
        .toBe(true)
      await close()
    })
    await tap('settings-bar-back')
    await visible('home-screen')
    await posture(0)
  }
}
