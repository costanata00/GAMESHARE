// Builds bin/win32-x64/GameShareCapture.exe from native/capture.cpp:
//
//   npm run build:capture
//
// Windows only. Needs Microsoft's compiler, because the MinGW used for the
// other two helpers has no Windows Graphics Capture headers.
'use strict';
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const NEEDED = `Building GameShareCapture.exe needs Windows and the Visual Studio 2022 Build Tools:
  https://visualstudio.microsoft.com/downloads/ (under "Tools for Visual Studio")
with the workload "Desktop development with C++", which brings the compiler and the Windows SDK.`;

function findCompilerSetup() {
  const vswhere = path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (process.platform !== 'win32' || !fs.existsSync(vswhere)) return null;
  // 2022 (17.x) even next to a newer one: later compilers reject the SDK's C++/WinRT headers in C++17.
  const found = execFileSync(vswhere, ['-latest', '-version', '[17.0,18.0)', '-products', '*', '-utf8',
    '-property', 'installationPath', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64'],
  { encoding: 'utf8' }).trim();
  const setup = path.join(found, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  return found && fs.existsSync(setup) ? setup : null;
}

function main() {
  const setup = findCompilerSetup();
  if (!setup) throw new Error(NEEDED);
  const objects = fs.mkdtempSync(path.join(os.tmpdir(), 'gameshare-capture-'));
  try {
    const out = path.join(root, 'bin', 'win32-x64', 'GameShareCapture.exe');
    const compile = ['cl /nologo /std:c++17 /EHsc /O2 /MT /W4 /utf-8', `"/Fo${objects}\\\\"`, `"/Fe${out}"`,
      `"${path.join(root, 'native', 'capture.cpp')}"`,
      '/link windowsapp.lib d3d11.lib dxgi.lib dwmapi.lib user32.lib'].join(' ');
    // With this set, vcvars64.bat can't find the programs next to it.
    const env = { ...process.env };
    delete env.NoDefaultCurrentDirectoryInExePath;
    const { status } = spawnSync('cmd.exe', ['/d', '/s', '/c', `"call "${setup}" >nul && ${compile}"`],
      { stdio: 'inherit', env, windowsVerbatimArguments: true });
    if (status !== 0) throw new Error('the compiler failed (see above)');
    console.log(`${path.relative(root, out)}: ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
  } finally {
    fs.rmSync(objects, { recursive: true, force: true });
  }
}

try {
  main();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
