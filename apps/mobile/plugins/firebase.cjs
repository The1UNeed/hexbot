// Android notifications need Firebase's google-services.json. Without it the
// app still builds from source and runs, with no alerts while it is closed.
const fs = require('node:fs')
const path = require('node:path')

module.exports = config => {
  if (fs.existsSync(path.resolve(__dirname, '../google-services.json')))
    config.android = { ...config.android, googleServicesFile: './google-services.json' }
  return config
}
