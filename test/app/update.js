// A whole in-app update, for real: GameShare 1.8.3 as electron-builder packaged
// it finds a new version, downloads it, opens again on it, and shares a window
// with the capture helper that came inside the update.
//
//   node test/app/update.js <folder> [<packaged 1.8.3>]
//     <folder>         new or empty: everything happens in there (about 450 MB,
//                      deleted at the end unless something fails)
//     <packaged 1.8.3> as in dist/win-unpacked, which is the default; only read
//     --show           show the GameShare windows (they stay hidden)
//
// Nothing here knows the real signing key: the update is packed from a copy of
// the project and signed with a key made on the spot, and the copy of 1.8.3 is
// changed to trust that one. It looks for updates on a server on this PC.
//
// ../capture/pack.test.js requires it too, for packUpdate().
'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const asar = require('@electron/asar');

const ROOT = path.join(__dirname, '..', '..');
const FROM = '1.8.3';
const TO = '99.0.0';
const LIMIT = 180_000;
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// boot.js, trusting another key. (Its text is handled as latin1, which keeps
// every byte as it is.)
function trusting(publicKey, boot) {
  const changed = boot.replace(/const UPDATE_PUBLIC_KEY = '[^']*'/, `const UPDATE_PUBLIC_KEY = '${publicKey}'`);
  assert.ok(changed.includes(publicKey), 'no UPDATE_PUBLIC_KEY in boot.js');
  return changed;
}

