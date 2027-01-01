// The whole way from a window to a video track in the page: the real main.js,
// page and helper, and the test window. Run it with Electron:
//
//   electron test/capture/bridge.js
//
// Prints one line per check and exits with 1 if any of them failed. GameShare's own
// window stays hidden and nothing takes the focus: all that shows, for most of a
// minute, is the strip of the test window that probe.js leaves on the screen. Close
// games first, for the sake of the numbers.
'use strict';
const { app, BrowserWindow } = require('electron');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const WIDTH = 1920, HEIGHT = 1080;
const COLORS = ['#c83c28', '#28a050', '#3050c8', '#ffffff'];
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

// Never the real GameShare profile, nor its gameshare:// links.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-capture-bridge-'));
app.setPath('userData', path.join(data, 'app'));
app.setAsDefaultProtocolClient = () => false;
// Somebody is using this PC: GameShare's window never shows. Its page runs at full
// speed anyway (backgroundThrottling is off in main.js).
app.on('browser-window-created', (_e, w) => { w.show = w.showInactive = () => {}; });

// The helpers main.js starts.
const helpers = [];
const spawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  const child = spawn(...args);
  if (/GameShareCapture\.exe$/.test(args[0])) helpers.push(child);
  return child;
};
const running = () => helpers.filter((h) => h.exitCode === null && h.signalCode === null).length;

// Lets a check pretend that Electron draws with another graphics card.
let otherCard = null;
let silent = false; // ...or that Electron never says which card it uses
const getGPUInfo = app.getGPUInfo.bind(app);
app.getGPUInfo = async (type) => {
  if (silent) return new Promise(() => {});
  const info = await getGPUInfo(type);
  if (!otherCard) return info;
  return { ...info, gpuDevice: [{ ...otherCard, active: true }] };
};
// main.js remembers the card until the graphics process goes away: say that it did.
// (Only with no capture running.)
const forgetCard = () => app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 });

