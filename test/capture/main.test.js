// capture.js in plain Node: fake-helper.js plays the helper and a fake
// sharedTexture plays Electron. Opens no windows and doesn't use the graphics card.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { helperPath, graphicsCard, cardFinder, startCapture } = require('../../capture.js');

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

async function until(condition, what, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = condition();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await wait(10);
  }
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-capture-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/* ---------------------------------------------------------------- helperPath */

const EXE = path.join('bin', 'win32-x64', 'GameShareCapture.exe');

// An app folder with a pretend helper in it, and a data folder.
function update(t, contents = 'the helper of this version') {
  const root = tempDir(t);
  const appDir = path.join(root, 'app');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(appDir, path.dirname(EXE)), { recursive: true });
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(appDir, EXE), contents);
  const hash = crypto.createHash('sha256').update(contents).digest('hex').slice(0, 12);
  const helpers = path.join(dataDir, 'helpers');
  return { contents, helpers, copy: path.join(helpers, `GameShareCapture-${hash}.exe`),
           args: { appDir, dataDir, usingUpdate: true } };
}

test('helperPath: installed copy', () => {
  const resources = path.resolve('GameShare', 'resources');
  assert.equal(helperPath({ appDir: path.join(resources, 'app.asar'), dataDir: 'unused', usingUpdate: false }),
    path.join(resources, 'app.asar.unpacked', EXE));
});

test('helperPath: source folder', () => {
  const appDir = path.resolve('gameshare');
  assert.equal(helperPath({ appDir, dataDir: 'unused', usingUpdate: false }), path.join(appDir, EXE));
});

test('helperPath: update', (t) => {
  const u = update(t);
  assert.equal(helperPath(u.args), u.copy);
  assert.equal(fs.readFileSync(u.copy, 'utf8'), u.contents);
  assert.deepEqual(fs.readdirSync(u.helpers), [path.basename(u.copy)]); // nothing half-written left
});

test('helperPath: rewrites a changed copy', (t) => {
  const u = update(t);
  helperPath(u.args);
  fs.writeFileSync(u.copy, 'something else');
  assert.equal(helperPath(u.args), u.copy);
  assert.equal(fs.readFileSync(u.copy, 'utf8'), u.contents);
});

test('helperPath: removes other versions, ignores one in use', (t) => {
  const u = update(t);
  fs.mkdirSync(u.helpers);
  fs.writeFileSync(path.join(u.helpers, 'GameShareCapture-000000000000.exe'), 'old');
  fs.writeFileSync(path.join(u.helpers, 'notes.txt'), 'not ours');
  // Windows refuses to delete a running program; a folder is refused the same way.
  fs.mkdirSync(path.join(u.helpers, 'GameShareCapture-111111111111.exe'));
  assert.equal(helperPath(u.args), u.copy);
  assert.deepEqual(fs.readdirSync(u.helpers).sort(),
    ['GameShareCapture-111111111111.exe', path.basename(u.copy), 'notes.txt'].sort());
});

test('helperPath: throws when it cannot write', (t) => {
  const u = update(t);
  fs.writeFileSync(u.helpers, 'a file where the folder should go');
  assert.throws(() => helperPath(u.args), Error);
});

/* ------------------------------------------------------------- graphics card */

const nvidia = { vendorId: 4318, deviceId: 7171, active: false };
const amd = { vendorId: 4098, deviceId: 5576, active: false };
const software = { vendorId: 5140, deviceId: 140, active: false };
const on = (card) => ({ ...card, active: true });

test('graphicsCard: the active one, or the only one, never a guess', () => {
  assert.equal(graphicsCard({ gpuDevice: [amd, on(nvidia)] }), '4318:7171');
  assert.equal(graphicsCard({ gpuDevice: [amd, software] }), '4098:5576');
  assert.throws(() => graphicsCard({ gpuDevice: [amd, nvidia] }), /graphics card/);
  assert.throws(() => graphicsCard({}), /graphics card/);
});

// Electron's getGPUInfo. 'basic' answers by itself and never marks a card when
// there are several; 'complete' answers when the test says so.
function fakeGPUInfo(...cards) {
  const gpu = {
    asked: [],
    waiting: [], // the 'complete' requests: call one with the cards to answer it
    get(type) {
      gpu.asked.push(type);
      if (type === 'basic') return Promise.resolve({ gpuDevice: cards });
      return new Promise((resolve) => gpu.waiting.push((...found) => resolve({ gpuDevice: found })));
    },
    complete: (n) => until(() => gpu.waiting[n - 1], `'complete' request ${n}`)
  };
  return gpu;
}