// Runs the project's own update-pack.js on a copy of the project in `dir`.
function packUpdate(dir, version) {
  const project = path.join(dir, 'project');
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const file of [...pkg.build.files, 'scripts/update-pack.js', 'node_modules/electron/package.json']) {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(project, file));
  }
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ ...pkg, version }));

  const pair = crypto.generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const keyFile = path.join(dir, 'throwaway-key.pem');
  fs.writeFileSync(keyFile, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const boot = path.join(project, 'boot.js');
  fs.writeFileSync(boot, trusting(publicKey, fs.readFileSync(boot, 'latin1')), 'latin1');

  const env = {
    ...process.env,
    GAMESHARE_UPDATE_KEY: keyFile,
    // Without the line above it would look for the real key in the home folder.
    USERPROFILE: dir, HOME: dir,
    TEMP: tmp, TMP: tmp, TMPDIR: tmp,
    NODE_PATH: path.join(ROOT, 'node_modules'),
  };
  // Never with another key. (The path first, so that no other file is even read.)
  assert.equal(env.GAMESHARE_UPDATE_KEY, keyFile);
  assert.equal(crypto.createPublicKey(fs.readFileSync(env.GAMESHARE_UPDATE_KEY)).export({ type: 'spki', format: 'der' }).toString('base64'), publicKey);
  const ran = spawnSync(process.execPath, [path.join(project, 'scripts', 'update-pack.js'), '--notes', 'A test.'],
    { cwd: project, env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
  assert.equal(ran.status, 0, `update-pack.js failed: ${ran.stderr || ran.error}`);

  const out = path.join(project, 'dist', 'update');
  return { out, publicKey, feed: path.join(out, 'update.json'), archive: path.join(out, `gameshare-app-${version}.asar`) };
}

// Can this program run with its app.asar changed? A switch built into it (one
// character each, after this mark, its version and their number) says whether
// it checks that file when it starts.
function checksItsAsar(exe) {
  const data = fs.readFileSync(exe);
  const mark = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
  const at = data.indexOf(mark);
  assert.ok(at >= 0, `${exe} isn't an Electron program`);
  return String.fromCharCode(data[at + mark.length + 2 + 4]) !== '0';
}

// Copies the packaged app, to be driven by room.js. Its app.asar stays what
// electron-builder made, except for the key, but sits one folder further in: in
// its place Electron finds the lines below, and runs the script it's given, as
// electron.exe does. Otherwise it would open GameShare with the real profile.
async function install(from, to, publicKey) {
  const resources = path.join(to, 'resources');
  const inner = path.join(resources, 'installed');
  await fs.promises.cp(from, to, { recursive: true, filter: (file) => !path.basename(file).startsWith('app.asar') });
  fs.mkdirSync(inner);
  for (const name of ['app.asar', 'app.asar.unpacked']) {
    await fs.promises.cp(path.join(from, 'resources', name), path.join(inner, name), { recursive: true });
  }
  fs.mkdirSync(path.join(resources, 'app'));
  // Electron's default profile is named after the app: with GameShare's name, this
  // copy opened by hand (it's kept after a failure) would open the real one.
  const name = 'gameshare-update-test';
  fs.writeFileSync(path.join(resources, 'app', 'package.json'), JSON.stringify({ name, productName: name, version: FROM, main: 'start.js' }));
  fs.writeFileSync(path.join(resources, 'app', 'start.js'), 'require(process.argv[1]);\n');

  // In place, since the new key is as long as the old one. The archive's list of
  // files has the sha256 of boot.js.
  const archive = path.join(inner, 'app.asar');
  const old = asar.extractFile(archive, 'boot.js').toString('latin1');
  const changed = trusting(publicKey, old);
  assert.equal(changed.length, old.length);
  const whole = fs.readFileSync(archive, 'latin1');
  assert.equal(whole.split(old).length, 2, 'boot.js should be in app.asar once');
  fs.writeFileSync(archive, whole.replace(old, () => changed)
    .replaceAll(sha256(Buffer.from(old, 'latin1')), sha256(Buffer.from(changed, 'latin1'))), 'latin1');
  return { exe: path.join(to, 'GameShare.exe'), boot: path.join(archive, 'boot.js') };
}

// A folder for room.js's openApp(), which gives each app a new profile: this one
// keeps its own, since the update has to be there the next time.
function person(dir, boot) {
  const data = path.join(dir, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(dir, 'boot.js'),
    `require('electron').app.setPath('userData', ${JSON.stringify(data)});\nrequire(${JSON.stringify(boot)});\n`);
  return { dir, data };
}

// The files of a folder, over http.
async function serve(folder) {
  const server = http.createServer((req, res) => {
    fs.readFile(path.join(folder, path.basename(req.url)), (e, data) => {
      res.writeHead(e ? 404 : 200, { 'content-length': e ? 0 : data.length });
      res.end(data);
    });
  });
  await new Promise((done, failed) => server.once('error', failed).listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.close(); server.closeAllConnections(); } };
}

async function run(work, from) {
  const exe = path.join(from, 'GameShare.exe');
  assert.ok(fs.existsSync(exe), `no packaged GameShare in ${from}`);
  const { version } = JSON.parse(asar.extractFile(path.join(from, 'resources', 'app.asar'), 'package.json'));
  assert.equal(version, FROM, `the packaged GameShare in ${from} is another version`);
  assert.ok(!checksItsAsar(exe), 'this GameShare.exe refuses a changed app.asar');

  const began = Date.now();
  const done = (what) => console.log(`ok    ${what} (${Math.round((Date.now() - began) / 1000)} s)`);
  const closing = [];
  const log = [];
  let over = false;
  let limit;
  const onTime = () => { if (over) throw new Error('out of time'); };

  async function steps() {
    const tmp = path.join(work, 'tmp'); // room.js's own profiles
    fs.mkdirSync(tmp, { recursive: true });
    const update = packUpdate(path.join(work, 'update'), TO);
    const installed = await install(from, path.join(work, 'GameShare'), update.publicKey);
    const host = person(path.join(work, 'host'), installed.boot);
    const friendly = person(path.join(work, 'friend'), installed.boot);
    onTime(); // from here on there are things to close
    const feed = await serve(update.out);
    closing.push(feed.close);
    done('1.8.3 and the update prepared');

    Object.assign(process.env, { TEMP: tmp, TMP: tmp, ELECTRON_EXE: installed.exe, GAMESHARE_UPDATE_URL: `${feed.url}/update.json` });
    for (const name of ['GAMESHARE_UPDATE_TEST', 'GAMESHARE_NO_UPDATE', 'GAMESHARE_CAPTURE_HELPER']) delete process.env[name];
    const { PROBE, until, start, openApp, createRoomIn, join, share, captureOf, watch, nothingLeft } = require('./room.js'); // it looks for Electron right away
    const signal = await require('./signal.js').startSignal();
    closing.push(signal.close);

    // Apps that are opened and closed together.
    const group = () => {
      onTime();
      const t = { over: false, cleanup: [], log, notes: [], signal };
      const close = async () => {
        t.over = true;
        await Promise.all(t.cleanup.splice(0).map((end) => end()));
      };
      closing.unshift(close); // the apps before the servers
      return { t, close };
    };
    const versions = (app) => app.page(async () => {
      const { enabled, version, bundledVersion, usingUpdate } = await window.gameshare.updateInfo();
      return { enabled, version, bundledVersion, usingUpdate };
    });

    /* 1.8.3 finds the update and downloads it */
    const first = group();
    const old = await openApp(first.t, 'Host', host.dir);
    assert.deepEqual(await versions(old), { enabled: true, version: FROM, bundledVersion: FROM, usingUpdate: false });
    await old.page(() => { checkForUpdate(true); });
    const offer = await old.until('the answer about updates', () => !upd.checking && upd.result);
    assert.equal(offer.status, 'available', JSON.stringify(offer));
    assert.equal(offer.version, TO);
    await old.page(() => startUpdate());
    assert.deepEqual(await old.page(() => [upd.result.status, upd.info.pending]), ['ready', TO], 'not downloaded');
    await first.close();
    done('1.8.3 downloaded the update');

    /* The next start is the new version, and it shares with its own helper */
    const { t } = group();
    let hwnd = null;
    start(t, [PROBE, '640', '360'], (line) => { hwnd = (/^HWND (\d+)$/.exec(line) || [])[1] || hwnd; });
    const [me, friend] = await Promise.all([openApp(t, 'Host', host.dir), openApp(t, 'Friend', friendly.dir)]);
    await until('the window to share', () => hwnd, 15_000);
    assert.deepEqual(await versions(me), { enabled: true, version: TO, bundledVersion: FROM, usingUpdate: true });
    await until('the loader to trust the new version', () =>
      JSON.parse(fs.readFileSync(path.join(host.data, 'updates', 'state.json'), 'utf8')).good === TO);
    await join(friend, await createRoomIn(me), me);
    done('the new version runs');

    const helper = fs.readFileSync(path.join(ROOT, 'bin', 'win32-x64', 'GameShareCapture.exe'));
    const helpers = path.join(host.data, 'helpers');
    const copy = path.join(helpers, `GameShareCapture-${sha256(helper).slice(0, 12)}.exe`);
    const decoded = () => friend.page(async () => {
      const p = [...state.peers.values()].find((q) => q.screenIn);
      const pc = p && p.screenIn.peerConnection;
      const r = pc && [...(await pc.getStats()).values()].find((s) => s.type === 'inbound-rtp' && s.kind === 'video');
      return (r && r.framesDecoded) || 0;
    });
    // Shares the window, and the friend gets to see it.
    const shares = async () => {
      await share(me, { hwnd });
      const got = await captureOf(me);
      await watch(friend);
      const before = await decoded();
      await until('pictures at the friend', async () => await decoded() >= before + 10, 15_000);
      return got;
    };
    const stop = async () => {
      await me.page(() => { stopShare(); });
      await nothingLeft(me);
      await friend.until('the screen to go away', () => tiles.size === 0);
    };
    const sharesNative = async () => {
      assert.deepEqual(await shares(), { kind: 'native', why: null });
      assert.equal(await me.main(() => helpers.at(-1).spawnfile), copy);
      assert.equal((await me.helpers()).running, 1);
      assert.ok(fs.readFileSync(copy).equals(helper), 'the copy differs from the helper');
      assert.deepEqual(fs.readdirSync(helpers), [path.basename(copy)]);
      await stop();
    };
    // Windows may hold on to a program for a moment after it ends.
    const remove = (what) => fs.promises.rm(what, { recursive: true, maxRetries: 10, retryDelay: 100 });

    await sharesNative();
    done('native capture, with the helper from the update');

    await remove(copy);
    await sharesNative();
    done('a deleted copy is made again');

    await remove(copy);
    const broken = Buffer.from(helper);
    broken[broken.length >> 1] ^= 255;
    fs.writeFileSync(copy, broken);
    await sharesNative();
    done('a changed copy is made again');

    // A file in its place: nothing can be written there, whoever runs this.
    await remove(helpers);
    fs.writeFileSync(helpers, '');
    const got = await shares();
    assert.equal(got.kind, 'compatible');
    assert.ok(got.why, 'it should know why');
    assert.equal((await me.helpers()).running, 0);
    await stop();
    done(`no folder for the copy: today's capture (${got.why})`);
  }

  try {
    await Promise.race([steps(), new Promise((_, failed) => {
      limit = setTimeout(() => failed(new Error(`not done after ${LIMIT / 1000} s`)), LIMIT);
    })]);
    return true;
  } catch (e) {
    console.log(`FAIL  ${e.message}`);
    for (const line of log.slice(-15)) console.log(`      ${line}`);
    return false;
  } finally {
    over = true;
    clearTimeout(limit);
    for (const close of closing) await close();
  }
}

async function main() {
  const [folder, from] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (!folder) throw new Error('usage: node test/app/update.js <folder> [<packaged 1.8.3>]');
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('needs Windows x64');
  const work = path.resolve(folder);
  if (fs.existsSync(work) && fs.readdirSync(work).length) throw new Error(`${work} isn't empty`);
  const passed = await run(work, path.resolve(from || path.join(ROOT, 'dist', 'win-unpacked')));
  if (passed) await fs.promises.rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  else console.log(`      What it made is still in ${work}`);
  process.exitCode = passed ? 0 : 1;
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
module.exports = { packUpdate };