let failed = false;
function report(ok, what, detail) {
  if (!ok) failed = true;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ': ' + detail : ''}`);
}

let probe = null;
function finish(code) {
  for (const h of helpers) h.kill();
  if (probe) probe.stdin.end(); // it quits by itself
  app.exit(code);
}
setTimeout(() => { report(false, 'finished in time'); finish(1); }, 90_000);

async function until(condition, what, ms) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await wait(10);
  }
}

function openProbe() {
  return new Promise((done, fail) => {
    probe = spawn(process.execPath,
      [path.join(__dirname, 'probe.js'), String(WIDTH), String(HEIGHT), `--user-data-dir=${path.join(data, 'probe')}`]);
    probe.stdin.on('error', () => {}); // it may be gone already
    probe.stderr.resume();
    readline.createInterface({ input: probe.stdout }).on('line', (line) => {
      const m = /^HWND (\d+)$/.exec(line);
      if (m) done(m[1]);
    });
    setTimeout(() => fail(new Error('timed out waiting for the test window')), 15_000);
  });
}

/* Runs in the page. Reads the track like a video element would. */
function installReader() {
  window.gsTest = {
    // Asks for the list as the picker does, so main.js accepts the window.
    async find(hwnd) {
      const source = (await gameshare.listSources({ thumbs: false })).find((s) => s.id.startsWith(`window:${hwnd}:`));
      if (!source) throw new Error('the test window is not in the list');
      this.id = source.id;
    },
    // What goes wrong in the capture itself says "capture: …".
    async open(hwnd) {
      await this.find(hwnd);
      this.lost = new Promise((_, reject) => {
        winCapture.onLost = (reason, detail) => reject(new Error(`capture: ${reason} ${detail || ''}`.trim()));
      });
      this.lost.catch(() => {});
      this.track = await winCapture.start(this.id, { fps: 60, height: 1080 })
        .catch((e) => { throw new Error(`capture: ${e.message}`); });
      this.reader = new MediaStreamTrackProcessor({ track: this.track }).readable.getReader();
    },
    // 'started', or why not.
    tryStart() {
      return winCapture.start(this.id, { fps: 60, height: 1080 }).then(() => 'started', (e) => e.message);
    },
    async next() {
      const { value, done } = await Promise.race([this.reader.read(), this.lost]);
      if (done) throw new Error('the track ended');
      return value;
    },
    // Pictures per second, and the sizes they came in.
    async rate(ms) {
      const sizes = new Set();
      let count = 0;
      const from = performance.now();
      while (performance.now() - from < ms) {
        const frame = await this.next();
        sizes.add(`${frame.displayWidth}x${frame.displayHeight}`);
        frame.close();
        count++;
      }
      return { fps: count * 1000 / (performance.now() - from), sizes: [...sizes], stat: { ...winCapture.stat } };
    },
    // The longest wait for a picture (ms), and the size of the last one. A video
    // element shows the track meanwhile: like the app's preview, it holds on to pictures.
    async gaps(ms) {
      const video = document.createElement('video');
      video.muted = true;
      video.srcObject = new MediaStream([this.track]);
      document.body.append(video);
      video.play().catch(() => {});
      let longest = 0, size = '';
      const from = performance.now();
      for (let last = from, now = from; now - from < ms; last = now) {
        const frame = await this.next();
        now = performance.now();
        longest = Math.max(longest, now - last);
        size = `${frame.displayWidth}x${frame.displayHeight}`;
        frame.close();
      }
      video.remove();
      return { longest, size };
    },
    // Compares every pixel along the four edges (so the corners too) with a color.
    async edges(rgb) {
      for (let i = 0; i < 5; i++) (await this.next()).close(); // none from before the color changed
      const frame = await this.next();
      const w = frame.displayWidth, h = frame.displayHeight;
      const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
      ctx.drawImage(frame, 0, 0);
      frame.close();
      const out = { off: 0, at: null };
      const lines = { top: [0, 0, w, 1], bottom: [0, h - 1, w, 1], left: [0, 0, 1, h], right: [w - 1, 0, 1, h] };
      for (const [name, box] of Object.entries(lines)) {
        const { data } = ctx.getImageData(...box);
        for (let i = 0; i < data.length; i++) {
          if (i % 4 === 3) continue; // alpha
          const off = Math.abs(data[i] - rgb[i % 4]);
          if (off > out.off) {
            const p = i - i % 4;
            out.off = off;
            out.at = `${name} edge, pixel ${p / 4}: ${[data[p], data[p + 1], data[p + 2]]}`;
          }
        }
      }
      return out;
    }
  };
}

let win = null;
// Runs an expression in the page. Errors travel as values, so their text survives.
async function inPage(code, ms = 12_000) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('the page did not answer')), ms); });
  const wrapped = `Promise.resolve().then(() => (${code})).then((value) => ({ value }), (e) => ({ error: e.message }))`;
  try {
    const { value, error } = await Promise.race([win.webContents.executeJavaScript(wrapped, true), late]);
    if (error !== undefined) throw new Error(error);
    return value;
  } finally { clearTimeout(timer); }
}

async function pageReady() {
  await until(() => {
    win = BrowserWindow.getAllWindows()[0] || null;
    return win && !win.webContents.isCrashed() && !win.webContents.isLoading() && win.webContents.getURL().includes('index.html');
  }, 'the page', 15_000);
  await inPage(`(${installReader})()`);
}

async function checkColors() {
  for (const color of COLORS) {
    probe.stdin.write(`color ${color}\n`);
    await wait(500);
    const rgb = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
    const { off, at } = await inPage(`gsTest.edges(${JSON.stringify(rgb)})`);
    if (off > 6) return `${color} came as ${at} (off by ${off})`;
  }
  return null;
}

// The page goes away with a capture running: the helper has to go too.
async function checkLeaves(hwnd, what, act) {
  await inPage(`gsTest.open('${hwnd}')`);
  const before = running();
  act();
  await wait(1000);
  const after = running();
  report(before === 1 && after === 0, `${what} leaves no helper`, `${before} before, ${after} after 1 s`);
  await pageReady();
}

// Goes through 40 sizes in 4 s. The helper waits when the page still holds
// pictures of older sizes, so this shows whether they come back soon enough.
async function checkResizing() {
  const watching = inPage('gsTest.gaps(5500)').catch((e) => ({ error: e.message }));
  for (let i = 1; i <= 40; i++) {
    probe.stdin.write(i < 40 ? `size ${900 + (i * 137) % 900} ${500 + (i * 89) % 500}\n` : 'size 1600 900\n');
    await wait(100);
  }
  const { longest, size, error } = await watching;
  report(!error && longest <= 1000 && size === '1600x900', 'pictures keep coming while the window is resized',
    error || `longest gap ${Math.round(longest)} ms, last size ${size}`);
}

// Starts that are overtaken, called off, or never get an answer.
async function checkStarts() {
  const { error } = await inPage(`gameshare.captureStart('window:1:0', { fps: 60, height: 1080 })`);
  report(error === 'not a window from the list', 'a window that was never listed is refused', error);

  let before = helpers.length;
  const first = inPage('gsTest.tryStart()');
  await until(() => helpers.length > before, 'the helper', 3000);
  const second = inPage('gsTest.tryStart()');
  const answers = [await first, await second];
  await wait(1000);
  report(running() === 1 && answers[1] === 'started', 'a second start replaces the first',
    `${answers.join(', ')}; ${running()} running after 1 s`);
  await inPage('winCapture.stop()');

  before = helpers.length;
  const called = inPage('gsTest.tryStart()');
  await until(() => helpers.length > before, 'the helper', 3000);
  await inPage('winCapture.stop()');
  const answer = await called; // 'started' if the first picture was faster than us
  await wait(1000);
  report(running() === 0, 'a start that is called off leaves no helper', `${answer}; ${running()} running after 1 s`);

  silent = true;
  forgetCard();
  const from = Date.now();
  const late = await inPage('gsTest.tryStart()');
  const took = Date.now() - from;
  silent = false;
  report(late === 'timed out' && took >= 2900 && took < 3600, 'a start gives up after 3 s', `${late}, ${took} ms`);
  const next = await inPage('gsTest.tryStart()'); // main.js is still waiting for that answer
  report(next === 'started', 'the start after that one works', next);
  await inPage('winCapture.stop()');
  await wait(1000);
}

// Both kinds, as Electron gives them. Returns the cards of the one that marks the active one.
async function showCards() {
  const list = (info) => info.gpuDevice.map((c) => `${c.vendorId}:${c.deviceId}${c.active ? ' (active)' : ''}`).join(', ');
  const basic = await getGPUInfo('basic');
  console.log(`     cards: ${list(basic)} (basic)`);
  const from = Date.now();
  const complete = await Promise.race([getGPUInfo('complete'), wait(10_000)]);
  console.log(`     cards: ${complete ? list(complete) : 'no answer'} (complete, ${Date.now() - from} ms)`);
  return (complete || basic).gpuDevice;
}

// Only what the picker showed last can be captured. Closes the test window.
async function checkClosedWindow(hwnd) {
  otherCard = null;
  await inPage(`(winCapture.stop(), gsTest.find('${hwnd}'))`);
  probe.stdin.write('close\n');
  await until(() => probe.exitCode !== null, 'the test window to close', 5000);
  const { error } = await inPage(`gameshare.listSources({ thumbs: false })
    .then(() => gameshare.captureStart(gsTest.id, { fps: 60, height: 1080 }))`);
  report(error === 'not a window from the list', 'a window gone from the list is refused', error);
}

async function main() {
  await app.whenReady();
  const hwnd = await openProbe();
  await pageReady();
  const cards = await showCards();

  await inPage(`gsTest.open('${hwnd}')`);
  await wait(500);
  const { fps, sizes, stat } = await inPage('gsTest.rate(3000)');
  report(fps >= 55, 'at least 55 pictures per second', `${fps.toFixed(1)}, ${JSON.stringify(stat)}`);
  report(sizes.join() === `${WIDTH}x${HEIGHT}`, 'the right size', sizes.join());
  const wrong = await checkColors();
  report(!wrong, 'the right color along every edge', wrong);
  await checkResizing();
  await inPage('winCapture.stop()');

  await checkStarts();
  await checkLeaves(hwnd, 'reloading the page', () => win.webContents.reload());
  await checkLeaves(hwnd, 'a page crash', () => win.webContents.forcefullyCrashRenderer());

  // Near the end, because Electron may not take it well: a texture from the wrong
  // card has to give the right picture or an error, never a black picture.
  const real = cards.filter((c) => c.vendorId !== 0x1414);
  const active = real.find((c) => c.active);
  otherCard = (active && real.find((c) => c !== active)) || null;
  if (!otherCard) {
    console.log('skip the other graphics card: there is only one, or none is marked as active');
  } else {
    forgetCard();
    let bad = null, error = null;
    try {
      await inPage(`gsTest.open('${hwnd}')`, 5000);
      bad = await checkColors();
    } catch (e) { error = e.message; }
    report(!bad && (!error || /\bcapture: /.test(error)), 'the other graphics card: right picture or an error',
      bad || error || 'right picture');
  }

  await checkClosedWindow(hwnd);
}

main().catch((e) => report(false, 'ran to the end', e.stack)).then(() => finish(failed ? 1 : 0));

require('../../main.js');
