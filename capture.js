// GameShare — window capture (main process).
//
// GameShareCapture.exe (native/capture.cpp, Windows) captures one window and
// leaves each picture in a texture shared with this process; its stdout only
// says which one is ready. Here each picture is imported into Electron and
// handed to `deliver`, which sends it to the page. The pixels never leave the
// graphics card. The protocol is described at the top of native/capture.cpp.
'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const START_MS = 3000;    // the longest we wait for the helper's first textures
const MAX_FAILURES = 30;  // pictures in a row that didn't make it
const LEAVE_MS = 900;     // the helper cleans up and leaves by itself in 700 ms

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// The helper always comes with the code that's running (appDir), so the two are
// always the same version. Throws when there's no way to have it.
function helperPath({ appDir, dataDir, usingUpdate }) {
  const own = path.join(appDir, 'bin', 'win32-x64', 'GameShareCapture.exe');
  if (!usingUpdate) return own.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);

  // Windows can't run a program from inside the update's .asar: use a copy,
  // checked every time. It gets its name only once it's complete.
  const data = fs.readFileSync(own);
  const hash = sha256(data);
  const dir = path.join(dataDir, 'helpers');
  const copy = path.join(dir, `GameShareCapture-${hash.slice(0, 12)}.exe`);
  let good = false;
  try { good = sha256(fs.readFileSync(copy)) === hash; } catch { /* not there yet */ }
  if (!good) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(copy + '.tmp', data);
    fs.renameSync(copy + '.tmp', copy);
  }
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith('GameShareCapture-') || name === path.basename(copy)) continue;
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* still in use: next time */ }
  }
  return copy;
}

// The card Electron draws with, as the helper wants it, from app.getGPUInfo().
// A texture from another card can end up as a black picture without any error,
// so this throws rather than guess. A single card needn't be marked as active.
// (0x1414 is Microsoft's software "card".)
function graphicsCard(info) {
  const cards = ((info && info.gpuDevice) || []).filter((c) => c.vendorId !== 0x1414);
  const card = cards.find((c) => c.active) || (cards.length === 1 ? cards[0] : null);
  if (!card) throw new Error('unknown graphics card');
  return `${card.vendorId}:${card.deviceId}`;
}

// Asks Electron for that card, and remembers it. `getGPUInfo('basic')` is quick
// but never marks the active one of several cards. 'complete' does, but it can
// take a while, and nothing promises that it answers at all: a request older than
// `askAgainMs` (less than a start may take) isn't waited for by anyone new.
function cardFinder(getGPUInfo, askAgainMs = 2500) {
  let card = null;
  let asking = null; // the latest request: { since, answer }

  async function lookUp() {
    const basic = await getGPUInfo('basic');
    try { return graphicsCard(basic); } catch { /* several */ }
    return graphicsCard(await getGPUInfo('complete'));
  }

  function ask() {
    const mine = asking = { since: Date.now() };
    // Forgotten or replaced meanwhile: the answer may be out of date.
    mine.answer = lookUp().then((found) => {
      if (asking !== mine) return find();
      asking = null;
      card = found;
      return found;
    }, (e) => {
      if (asking !== mine) return find();
      asking = null;
      throw e;
    });
  }

  async function find() {
    if (card) return card;
    if (!asking || Date.now() - asking.since > askAgainMs) ask();
    return asking.answer;
  }

  // Electron may come back on another card after its graphics process is gone.
  function forget() {
    card = null;
    asking = null;
  }

  return { find, forget };
}