test('cardFinder: a single card needs only the basic info, once', async () => {
  const gpu = fakeGPUInfo(nvidia, software);
  const finder = cardFinder(gpu.get);
  assert.equal(await finder.find(), '4318:7171');
  assert.equal(await finder.find(), '4318:7171');
  assert.deepEqual(gpu.asked, ['basic']);
});

test('cardFinder: with several, one complete request for everybody', async () => {
  const gpu = fakeGPUInfo(nvidia, amd, software);
  const finder = cardFinder(gpu.get);
  const both = Promise.all([finder.find(), finder.find()]);
  (await gpu.complete(1))(nvidia, on(amd), software);
  assert.deepEqual(await both, ['4098:5576', '4098:5576']);
  assert.equal(await finder.find(), '4098:5576');
  assert.deepEqual(gpu.asked, ['basic', 'complete']);
});

test('cardFinder: a failure is not remembered', async () => {
  const gpu = fakeGPUInfo(nvidia, amd);
  const finder = cardFinder(gpu.get);
  const first = finder.find();
  (await gpu.complete(1))(nvidia, amd); // none marked: no guessing
  await assert.rejects(first, /unknown graphics card/);
  const second = finder.find();
  (await gpu.complete(2))(on(nvidia), amd);
  assert.equal(await second, '4318:7171');
});

test('cardFinder: forgets when the graphics process goes away', async () => {
  const gpu = fakeGPUInfo(nvidia, amd);
  const finder = cardFinder(gpu.get);
  const first = finder.find();
  (await gpu.complete(1))(on(nvidia), amd);
  assert.equal(await first, '4318:7171');

  finder.forget();
  const second = finder.find();
  const old = await gpu.complete(2);
  finder.forget(); // again, with a request on its way: its answer is from before
  old(on(nvidia), amd);
  (await gpu.complete(3))(nvidia, on(amd));
  assert.equal(await second, '4098:5576');
  assert.equal(await finder.find(), '4098:5576');
});

test('cardFinder: a request that never ends does not hold up the next one', async () => {
  const gpu = fakeGPUInfo(nvidia, amd);
  const finder = cardFinder(gpu.get, 50);
  let stuck = 'waiting';
  finder.find().then((card) => { stuck = card; });
  const never = await gpu.complete(1);
  await wait(100);
  assert.equal(stuck, 'waiting');
  const next = finder.find();
  (await gpu.complete(2))(on(nvidia), amd);
  assert.equal(await next, '4318:7171');
  never(nvidia, on(amd)); // much too late: everybody gets the newer answer
  await until(() => stuck !== 'waiting', 'the first one');
  assert.equal(stuck, '4318:7171');
  assert.equal(await finder.find(), '4318:7171');
});

/* -------------------------------------------------------------- startCapture */

// The first handle doesn't fit in a JavaScript number.
const HANDLES = ['9007199254740993', '102', '103', '104', '105', '106', '107', '108'];
const ring = (generation, width = 1920, height = 1080) => `T ${generation} ${width} ${height} ${HANDLES.join(' ')}`;
const frames = (count, from = 0) => Array.from({ length: count }, (_, i) => `F 1 ${(from + i) % 8} ${from + i}`);

// Electron's side. The time of a frame names it: `fails(time)` makes its import throw.
function fakeTextures(fails = () => false) {
  const textures = {
    imported: [], // textureInfo of every import
    importSharedTexture({ textureInfo, allReferencesReleased }) {
      textures.imported.push(textureInfo);
      if (fails(textureInfo.timestamp)) throw new Error('import failed');
      return { time: textureInfo.timestamp, allReferencesReleased, release: allReferencesReleased };
    }
  };
  return textures;
}

