// Adds the iOS extension that puts a bot's name, face and words into a push
// before it shows (modules/hexbot-alerts). It shares an app group with the
// app: the faces, and the key only this phone has.
const fs = require('node:fs')
const path = require('node:path')
const { withDangerousMod, withEntitlementsPlist, withInfoPlist, withPlugins, withXcodeProject } = require('expo/config-plugins')

const NAME = 'HexbotAlertsExtension'
const GROUP = 'group.app.hexbot.mobile'
const entitlements = { 'com.apple.security.application-groups': [GROUP] }
const SOURCES = {
  'BotAlert.swift': '../modules/hexbot-alerts/ios/BotAlert.swift',
  'NotificationService.swift': '../modules/hexbot-alerts/extension/NotificationService.swift'
}

const plist = body => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${body}</dict></plist>
`
const INFO = plist(`
  <key>CFBundleDisplayName</key><string>Hexbot</string>
  <key>CFBundleExecutable</key><string>$(EXECUTABLE_NAME)</string>
  <key>CFBundleIdentifier</key><string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
  <key>CFBundleName</key><string>$(PRODUCT_NAME)</string>
  <key>CFBundlePackageType</key><string>XPC!</string>
  <key>CFBundleShortVersionString</key><string>$(MARKETING_VERSION)</string>
  <key>CFBundleVersion</key><string>$(CURRENT_PROJECT_VERSION)</string>
  <key>NSExtension</key><dict>
    <key>NSExtensionPointIdentifier</key><string>com.apple.usernotifications.service</string>
    <key>NSExtensionPrincipalClass</key><string>$(PRODUCT_MODULE_NAME).NotificationService</string>
  </dict>
`)
const ENTITLEMENTS = plist(`
  <key>com.apple.security.application-groups</key><array><string>${GROUP}</string></array>
`)

const withFiles = config =>
  withDangerousMod(config, ['ios', config => {
    const dir = path.join(config.modRequest.platformProjectRoot, NAME)
    fs.mkdirSync(dir, { recursive: true })
    for (const [name, from] of Object.entries(SOURCES)) fs.copyFileSync(path.resolve(__dirname, from), path.join(dir, name))
    fs.writeFileSync(path.join(dir, 'Info.plist'), INFO)
    fs.writeFileSync(path.join(dir, `${NAME}.entitlements`), ENTITLEMENTS)
    return config
  }])

const withTarget = config =>
  withXcodeProject(config, config => {
    const project = config.modResults
    // Prebuild without --clean runs over a project that has it already.
    if (project.pbxTargetByName(NAME)) return config
    const bundle = `${config.ios.bundleIdentifier}.alerts`
    // Without these sections the xcode package cannot link one target to another.
    project.hash.project.objects.PBXTargetDependency ??= {}
    project.hash.project.objects.PBXContainerItemProxy ??= {}
    const target = project.addTarget(NAME, 'app_extension', NAME, bundle)
    const group = project.addPbxGroup([...Object.keys(SOURCES), 'Info.plist', `${NAME}.entitlements`], NAME, NAME)
    project.addToPbxGroup(group.uuid, project.getFirstProject().firstProject.mainGroup)
    project.addBuildPhase(Object.keys(SOURCES), 'PBXSourcesBuildPhase', 'Sources', target.uuid)
    project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', target.uuid)

    const configurations = project.pbxXCBuildConfigurationSection()
    const list = project.pbxXCConfigurationList()[target.pbxNativeTarget.buildConfigurationList]
    for (const { value } of list.buildConfigurations)
      Object.assign(configurations[value].buildSettings, {
        APPLICATION_EXTENSION_API_ONLY: 'YES',
        CODE_SIGN_ENTITLEMENTS: `${NAME}/${NAME}.entitlements`,
        CODE_SIGN_STYLE: 'Automatic',
        // Apple refuses an extension whose versions differ from its app's.
        CURRENT_PROJECT_VERSION: config.ios.buildNumber ?? '1',
        GENERATE_INFOPLIST_FILE: 'NO',
        INFOPLIST_FILE: `${NAME}/Info.plist`,
        IPHONEOS_DEPLOYMENT_TARGET: '16.4',
        MARKETING_VERSION: config.version,
        PRODUCT_BUNDLE_IDENTIFIER: `"${bundle}"`,
        SWIFT_VERSION: '5.0',
        TARGETED_DEVICE_FAMILY: '"1,2"'
      })
    return config
  })

module.exports = config => {
  // EAS signs each target with its own profile, and finds this one here.
  const eas = ((config.extra ??= {}).eas ??= {})
  eas.build = {
    experimental: {
      ios: {
        appExtensions: [{ targetName: NAME, bundleIdentifier: `${config.ios.bundleIdentifier}.alerts`, entitlements }]
      }
    }
  }
  return withPlugins(config, [
    [withEntitlementsPlist, config => {
      Object.assign(config.modResults, entitlements, { 'com.apple.developer.usernotifications.communication': true })
      return config
    }],
    [withInfoPlist, config => {
      config.modResults.NSUserActivityTypes = [...new Set([...(config.modResults.NSUserActivityTypes ?? []), 'INSendMessageIntent'])]
      return config
    }],
    withFiles,
    withTarget
  ])
}
