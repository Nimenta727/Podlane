// Builds the interface and the server from the source in orca/ into dist/runtime. Needs Node 24 and pnpm;
// on Windows also Visual Studio with C++, and Rust. Usage: node scripts/build.mjs [web] [server]
import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const orca = path.join(root, 'orca')
// Outside orca/: a server inside it would load unpatched modules from orca/node_modules.
const out = path.join(root, 'dist', 'runtime')
const parts = process.argv.slice(2)
const wants = (part) => !parts.length || parts.includes(part)

if (!process.version.startsWith('v24.')) throw new Error(`Orca is built with Node 24, this is ${process.version}`)

/** Orca's scripts call the C++ compiler by name, which only works inside Visual Studio's own environment. */
function compilerEnv() {
  if (process.platform !== 'win32') return process.env
  const where = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  const home = execFileSync(where, ['-latest', '-products', '*', '-property', 'installationPath'], { encoding: 'utf8' }).trim()
  const setup = path.join(home, 'VC', 'Auxiliary', 'Build', process.arch === 'arm64' ? 'vcvarsarm64.bat' : 'vcvars64.bat')
  if (!home || !existsSync(setup)) throw new Error('Visual Studio with C++ is needed to build the terminal modules')
  const text = execFileSync('cmd.exe', ['/d', '/s', '/c', `""${setup}" >nul && set"`], { encoding: 'utf8', windowsVerbatimArguments: true })
  const env = Object.fromEntries(text.split(/\r?\n/).filter((l) => /^[^=]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path')
  env[key] = [path.dirname(process.execPath), env[key]].join(path.delimiter)
  return env
}

const run = (args, env = process.env) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ...args], { cwd: orca, env, stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${args[0]} ended with ${code}`))))
  })

async function web() {
  await run(['config/scripts/web-build/execution/run-vite-web-build.mjs', '--logLevel', 'warn'])
  rmSync(path.join(out, 'web'), { recursive: true, force: true })
  cpSync(path.join(orca, 'out', 'web'), path.join(out, 'web'), { recursive: true })
}

async function server() {
  const env = compilerEnv()
  const reader = path.join(orca, '.build', 'windows-process-tree', process.arch, 'windows-process-tree.node')
  if (process.platform === 'win32' && !existsSync(reader)) await run(['config/scripts/native-build/windows/build-windows-process-tree-addon.mjs', `--arch=${process.arch}`], env)
  await run(['config/scripts/orcad-distribution/prebuilds/build-orcad-node.mjs', '--out-dir', path.join(out, 'orcad')], env)
}

mkdirSync(out, { recursive: true })
await run(['config/scripts/workspace-package-build/build-workspace-packages.mjs'])
await Promise.all([wants('web') && web(), wants('server') && server()])
console.log(`built ${out}`)
