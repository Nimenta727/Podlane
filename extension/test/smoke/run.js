'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { runTests } = require('@vscode/test-electron')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osb-'))
fs.writeFileSync(path.join(dir, 'main.c'), `#include <stdio.h>

int total(int n) {
    int sum = 0;
    int i;
    for (i = 1; i <= n; i++) {
        sum += i;
    }
    return sum;
}

int main(void) {
    int unused;
    printf("%d\\n", total(10));
    return 0;
}
`)
// Orca takes repositories as projects.
for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'x']]) execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { cwd: dir })
runTests({
  version: process.argv[2] || 'stable',
  // A VS Code that is already here, instead of a download.
  vscodeExecutablePath: process.env.SMOKE_VSCODE,
  extensionDevelopmentPath: path.join(__dirname, '..', '..'),
  extensionTestsPath: __dirname,
  extensionTestsEnv: { PODLANE_RUNTIME: path.join(__dirname, '..', '..', 'runtime'), PODLANE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'osb-home-')), SMOKE_SHOT: path.join(process.cwd(), 'screen.png') },
  launchArgs: [dir, '--disable-extensions', '--disable-workspace-trust']
}).catch((error) => {
  console.error(error)
  process.exit(1)
})
