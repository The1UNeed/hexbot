/** The browser needs a new tab during the click, before the daemon answers.
 * Native clients open the result in an isolated desktop window or the phone browser. */
export async function openAppLink(
  request: () => Promise<{ origin: string | undefined; path: string }>,
  open?: (url: string) => Promise<unknown>,
  raw = false
): Promise<void> {
  const tab = open ? null : window.open('about:blank', '_blank')

  if (!open && !tab) {
    throw new Error('Allow pop-ups to open this app.')
  }

  if (tab) {
    tab.opener = null
  }

  try {
    const { origin, path } = await request()
    const pattern = raw ? /^\/api\/app-tunnel\/[a-f0-9]{32}$/ : /^\/hexbot\/apps\/[a-f0-9]{32}\/$/

    if (!origin || !/^https?:\/\//.test(origin) || !pattern.test(path)) {
      throw new Error('Invalid app link.')
    }

    const url = new URL(path, origin).href

    if (open) {
      await open(url)
    } else {
      tab?.location.replace(url)
    }
  } catch (error) {
    tab?.close()
    throw error
  }
}