// Starts capturing a window. Answers once the helper has its textures.
// `onEnd` is called once if the capture ends by itself, never after stop().
// Aborting `signal` (optional) is the same as stop(), and works while it starts.
function startCapture({ exe, hwnd, pid, fps, height, gpu, sharedTexture, deliver, onEnd, signal }) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) { resolve({ ok: false, error: 'stopped' }); return; }
    const args = [hwnd, pid, fps, height, ...(gpu ? [gpu] : [])].map(String);
    let proc;
    try {
      // A script instead of the .exe is a stand-in, for tests.
      proc = exe.endsWith('.js')
        ? spawn(process.execPath, [exe, ...args], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true })
        : spawn(exe, args, { windowsHide: true });
    } catch (e) {
      resolve({ ok: false, error: e.message });
      return;
    }

    let ring = null;  // the current textures: { generation, width, height, handles }
    let over = false;
    let leaving = false; // the helper closes our handles as it leaves: don't touch them
    let failures = 0; // in a row
    let errText = '';
    const timer = setTimeout(() => end('failed', 'timed out'), START_MS);
    const send = (line) => { if (proc.stdin.writable) proc.stdin.write(line + '\n'); };

    function end(reason, detail) {
      if (over) return;
      over = true;
      clearTimeout(timer);
      // This tells it to leave. After C it does so by itself, but first waits a
      // moment for the pictures still out, so let those go back.
      if (reason !== 'closed') proc.stdin.end();
      setTimeout(() => proc.kill(), LEAVE_MS);
      if (!ring) resolve({ ok: false, error: detail || reason });
      else if (reason !== 'stopped') onEnd(reason, detail);
    }

    // The helper has only a few textures: whatever happens to a picture, its
    // texture goes back, and only once. (After stop() there's nobody to give it to.)
    async function onFrame(generation, index, time) {
      let back = false;
      const giveBack = () => {
        if (back) return;
        back = true;
        send(`R ${generation} ${index}`);
      };
      if (over || leaving || !ring || generation !== ring.generation) { giveBack(); return; }

      const { width, height } = ring;
      let imported = null;
      let error = null;
      try {
        // Only now, never when the textures are announced: the helper may close
        // their handles at any time, except while we hold one of its pictures.
        imported = sharedTexture.importSharedTexture({
          textureInfo: {
            codedSize: { width, height },
            visibleRect: { x: 0, y: 0, width, height },
            pixelFormat: 'nv12',
            colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', range: 'limited' },
            timestamp: time,
            handle: { ntHandle: ring.handles[index] }
          },
          allReferencesReleased: giveBack
        });
        await deliver(imported);
      } catch (e) { error = e; }
      // The page has its own reference by now, or never will.
      try { if (imported) imported.release(); } catch (e) { error = error || e; }
      if (!error) { failures = 0; return; }
      giveBack();
      if (++failures >= MAX_FAILURES) end('failed', error.message);
    }

    function onLine(line) {
      const [kind, ...values] = line.trim().split(' ');
      if (kind === 'T') {
        const [generation, width, height] = values.slice(0, 3).map(Number);
        // Handles take up to 64 bits, more than a Number holds.
        const handles = values.slice(3).map((h) => {
          const b = Buffer.alloc(8);
          b.writeBigUInt64LE(BigInt(h));
          return b;
        });
        if (over) return;
        const first = !ring;
        ring = { generation, width, height, handles };
        if (!first) return;
        clearTimeout(timer);
        resolve({
          ok: true, width, height,
          stop: () => end('stopped'),
          quality: (newFps, newHeight) => send(`Q ${newFps} ${newHeight}`)
        });
      } else if (kind === 'F') {
        const [generation, index, time] = values.map(Number);
        onFrame(generation, index, time);
      } else if (kind === 'C') end('closed');
    }

    if (signal) signal.addEventListener('abort', () => end('stopped'), { once: true });

    let rest = '';
    proc.stdout.setEncoding('utf8').on('data', (text) => {
      const lines = (rest + text).split('\n');
      rest = lines.pop();
      if (lines.some((l) => l.trim() === 'C')) leaving = true; // also for the pictures before it
      lines.forEach(onLine);
    });
    proc.stderr.setEncoding('utf8').on('data', (text) => { errText = (errText + text).slice(-2000); });
    proc.stdin.on('error', () => { /* it has just left: 'close' tells */ });
    proc.on('error', (e) => end('failed', e.message));
    proc.on('exit', () => { leaving = true; });
    // 'close', not 'exit': by then everything it printed has been read.
    proc.on('close', (code) => {
      const said = /^ERROR (.*)$/m.exec(errText);
      end('failed', said ? said[1].trim() : `helper exited (${code})`);
    });
  });
}

module.exports = { helperPath, graphicsCard, cardFinder, startCapture };
