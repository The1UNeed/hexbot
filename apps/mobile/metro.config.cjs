const { getDefaultConfig } = require('expo/metro-config')
const config = getDefaultConfig(__dirname)
// Metro's cache is shared by every checkout, but Expo caches the path to a DOM component from this one.
config.cacheVersion = __dirname
module.exports = config
