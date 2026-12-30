declare const jsdom: { reconfigure: (options: { url: string }) => void }

/** Opens the page at another host, as a browser on another computer does. */
export function servePageFrom(host: string) {
  jsdom.reconfigure({ url: `http://${host}/` })
}

/** Where every test starts: the daemon's own computer. */
export const servePageHere = () => servePageFrom('localhost:3000')
