// electron-builder afterPack hook.
//
// When no Developer ID identity is configured (CSC_LINK / CSC_NAME unset),
// electron-builder skips signing entirely. On Apple Silicon an unsigned
// Mach-O is killed by the kernel at launch, so ad-hoc sign the bundle. Signed
// builds (identity present) are left to electron-builder's own signing and
// notarization.
const { flipFuses, FuseVersion, FuseV1Options: Fuse } = require('@electron/fuses')
const { execFileSync } = require('node:child_process')
const { join } = require('node:path')
const { writeFileSync } = require('node:fs')

exports.default = async function afterPack(context) {
  if (context.electronPlatformName === 'win32') {
    // Ship ownership in the NSIS payload. A killed outer installer must not
    // strand a successfully installed app before it can write its receipt.
    writeFileSync(join(context.appOutDir, '.hexbot-app.json'), JSON.stringify({ appId: context.packager.appInfo.id }))
    return
  }
  if (context.electronPlatformName !== 'darwin') return
  const appPath = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  // Full already carries the helper inside its native runtime. Client has
  // no runtime, but needs the same helper to share this Mac with a daemon.
  if (process.env.HEXBOT_EDITION === 'client') {
    execFileSync('sh', [join(__dirname, '../../../backend/hexbot-core/assets/build-computer-use.sh'),
      join(appPath, 'Contents/Resources'), process.env.HEXBOT_BUILD_ARCH || process.arch])
  }
  // The helper trusts this signed app as its parent. Disable alternate
  // ways to supply main-process code before either kind of signing.
  await flipFuses(appPath, {
    version: FuseVersion.V1,
    [Fuse.RunAsNode]: false,
    [Fuse.EnableNodeOptionsEnvironmentVariable]: false,
    [Fuse.EnableNodeCliInspectArguments]: false,
    [Fuse.EnableEmbeddedAsarIntegrityValidation]: true,
    [Fuse.OnlyLoadAppFromAsar]: true
  })
  if (process.env.CSC_LINK || process.env.CSC_NAME) return
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' })
  console.log(`  • ad-hoc signed ${appPath}`)
}
