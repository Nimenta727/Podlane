'use strict'
// VS Code runs this after the extension is removed: ends anything still running. The person's data stays.
const fs = require('fs')
const os = require('os')
const path = require('path')
const home = path.join(os.homedir(), '.podlane')
try {
  if (fs.existsSync(path.join(home, 'host.json'))) fs.writeFileSync(path.join(home, 'stop'), '')
} catch {}
