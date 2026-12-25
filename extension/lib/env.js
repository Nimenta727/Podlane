'use strict'
/** VS Code runs Electron as Node; programs started from it must not inherit that. */
function cleanEnv(env = process.env) {
  const out = {}
  for (const [key, value] of Object.entries(env)) {
    if (!/^(ELECTRON_|VSCODE_|ORCA_|ORCAD_|NODE_OPTIONS$|CLAUDECODE$|GIT_(DIR|WORK_TREE|INDEX_FILE)$)/i.test(key)) out[key] = value
  }
  return out
}
module.exports = { cleanEnv }