// Starts a capture with a helper that follows `plan`.
function start(t, plan, { textures = fakeTextures(), deliver = async () => {}, signal } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-capture-main-'));
  const log = path.join(dir, 'log');
  const ended = [];
  process.env.FAKE_CAPTURE = JSON.stringify({ ...plan, log });
  const answer = startCapture({
    exe: path.join(__dirname, 'fake-helper.js'), hwnd: '123', pid: 456, fps: 60, height: 1080, gpu: '4318:7171',
    sharedTexture: textures, deliver, signal, onEnd: (reason, detail) => ended.push([reason, detail])
  });
  delete process.env.FAKE_CAPTURE;
  const received = () => { try { return fs.readFileSync(log, 'utf8').split('\n').slice(0, -1); } catch { return []; } };
  const gone = async (ms) => {
    const pid = Number((await until(() => received().find((l) => l.startsWith('pid ')), 'the helper')).slice(4));
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the helper to exit', ms);
  };
  t.after(async () => {
    const r = await answer;
    if (r.ok) r.stop();
    await gone(2000); // reads the log, so the folder goes last
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { answer, ended, received, gone, returned: () => received().filter((l) => l.startsWith('R ')) };
}

test('start answers on T; 3 s without T -> { ok: false, error: "timed out" } and the helper is gone', async (t) => {
  const good = start(t, { start: [ring(1, 1252, 720)] });
  const r = await good.answer;
  assert.deepEqual([r.ok, r.width, r.height], [true, 1252, 720]);
  assert.equal(good.received()[0], 'args 123 456 60 1080 4318:7171');
  r.quality(30, 720);
  await until(() => good.received().includes('Q 30 720'), 'the new quality');
  r.stop();
  await good.gone(1000);

  const from = Date.now();
  const silent = start(t, { stubborn: true });
  assert.deepEqual(await silent.answer, { ok: false, error: 'timed out' });
  const took = Date.now() - from;
  assert.ok(took >= 2900 && took < 4000, `answered after ${took} ms`);
  await silent.gone(1200); // even one that doesn't leave by itself
  assert.deepEqual(silent.ended, []);
});

test('a start that fails says why', async (t) => {
  const refused = start(t, { error: "ERROR this window can't be captured", exit: 1 });
  assert.deepEqual(await refused.answer, { ok: false, error: "this window can't be captured" });
  const closed = start(t, { start: ['C'], exit: 0 });
  assert.deepEqual(await closed.answer, { ok: false, error: 'closed' });
  const missing = await startCapture({ exe: path.join(tempDir(t), 'nothing.exe'), hwnd: '1', pid: 1, fps: 60, height: 1080 });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /ENOENT/);
});

test('returns R once per frame, also when import or send throws', async (t) => {
  const delivered = [];
  let late = null, shown = null;
  const textures = fakeTextures((time) => time === 1);
  const s = start(t, { start: [ring(1), ...frames(6)] }, {
    textures,
    deliver(imported) {
      if (imported.time === 2) throw new Error('page gone');
      if (imported.time === 3) return Promise.reject(new Error('send failed'));
      if (imported.time === 4) { // timed out, and the page lets go of it much later
        late = imported.allReferencesReleased;
        imported.release = () => {};
        return Promise.reject(new Error('transfer timed out'));
      }
      delivered.push(imported.time);
      if (imported.time === 5) { // the page has it, and isn't done with it yet
        shown = imported.allReferencesReleased;
        imported.release = () => {};
      }
      return Promise.resolve();
    }
  });
  await s.answer;
  await until(() => s.returned().length >= 5, '5 textures back');
  late();
  await wait(200);
  assert.deepEqual(s.returned().sort(), ['R 1 0', 'R 1 1', 'R 1 2', 'R 1 3', 'R 1 4']);
  shown();
  await until(() => s.returned().length === 6, 'the one the page had');
  assert.equal(s.returned().at(-1), 'R 1 5');
  assert.deepEqual(delivered, [0, 5]);
  assert.deepEqual(s.ended, []);

  const info = textures.imported[0];
  assert.equal(info.handle.ntHandle.length, 8);
  assert.equal(info.handle.ntHandle.readBigUInt64LE(), 9007199254740993n);
  assert.deepEqual(info.codedSize, { width: 1920, height: 1080 });
  assert.equal(info.pixelFormat, 'nv12');
});

test('30 failures in a row -> onEnd("failed"); 29 and a success -> nothing', async (t) => {
  const bad = start(t, { start: [ring(1), ...frames(35)] }, { textures: fakeTextures(() => true) });
  assert.equal((await bad.answer).ok, true);
  await until(() => bad.ended.length, 'the end');
  await bad.gone(1000);
  assert.deepEqual(bad.ended, [['failed', 'import failed']]);

  // 29 failures and a success, then the same again.
  const shaky = start(t, { start: [ring(1), ...frames(30)], onQ: frames(30, 30) },
    { textures: fakeTextures((time) => time % 30 !== 29) });
  const r = await shaky.answer;
  await until(() => shaky.returned().length === 30, '30 textures back');
  r.quality(60, 1080);
  await until(() => shaky.returned().length === 60, '60 textures back');
  await wait(100);
  assert.deepEqual(shaky.ended, []);
});

test('C -> onEnd("closed"); helper dies -> onEnd("failed", "helper exited (1)"); stop() -> no onEnd', async (t) => {
  const closed = start(t, { start: [ring(1), 'C'], exit: 0 });
  assert.equal((await closed.answer).ok, true);
  await closed.gone(1000);
  await wait(100);
  assert.deepEqual(closed.ended, [['closed', undefined]]);

  const died = start(t, { start: [ring(1)], exit: 1 });
  assert.equal((await died.answer).ok, true);
  await until(() => died.ended.length, 'the end');
  assert.deepEqual(died.ended, [['failed', 'helper exited (1)']]);

  let sent = null; // a frame still on its way to the page when we stop
  const stopped = start(t, { start: [ring(1), ...frames(1)] },
    { deliver: () => new Promise((_, reject) => { sent = reject; }) });
  const r = await stopped.answer;
  await until(() => sent, 'a frame');
  r.stop();
  r.stop();
  sent(new Error('page gone'));
  await stopped.gone(1000);
  await wait(100);
  assert.deepEqual(stopped.ended, []);
  assert.equal(stopped.received().at(-1), 'end');
});

test('a start can be called off', async (t) => {
  const early = new AbortController();
  const starting = start(t, {}, { signal: early.signal }); // never gets to T
  await until(() => starting.received().length >= 2, 'the helper');
  early.abort();
  assert.deepEqual(await starting.answer, { ok: false, error: 'stopped' });
  await starting.gone(1000);
  assert.deepEqual(starting.ended, []);

  // Called off before it began: no helper at all (this one would say ENOENT).
  assert.deepEqual(await startCapture({ exe: 'nothing.exe', hwnd: '1', pid: 1, fps: 60, height: 1080, signal: early.signal }),
    { ok: false, error: 'stopped' });

  // Once started, the same as stop().
  const late = new AbortController();
  const started = start(t, { start: [ring(1)] }, { signal: late.signal });
  assert.equal((await started.answer).ok, true);
  late.abort();
  await started.gone(1000);
  await wait(100);
  assert.deepEqual(started.ended, []);
});

test('after C, pictures still out go back before the helper leaves', async (t) => {
  let done = null;
  const s = start(t, { start: [ring(1), ...frames(1)], onQ: ['C'] },
    { deliver: () => new Promise((resolve) => { done = resolve; }) });
  const r = await s.answer;
  await until(() => done, 'a frame');
  r.quality(60, 1080); // makes the stand-in say C
  await until(() => s.ended.length, 'the end');
  assert.deepEqual(s.returned(), []);
  done();
  await until(() => s.returned().length, 'the texture back', 500);
  await s.gone(1200);
  assert.deepEqual(s.returned(), ['R 1 0']);
  assert.deepEqual(s.ended, [['closed', undefined]]);
});

// The helper closes our handles when it leaves, even those of pictures it has announced.
test('no frame is imported once the helper is leaving', async (t) => {
  // All in one chunk: by the time we read the frames, the helper may be gone.
  const closed = fakeTextures();
  const a = start(t, { start: [ring(1), ...frames(2), 'C', ...frames(1, 2)], exit: 0 }, { textures: closed });
  assert.equal((await a.answer).ok, true);
  await a.gone(1000);
  await wait(100);
  assert.deepEqual(a.ended, [['closed', undefined]]);
  assert.deepEqual(closed.imported, []);

  // Frames that come after stop(), from a helper that takes its time to leave.
  const stopped = fakeTextures();
  const b = start(t, { start: [ring(1)], onQ: frames(3), stubborn: true }, { textures: stopped });
  const r = await b.answer;
  r.quality(60, 1080);
  r.stop();
  await b.gone(2000);
  await wait(100);
  assert.ok(b.received().includes('Q 60 1080')); // so the frames were sent
  assert.deepEqual(stopped.imported, []);
  assert.deepEqual(b.ended, []);
});

test('frames of an old generation are returned, not delivered', async (t) => {
  const delivered = [];
  const s = start(t, { start: [ring(1), 'F 1 0 10', ring(2, 1280, 720), 'F 1 1 11', 'F 2 0 12'] },
    { deliver: async (imported) => { delivered.push(imported.time); } });
  await s.answer;
  await until(() => s.returned().length >= 3, '3 textures back');
  await wait(100);
  assert.deepEqual(s.returned().sort(), ['R 1 0', 'R 1 1', 'R 2 0']);
  assert.deepEqual(delivered, [10, 12]);
});
