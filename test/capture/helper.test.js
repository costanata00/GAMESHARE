// GameShareCapture.exe on its own: this test plays GameShare's part, reading the
// frame notices and handing every texture back. One small strip of a test window
// shows at the right edge of the screen meanwhile. The frame rates only mean
// something with no game running. Electron comes from ELECTRON_EXE, or from
// node_modules.
'use strict';
const { test: nodeTest, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HELPER = path.join(__dirname, '..', '..', 'bin', 'win32-x64', 'GameShareCapture.exe');
const PROBE = path.join(__dirname, 'probe.js');
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

// require('electron') downloads the program when it's missing, so look first.
function findElectron() {
  if (process.env.ELECTRON_EXE) return fs.existsSync(process.env.ELECTRON_EXE) ? process.env.ELECTRON_EXE : null;
  const dir = path.join(__dirname, '..', '..', 'node_modules', 'electron');
  try {
    const exe = path.join(dir, 'dist', fs.readFileSync(path.join(dir, 'path.txt'), 'utf8').trim());
    return fs.existsSync(exe) ? exe : null;
  } catch { return null; }
}
const electron = findElectron();
const skip = process.platform !== 'win32' || process.arch !== 'x64' ? 'needs Windows x64'
  : !electron ? 'no Electron here: run npm install, or set ELECTRON_EXE' : false;

function test(name, body) {
  nodeTest(name, { skip, timeout: 60_000 }, async (t) => {
    assert.ok(fs.existsSync(HELPER), 'GameShareCapture.exe not found');
    await body(t);
  });
}

async function until(condition, what, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = condition();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${typeof what === 'function' ? what() : what}`);
    await wait(5);
  }
}

function onLines(stream, handle) {
  let rest = '';
  stream.setEncoding('utf8').on('data', (text) => {
    const lines = (rest + text).split(/\r?\n/);
    rest = lines.pop();
    lines.forEach(handle);
  });
}

// Ends a program by closing its stdin, by force if it doesn't listen.
async function stop(child, exited, patience) {
  child.stdin.end();
  const stuck = setTimeout(() => child.kill(), patience);
  await exited;
  clearTimeout(stuck);
}

function startProbe(...args) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-capture-test-'));
  const child = spawn(electron, [PROBE, ...args, `--user-data-dir=${data}`]);
  child.stdin.on('error', () => {}); // it may be gone already
  child.stderr.resume();
  const probe = {
    hwnd: null,
    gone: false,
    states: [], // MINIMIZED and RESTORED, in order: { state, at }
    send: (line) => child.stdin.write(line + '\n'),
  };
  const exited = new Promise((done) => child.once('exit', () => { probe.gone = true; done(); }));
  onLines(child.stdout, (line) => {
    probe.hwnd = /^HWND (\d+)$/.exec(line)?.[1] || probe.hwnd;
    if (line === 'MINIMIZED' || line === 'RESTORED') probe.states.push({ state: line, at: Date.now() });
  });
  probe.stop = async () => {
    await stop(child, exited, 5000);
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  return probe;
}

// All tests but one share a window: opening one each time disturbs whoever is at the
// screen. Each test gets it back in the same state, whatever the last one did.
let probe = null;
async function openWindow(width, height) {
  if (probe?.gone) await probe.stop();
  if (!probe || probe.gone) probe = startProbe();
  await until(() => probe.hwnd, 'the test window', 15_000);
  for (const line of ['restore', 'still off', `size ${width} ${height}`]) probe.send(line);
  await wait(300); // it doesn't say when it's done
  return probe;
}
after(() => probe?.stop());

function openHelper(t, hwnd, { fps = 60, height = 1080, card = null, giveBack = true } = {}) {
  const child = spawn(HELPER, [hwnd, process.pid, fps, height, ...(card ? [card] : [])].map(String));
  const helper = {
    lines: [],   // everything it printed, in order
    rings: [],   // T: { generation, width, height, handles }
    frames: [],  // F: { generation, index, time }
    errors: '',
    closedAt: 0, // when C came
    exitCode: null,
    exitedAt: 0,
    send: (line) => child.stdin.write(line + '\n'),
    endInput: () => child.stdin.end(),
  };
  child.stdin.on('error', () => {}); // it may be gone already
  child.stderr.setEncoding('utf8').on('data', (text) => { helper.errors += text; });
  onLines(child.stdout, (line) => {
    helper.lines.push(line);
    const [kind, ...values] = line.split(' ');
    if (kind === 'T') {
      const [generation, width, height] = values.slice(0, 3).map(Number);
      helper.rings.push({ generation, width, height, handles: values.slice(3) });
    } else if (kind === 'F') {
      const [generation, index, time] = values.map(Number);
      helper.frames.push({ generation, index, time });
      if (giveBack) helper.send(`R ${generation} ${index}`);
    } else if (kind === 'C') helper.closedAt = Date.now();
  });
  const exited = new Promise((done) => child.once('close', (code) => {
    helper.exitCode = code;
    helper.exitedAt = Date.now();
    done();
  }));
  const state = () => `got ${JSON.stringify(helper.rings.map(size))}, ${helper.frames.length} frames. ${helper.errors}`;
  helper.ring = (generation) => until(() => helper.rings.find((r) => r.generation === generation),
    () => `ring ${generation}, ${state()}`);
  helper.frameCount = (count) => until(() => helper.frames.length >= count, () => `${count} frames, ${state()}`);
  helper.exit = () => until(() => helper.exitedAt, 'the helper to exit');
  t.after(() => stop(child, exited, 3000));
  return helper;
}

const size = ({ width, height }) => `${width}x${height}`;

// How many frames arrive in the next `seconds`.
async function countFrames(helper, seconds) {
  const before = helper.frames.length;
  await wait(seconds * 1000);
  return helper.frames.length - before;
}

async function assertRate(helper, seconds, least, most) {
  const rate = await countFrames(helper, seconds) / seconds;
  assert.ok(rate >= least && rate <= most, `${rate.toFixed(1)} frames per second, not ${least} to ${most}`);
}

function assertGrowing(frames) {
  frames.forEach((f, i) => {
    if (i) assert.ok(f.time > frames[i - 1].time, `time went from ${frames[i - 1].time} to ${f.time}`);
  });
}

const powershell = (script) => new Promise((done, failed) => execFile('powershell.exe',
  ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 20_000 },
  (error, out) => (error ? failed(error) : done(out.trim()))));

const ourHandleCount = async () => Number(await powershell(`(Get-Process -Id ${process.pid}).HandleCount`));

// How many of these handle numbers are shared textures open in this process.
// Asking for the type matters: Windows reuses the numbers of closed handles.
const openTextures = async (handles) => Number(await powershell(`
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Handles {
  [DllImport("kernel32")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32")] static extern bool DuplicateHandle(IntPtr from, IntPtr handle, IntPtr to, out IntPtr copy, uint access, bool inherit, uint options);
  [DllImport("ntdll")] static extern int NtQueryObject(IntPtr handle, int what, IntPtr buffer, int size, out int needed);
  public static int Textures(int pid, long[] handles) {
    IntPtr process = OpenProcess(0x40, false, pid), buffer = Marshal.AllocHGlobal(4096);
    if (process == IntPtr.Zero) throw new Exception("OpenProcess");
    int count = 0;
    foreach (long handle in handles) {
      IntPtr copy; int needed;
      if (!DuplicateHandle(process, new IntPtr(handle), GetCurrentProcess(), out copy, 0, false, 2)) continue;
      if (NtQueryObject(copy, 2, buffer, 4096, out needed) == 0) {
        string type = Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, IntPtr.Size), Marshal.ReadInt16(buffer) / 2);
        if (type == "DxgkSharedResource") count++;
      }
      CloseHandle(copy);
    }
    return count;
  }
}
'@
[Handles]::Textures(${process.pid}, @(${handles.join(',')}))`));

test('announces the ring before any frame', async (t) => {
  const { hwnd } = await openWindow(1920, 1080);
  const helper = openHelper(t, hwnd);
  await helper.frameCount(1);
  assert.match(helper.lines[0], /^T 1 1920 1080( [1-9]\d*){8}$/);
  assert.equal(new Set(helper.rings[0].handles).size, 8);
  assert.match(helper.errors, /^INFO adapter \S/m);
});

test('shrinks to fit, never enlarges, even sizes', async (t) => {
  const large = await openWindow(2560, 1440);
  assert.equal(size(await openHelper(t, large.hwnd).ring(1)), '1920x1080');
  const odd = await openWindow(801, 601);
  assert.equal(size(await openHelper(t, odd.hwnd, { height: 1080 }).ring(1)), '800x600');
});

test('crops the invisible window edge', async (t) => {
  const { hwnd } = await openWindow(400, 280);
  const helper = openHelper(t, hwnd);
  await helper.ring(1);
  assert.match(helper.lines[0], /^T 1 400 280 /);
});

test('an ordinary window keeps its title bar and survives growing', async (t) => {
  const framed = startProbe('401', '281', 'framed');
  t.after(() => framed.stop());
  await until(() => framed.hwnd, 'the framed window', 15_000);
  const helper = openHelper(t, framed.hwnd);
  // Without the invisible edge the window is 387x274. The grey line goes too, left,
  // right and below: that leaves 385x273. Forgetting any side gives 386 or 274.
  assert.equal(size(await helper.ring(1)), '384x272');
  // Just after growing, Windows sends frames with the new part cut off, and using one
  // is fatal. The pause matters: sooner than 250 ms after the last ring, the helper
  // waits before it starts another, and the cut frames are gone by then.
  for (let i = 1; i <= 3; i++) {
    await wait(350);
    framed.send(`size ${401 + i * 80} ${281 + i * 60}`);
    await helper.ring(i + 1);
  }
  await until(() => size(helper.rings.at(-1)) === '624x452', 'the last size');
  await helper.frameCount(helper.frames.length + 10);
  assert.equal(helper.exitCode, null);
  assert.doesNotMatch(helper.errors, /ERROR/);
});

test('paces frames', async (t) => {
  const { hwnd } = await openWindow(1280, 720);
  for (const [fps, least, most] of [[30, 27, 31], [60, 55, 61]]) {
    const helper = openHelper(t, hwnd, { fps });
    await helper.frameCount(10);
    await assertRate(helper, 3, least, most);
    helper.endInput();
    await helper.exit();
  }
});

test('never queues', async (t) => {
  const { hwnd } = await openWindow(1280, 720);
  const helper = openHelper(t, hwnd, { giveBack: false });
  await helper.frameCount(8);
  await wait(800); // long enough for a repeat, too
  assert.equal(helper.frames.length, 8);
  assert.equal(new Set(helper.frames.map((f) => f.index)).size, 8);
  helper.send('R 1 3');
  await wait(800);
  assert.equal(helper.frames.length, 9);
  assert.equal(helper.frames[8].index, 3);
});

test('at most 3 rings when nothing comes back', async (t) => {
  const { hwnd, send } = await openWindow(400, 280);
  const helper = openHelper(t, hwnd, { giveBack: false });
  await helper.frameCount(1);
  for (let i = 1; i <= 4; i++) {
    send(`size ${400 + i * 20} ${280 + i * 20}`);
    await wait(350); // time for a ring, and for frames that keep it in use
  }
  assert.equal(helper.rings.length, 3);
  for (const f of helper.frames) if (f.generation < 3) helper.send(`R ${f.generation} ${f.index}`);
  assert.equal(size(await helper.ring(4)), '480x360'); // and then straight to the last size
});

test('a picture too small to send leaves the last one going', async (t) => {
  const { hwnd, send } = await openWindow(600, 280);
  const helper = openHelper(t, hwnd, { height: 64 });
  await helper.frameCount(1);
  send('size 1280 150'); // 114x12 at this quality
  await wait(300);
  assert.ok(await countFrames(helper, 1.2) >= 2, 'nothing came after the window got too thin');
  assert.equal(helper.rings.length, 1);
  helper.send('Q 60 1080');
  await until(() => size(helper.rings.at(-1)) === '1280x150', 'the thin window at full quality');
  const rings = helper.rings.length; // 3 if the old picture went out once at this quality
  helper.send('Q 60 16'); // 28x2
  await wait(100);
  assert.ok(await countFrames(helper, 1.2) >= 2, 'nothing came after the quality got too low');
  assert.equal(helper.rings.length, rings);
});

// Windows may or may not send new frames for a window that doesn't change, so
// anything from the repeat rate to the asked rate is right.
test('a still window keeps coming', async (t) => {
  const { hwnd, send } = await openWindow(1280, 720);
  const helper = openHelper(t, hwnd, { fps: 30 });
  await helper.frameCount(1);
  send('still on');
  await wait(300);
  const count = await countFrames(helper, 4);
  assert.ok(count >= 6 && count <= 31 * 4, `${count} frames in 4 s`);
  assertGrowing(helper.frames);
});

test('keeps the last frame while minimized', async (t) => {
  const { hwnd, send, states } = await openWindow(1280, 720);
  const helper = openHelper(t, hwnd);
  await helper.frameCount(1);
  const before = states.length;
  send('minimize');
  const minimized = await until(() => states.slice(before).find((s) => s.state === 'MINIMIZED'), 'the window to be minimized');
  await wait(1000); // past the animation
  const count = await countFrames(helper, 4);
  // Someone at the screen can bring the window back. Then this run proves nothing,
  // whatever the count.
  const back = states.slice(states.indexOf(minimized)).find((s) => s.state === 'RESTORED');
  assert.ok(!back, `this run proves nothing: something other than the test brought the window back ${back?.at - minimized.at} ms `
    + `after it was minimized (${count} frames in 4 s). Run it again and leave the window alone`);
  assert.ok(count >= 6 && count <= 10, `${count} frames in 4 s, and the window never said it was brought back`);
  send('restore');
  await helper.frameCount(helper.frames.length + 30); // repeats alone would take 15 s
  assertGrowing(helper.frames);
  assert.deepEqual(helper.lines.filter((l) => !l.startsWith('F 1 ')), [helper.lines[0]]); // the first T: no other, no C
});

test('resizing starts a new generation', async (t) => {
  const { hwnd, send } = await openWindow(1280, 720);
  const helper = openHelper(t, hwnd);
  await helper.frameCount(10);
  send('size 800 1000');
  assert.equal(size(await helper.ring(2)), '800x1000');
  await helper.frameCount(helper.frames.length + 20);
  const later = helper.lines.slice(helper.lines.findIndex((l) => l.startsWith('T 2 ')) + 1);
  assert.ok(later.length > 10);
  assert.deepEqual(later.filter((l) => !l.startsWith('F 2 ')), []);
});

test('quality change', async (t) => {
  const { hwnd } = await openWindow(1920, 1080);
  const helper = openHelper(t, hwnd);
  await helper.frameCount(1);
  helper.send('Q 30 720');
  assert.equal(size(await helper.ring(2)), '1280x720');
  await wait(200);
  await assertRate(helper, 2, 27, 31);
});

test('quality change while resizing', async (t) => {
  const { hwnd, send } = await openWindow(1280, 720);
  const helper = openHelper(t, hwnd);
  await helper.frameCount(1);
  for (let i = 1; i <= 10; i++) {
    send(`size ${1280 + i * 60} ${720 + i * 36}`); // ends at 1880x1080
    if (i === 5) helper.send('Q 60 720');
    await wait(100);
  }
  await wait(600); // two more rings could start in this time, if they wrongly did
  const last = helper.rings.at(-1);
  assert.equal(size(last), '1252x720'); // the last window size, at the last quality asked for
  assert.equal(helper.frames.at(-1).generation, last.generation);
});

test('20 resizes leak no handles', async (t) => {
  const { hwnd, send } = await openWindow(400, 280);
  const helper = openHelper(t, hwnd);
  await helper.frameCount(1);
  const before = await ourHandleCount();
  for (let i = 1; i <= 20; i++) {
    send(`size ${400 + i * 10} ${280 + i * 10}`);
    await helper.ring(i + 1);
  }
  // Not "generation 21": a resize seen halfway may take one ring more.
  await until(() => size(helper.rings.at(-1)) === '600x480'
    && helper.frames.at(-1).generation === helper.rings.at(-1).generation, 'a frame of the last size');
  const grown = await ourHandleCount() - before;
  assert.ok(grown <= 8, `${grown} more handles`);
  // Distinct: a new ring may get the numbers of a closed one.
  assert.equal(await openTextures([...new Set(helper.rings.flatMap((r) => r.handles))]), 8);
});

test('stdin closed', async (t) => {
  const { hwnd } = await openWindow(1280, 720);
  const helper = openHelper(t, hwnd, { giveBack: false }); // even with textures still out
  await helper.frameCount(8);
  const { handles } = helper.rings[0];
  assert.equal(await openTextures(handles), 8);
  const endedAt = Date.now();
  helper.endInput();
  await helper.exit();
  assert.ok(helper.exitedAt - endedAt < 1000, `took ${helper.exitedAt - endedAt} ms`);
  assert.equal(helper.exitCode, 0);
  assert.equal(await openTextures(handles), 0);
});

// Last of those that need the window, so that none has to open another.
test('window closed', async (t) => {
  const { hwnd, send } = await openWindow(1280, 720);
  const helper = openHelper(t, hwnd);
  const unreturned = openHelper(t, hwnd, { giveBack: false });
  await helper.frameCount(1);
  await unreturned.frameCount(8);
  send('close');
  for (const each of [helper, unreturned]) {
    await each.exit();
    assert.equal(each.exitCode, 0);
    assert.equal(each.lines.at(-1), 'C');
    assert.ok(each.exitedAt - each.closedAt < 1000);
    assert.doesNotMatch(each.errors, /ERROR/);
  }
  // It waits 300 ms for textures that are still out before it closes their handles.
  const waited = unreturned.exitedAt - unreturned.closedAt;
  assert.ok(waited >= 250, `left ${waited} ms after C`);
});

test('bad window', async (t) => {
  const helper = openHelper(t, 0);
  await helper.exit();
  assert.match(helper.errors, /^ERROR this window can't be captured/m);
  assert.equal(helper.exitCode, 1);
});

// The card is looked up before the window, so this needs no window either.
test('unknown graphics card', async (t) => {
  const helper = openHelper(t, 0, { card: '1:1' });
  await helper.exit();
  assert.match(helper.errors, /^ERROR graphics card not found/m);
  assert.equal(helper.exitCode, 1);
  for (const card of ['0:0', '4318:7171x']) {
    const refused = openHelper(t, 0, { card });
    await refused.exit();
    assert.match(refused.errors, /^ERROR usage/m, card);
    assert.equal(refused.exitCode, 1);
  }
});
