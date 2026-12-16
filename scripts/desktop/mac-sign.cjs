const { join, resolve } = require('node:path')

// Keep Node's Intel V8 exception, and the daemon's for Voice's downloaded
// engines, out of Electron and the client-only edition.
exports.default = async function sign(options, packager) {
  const optionsForFile = options.optionsForFile
  const native = join(options.app, 'Contents/Resources/hexbot-native')
  const own = {
    [join(native, 'node')]: 'entitlements.node.plist',
    [join(native, 'hexbot-core')]: 'entitlements.core.plist'
  }
  await packager.doSign({
    ...options,
    optionsForFile: file => ({
      ...optionsForFile(file),
      ...(own[file] ? { entitlements: resolve(__dirname, '../../apps/desktop', own[file]) } : {}),
      // Computer Use has its own grants and needs none of Electron's entitlements.
      ...(/\/Hexbot Computer Use\.app(?:\/|$)/.test(file) ? { entitlements: [] } : {})
    })
  }, { ...packager.platformSpecificBuildOptions, sign: null }, { name: options.identity })
}
