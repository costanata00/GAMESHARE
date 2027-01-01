// The real app, several at once in one room, on a matchmaking server of our own:
//
//   node test/app/room.js [<scenario> ...]       no names: all but "screen",
//                                                which captures your whole screen
//     --friend-app <folder>   run the friends from another copy of GameShare,
//                             such as a checkout of an older version
//     --show                  show the GameShare windows (they stay hidden)
//
// Each app has a throwaway profile. The only window on screen is the one being
// shared (see ../capture/probe.js), and it never takes the focus. Windows only;
// Electron comes from ELECTRON_EXE, or from node_modules.
//
// Electron runs this same file as the app's main script: it starts GameShare
// and passes the scenarios' commands on to its page.
//
// ../capture/bench.js requires it too, for the functions that drive the apps.
'use strict';
const childProcess = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const readline = require('node:readline');

if (process.versions.electron) runApp();
else module.exports = main();

/* ------------------------------------------------------------ inside each app */

function runApp() {
  const { app } = require('electron');
  process.on('uncaughtException', (e) => { console.error(e); app.exit(1); }); // no error box on screen
  const [folder, show] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  app.setPath('userData', app.commandLine.getSwitchValue('user-data-dir'));
  // A made-up microphone. (A real getUserMedia matters: without one Chromium
  // keeps quiet about which encoder it uses.) Nothing is played out loud.
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('mute-audio');
  // Apps on the same PC find each other without asking the network for names.
  app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns,CalculateNativeWinOcclusion');
  app.setAsDefaultProtocolClient = () => false; // or gameshare:// links would open the test

  const helpers = [];
  const { spawn } = childProcess;
  childProcess.spawn = (command, ...rest) => {
    const child = spawn(command, ...rest);
    if (/^GameShareCapture/i.test(path.basename(command))) helpers.push(child);
    return child;
  };

  const page = new Promise((done) => app.once('browser-window-created', (_e, win) => {
    win.show = () => { if (show) win.showInactive(); };
    win.flashFrame = () => {};
    win.webContents.on('console-message', (e) => console.log(e.message));
    win.webContents.once('did-finish-load', () => done(win.webContents));
  }));

  // Electron's process.stdin is always empty on Windows, so read the pipe itself.
  readline.createInterface({ input: new net.Socket({ fd: 0 }) })
    .on('line', async (line) => {
      const { id, code } = JSON.parse(line);
      const reply = { id };
      try {
        reply.value = code ? await (await page).executeJavaScript(code)
          : { started: helpers.length, running: helpers.filter((c) => c.exitCode === null && c.signalCode === null).length };
      } catch (e) { reply.error = String((e && e.message) || e); }
      console.log('GS ' + JSON.stringify(reply));
    })
    .on('close', () => { app.quit(); setTimeout(() => app.exit(0), 3000); });

  require(path.join(folder, 'boot.js'));
}

/* ------------------------------------------------------------ running scenarios */

function main() {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const os = require('node:os');
  const { startSignal } = require('./signal.js');

  const ROOT = path.join(__dirname, '..', '..');
  const PROBE = path.join(__dirname, '..', 'capture', 'probe.js');
  const LIMIT = 90_000; // per scenario
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));

  const names = process.argv.slice(2);
  const option = (name, values) => {
    const at = names.indexOf(name);
    return at < 0 ? null : names.splice(at, 1 + values)[values];
  };
  const SHOW = !!option('--show', 0);
  const FRIEND_APP = path.resolve(option('--friend-app', 1) || ROOT);

  // require('electron') downloads the program when it's missing, so look first.
  function findElectron() {
    if (process.env.ELECTRON_EXE) return fs.existsSync(process.env.ELECTRON_EXE) ? process.env.ELECTRON_EXE : null;
    const dir = path.join(ROOT, 'node_modules', 'electron');
    try {
      const exe = path.join(dir, 'dist', fs.readFileSync(path.join(dir, 'path.txt'), 'utf8').trim());
      return fs.existsSync(exe) ? exe : null;
    } catch { return null; }
  }
  const electron = findElectron();

  async function until(what, look, ms = 10_000) {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await look();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await wait(100);
    }
  }

  // Starts Electron with one of our scripts. It quits when its stdin closes, so
  // also when this program is stopped.
  function start(t, args, onLine) {
    if (t.over) throw new Error('the scenario is over');
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-room-test-'));
    const env = { ...process.env, GAMESHARE_SIGNAL: t.signal.url };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = childProcess.spawn(electron, [...args, `--user-data-dir=${data}`], { env });
    const exited = new Promise((done) => child.once('exit', done).once('error', done));
    child.stdin.on('error', () => {}); // it may be gone already
    child.stderr.resume();
    readline.createInterface({ input: child.stdout }).on('line', onLine);
    t.cleanup.push(async () => {
      child.stdin.end();
      const stuck = setTimeout(() => child.kill(), 5000);
      await exited;
      clearTimeout(stuck);
      try { fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (e) { console.warn(e.message); }
    });
    return { child, exited };
  }

  // The window to share.
  async function openProbe(t, width, height) {
    let hwnd = null;
    const { child, exited } = start(t, [PROBE, String(width), String(height)], (line) => { hwnd = (/^HWND (\d+)$/.exec(line) || [])[1] || hwnd; });
    await until('the window to share', () => hwnd, 15_000);
    return { hwnd, close: () => { child.stdin.write('close\n'); return exited; } };
  }

  async function openApp(t, name, folder = ROOT) {
    const waiting = new Map(); // request id -> { done, failed }
    let requests = 0;
    const { child, exited } = start(t, [__filename, folder, ...(SHOW ? ['show'] : [])], (line) => {
      if (!line.startsWith('GS ')) { t.log.push(`${name}: ${line}`); return; }
      const { id, value, error } = JSON.parse(line.slice(3));
      const request = waiting.get(id);
      waiting.delete(id);
      if (!request) return;
      if (error == null) request.done(value); else request.failed(new Error(`${name}: ${error}`));
    });
    let gone = false;
    exited.then(() => {
      gone = true;
      for (const request of waiting.values()) request.failed(new Error(`${name}'s app closed`));
      waiting.clear();
    });
    const ask = (code, ms) => new Promise((done, failed) => {
      if (gone) { failed(new Error(`${name}'s app closed`)); return; }
      const id = ++requests;
      const late = setTimeout(() => { waiting.delete(id); failed(new Error(`${name}'s app didn't answer in ${ms} ms: ${code}`)); }, ms);
      waiting.set(id, {
        done: (value) => { clearTimeout(late); done(value); },
        failed: (e) => { clearTimeout(late); failed(e); },
      });
      child.stdin.write(JSON.stringify({ id, code }) + '\n');
    });
    const app = {
      // Runs a function in the app's page, where GameShare's own are in reach.
      page: (fn, args = [], ms = 20_000) => ask(`(${fn})(...${JSON.stringify(args)})`, ms),
      until: (what, fn, ms) => until(`${what} (${name})`, () => app.page(fn), ms),
      helpers: () => ask('', 5000), // the window capture's: { started, running }
    };
    await app.page((name) => {
      Object.assign(prefs, { sounds: false, globalKeys: false, updateCheck: false, noiseRemoval: false });
      savePrefs();
      peerjs.util.defaultConfig.iceServers = []; // the friends are on this PC: no servers outside
      $('#nameInput').value = name;
    }, [name]);
    await app.until('the version', () => !!state.version);
    return app;
  }

  const createRoomIn = async (app) => {
    assert.equal(await app.page(() => createRoom()), true, 'could not create a room');
    return app.page(() => state.code);
  };

  async function join(app, code, host) {
    await app.page((code) => { $('#codeInput').value = code; joinRoom(); }, [code]);
    for (const one of [app, host]) {
      await one.until('the voice call', () => [...state.peers.values()].some((p) => p.greeted && health(p.voice) === 'up'), 20_000);
    }
  }

  // Two players in a room, and a window to share.
  async function room(t, width, height) {
    const [probe, me, friend] = await Promise.all([openProbe(t, width, height), openApp(t, 'Host'), openApp(t, 'Friend', FRIEND_APP)]);
    await join(friend, await createRoomIn(me), me);
    return { probe, me, friend };
  }

  // What the share picker will answer: that window, or (without one) the screen.
  const choose = (app, probe, more) => app.page(async (hwnd, more) => {
    const sources = await window.gameshare.listSources({ thumbs: false });
    const source = sources.find((s) => (hwnd ? s.id.startsWith(`window:${hwnd}:`) : s.kind === 'screen'));
    if (!source) throw new Error('not in the picker');
    const pick = { id: source.id, name: source.name, kind: source.kind, audio: false, mode: 'game', quality: '1080p60', ...more };
    openPicker = async () => pick;
  }, [probe ? probe.hwnd : null, more || {}]);

  async function share(app, probe, more) {
    await choose(app, probe, more);
    await app.page(() => startShare());
  }

  const captureOf = (app) => app.page(() => state.capture && { kind: state.capture.kind, why: state.capture.why });
  const NATIVE = { kind: 'native', why: null };

  // The friend shows the shared screen as big as it gets, or the sharer would
  // send a smaller picture.
  const watch = (friend) => friend.until('the shared screen', () => {
    const id = [...tiles.keys()].find((k) => k !== 'me');
    if (id) setCinema(id);
    return !!id;
  }, 15_000);

  // What the friend decodes, over 3 s: { height, fps }, or null without a screen.
  const received = (friend) => friend.page(async () => {
    const look = async () => {
      const p = [...state.peers.values()].find((q) => q.screenIn);
      const pc = p && p.screenIn.peerConnection;
      return pc && [...(await pc.getStats()).values()].find((r) => r.type === 'inbound-rtp' && r.kind === 'video');
    };
    const before = await look();
    await new Promise((done) => setTimeout(done, 3000));
    const after = await look();
    if (!before || !after) return null;
    return { height: after.frameHeight, fps: Math.round((after.framesDecoded - before.framesDecoded) * 1000 / (after.timestamp - before.timestamp)) };
  });

  // Waits until the friend decodes that many pictures a second, that tall.
  async function sees(t, friend, height, least, most = Infinity) {
    let got = null;
    const good = async () => {
      got = await received(friend);
      return got && got.height === height && got.fps >= least && got.fps <= most;
    };
    try { await until('the picture', good, 25_000); } catch (e) {
      throw new Error(`the friend should get ${height}p at ${least} fps or more${most < Infinity ? `, up to ${most}` : ''}; got ${JSON.stringify(got)}`, { cause: e });
    }
    t.notes.push(`${got.height}p ${got.fps} fps`);
  }

  const encoder = (app) => app.page(async () => {
    const p = [...state.peers.values()].find((q) => q.screenOut);
    const s = p && await callStats(p.screenOut, 'out');
    return s ? { hw: s.hw, impl: s.impl } : null;
  });
  async function usesHardware(t, app) {
    const got = await encoder(app);
    assert.equal(got && got.hw, true, `not the hardware encoder: ${JSON.stringify(got)}`);
    t.notes.push(got.impl);
  }

  // Keeps every screen call the app places in window.placed, runs the rest of
  // a scenario, and adds the encoder and the calls to whatever goes wrong in it.
  async function watchingCalls(app, rest) {
    await app.page(() => {
      window.placed = [];
      window.realStats = callStats; // a scenario may replace it
      const send = sendScreenTo;
      sendScreenTo = (p) => {
        const before = p.screenOut;
        send(p);
        if (p.screenOut && p.screenOut !== before) window.placed.push(p.screenOut);
      };
    });
    try { await rest(); } catch (e) {
      const now = await app.page(async () => {
        const s = await window.realStats(window.placed.at(-1), 'out');
        return { calls: window.placed.length, encoder: s && { hw: s.hw ?? 'not reported', impl: s.impl, state: s.state } };
      }).catch((e2) => ({ unknown: e2.message }));
      throw new Error(`${e.message}; the sharer says ${JSON.stringify(now)}`, { cause: e });
    }
  }

  // The share is over, or never began: nothing of it is left running.
  async function nothingLeft(app) {
    await app.until('the share to be over', () => !state.screen && !state.shareStarting && !state.capture && !warmPair && !tiles.has('me'), 15_000);
    await until('the helper to quit', async () => (await app.helpers()).running === 0, 3000);
  }

  const scenarios = {
    async share(t) {
      const { probe, me, friend } = await room(t, 1920, 1080);
      await share(me, probe);
      assert.deepEqual(await captureOf(me), NATIVE);
      assert.equal(await me.page(() => warmPair), null); // the voice call will do
      assert.deepEqual(await me.helpers(), { started: 1, running: 1 });
      await watch(friend);
      await sees(t, friend, 1080, 55);
      await usesHardware(t, me);
      await me.page(() => { stopShare(); });
      await nothingLeft(me);
    },

    async alone(t) {
      const [probe, me, friend] = await Promise.all([openProbe(t, 1920, 1080), openApp(t, 'Host'), openApp(t, 'Friend', FRIEND_APP)]);
      const code = await createRoomIn(me);
      await share(me, probe);
      assert.deepEqual(await captureOf(me), NATIVE);
      assert.equal(await me.page(() => warmPair && warmPair[0].connectionState), 'connected');
      await wait(5000);
      await join(friend, code, me);
      await watch(friend);
      await sees(t, friend, 1080, 55);
      await usesHardware(t, me);
      await me.page(() => { stopShare(); });
      await nothingLeft(me);
    },

    // A call on the software encoder is placed again, once. Chromium may not give
    // us one, so the page is told that the first call is: at its first look
    // nothing is known yet, from the second on it's software.
    async redo(t) {
      const { probe, me, friend } = await room(t, 1920, 1080);
      await watchingCalls(me, async () => {
        await me.page(() => {
          prefs.hwEncoder = true;
          let looks = 0;
          callStats = async (call, dir) => {
            const s = await window.realStats(call, dir);
            if (s && call === window.placed[0]) s.hw = ++looks === 1 ? undefined : false;
            return s;
          };
        });
        await share(me, probe);
        assert.deepEqual(await captureOf(me), NATIVE);
        await watch(friend);
        await me.until('the call to be placed again', () => window.placed.length > 1, 20_000);
        await sees(t, friend, 1080, 55);
        await wait(3000); // past the look at the second call's encoder
        await usesHardware(t, me);
        assert.deepEqual(await me.page(() => [window.placed.length, prefs.hwEncoder]), [2, true]);
        // Still on software after that: no third call, and no more redoing.
        await me.page(async () => {
          callStats = async () => ({ hw: false });
          const p = [...state.peers.values()].find((q) => q.screenOut);
          await checkEncoder(p, p.screenOut);
        });
        assert.deepEqual(await me.page(() => [window.placed.length, prefs.hwEncoder]), [2, false]);
      });
    },

    // Which encoder does Chromium give without the warm-up? Any answer will do.
    // (prefs.hwEncoder is off in a new profile, so the call isn't placed again.)
    async 'no-warmup'(t) {
      const [probe, me, friend] = await Promise.all([openProbe(t, 1920, 1080), openApp(t, 'Host'), openApp(t, 'Friend', FRIEND_APP)]);
      const code = await createRoomIn(me);
      await watchingCalls(me, async () => {
        await me.page(() => { warmEncoder = async () => {}; });
        await share(me, probe);
        assert.deepEqual(await captureOf(me), NATIVE);
        await wait(5000);
        await join(friend, code, me);
        await watch(friend);
        await until('Chromium to report the encoder', async () => { const e = await encoder(me); return e && e.hw != null; }, 20_000);
        const got = await until('a picture', async () => { const r = await received(friend); return r && r.fps > 0 && r; }, 15_000);
        const { hw, impl } = await encoder(me);
        t.notes.push(`${hw ? 'hardware' : 'software'}: ${impl}`, `${got.height}p ${got.fps} fps`, `${await me.page(() => window.placed.length)} call(s)`);
      });
    },

    async 'closed-early'(t) {
      const { probe, me, friend } = await room(t, 640, 360);
      await friend.page(() => {
        const real = noteSharing;
        noteSharing = (p, sharing) => { if (sharing) window.sawShare = true; real(p, sharing); };
      });
      await choose(me, probe);
      await probe.close();
      await me.page(() => startShare());
      await nothingLeft(me);
      assert.equal((await me.helpers()).started, 1); // it was tried
      assert.equal(await me.page(() => document.querySelectorAll('#toasts .toast.err:not(.out)').length), 0);
      await wait(500); // time for a message to get there
      assert.equal(await friend.page(() => !!window.sawShare), false, 'the friend was told about a share');
    },

    async closed(t) {
      const { probe, me, friend } = await room(t, 640, 360);
      await share(me, probe);
      assert.deepEqual(await captureOf(me), NATIVE);
      await watch(friend);
      await probe.close();
      await nothingLeft(me);
      await friend.until('the screen to go away', () => tiles.size === 0 && ![...state.peers.values()].some((p) => p.sharing));
    },

    async left(t) {
      const [probe, me] = await Promise.all([openProbe(t, 640, 360), openApp(t, 'Host')]);
      // Both moments are short, so each is held open until the test lets go.
      await me.page(() => {
        window.hold = Promise.withResolvers();
        const warm = window.realWarm = warmEncoder;
        warmEncoder = async () => { await warm(); await window.hold.promise; };
        const begin = window.realStart = winCapture.start;
        // Only its success waits: a refusal goes through at once, as it does for real.
        winCapture.start = async (...args) => {
          const track = await begin(...args);
          window.gotPicture = true;
          await window.hold.promise;
          return track;
        };
      });
      const begin = async () => {
        await createRoomIn(me);
        await choose(me, probe);
        await me.page(() => { startShare(); });
      };
      // Looks and leaves in one go, so nothing can change in between.
      const leaveNow = () => me.page(() => {
        const was = { setUp: state.shareStarting, sharing: !!state.screen, warming: !!warmPair, picture: !!window.gotPicture };
        leave();
        return was;
      });

      await begin();
      await me.until('the warm-up', () => !!warmPair);
      let was = await leaveNow();
      assert.deepEqual(was, { setUp: 'capturing', sharing: false, warming: true, picture: false }, 'missed the warm-up');
      await me.page(() => { window.hold.resolve(); });
      await nothingLeft(me);
      assert.equal((await me.helpers()).started, 0);

      await me.page(() => { warmEncoder = window.realWarm; window.hold = Promise.withResolvers(); });
      await begin();
      await until('the helper to start', async () => (await me.helpers()).running === 1);
      was = await leaveNow();
      t.notes.push(`left ${was.picture ? 'after' : 'before'} the first picture`);
      assert.equal(was.setUp, 'capturing', 'missed the helper starting');
      assert.equal(was.sharing, false, 'missed the helper starting');
      // Still held: it's leaving itself that ends the helper.
      await until('the helper to quit', async () => (await me.helpers()).running === 0, 3000);
      await me.page(() => { window.hold.resolve(); });
      await nothingLeft(me);
      assert.equal((await me.helpers()).started, 1);

      // The share button works again.
      await me.page(() => { winCapture.start = window.realStart; });
      await createRoomIn(me);
      await share(me, probe);
      assert.deepEqual(await captureOf(me), NATIVE);
    },

    async quality(t) {
      const { probe, me, friend } = await room(t, 1920, 1080);
      await share(me, probe);
      assert.deepEqual(await captureOf(me), NATIVE);
      await watch(friend);
      await sees(t, friend, 1080, 55);
      await me.page(() => setQuality('720p30'));
      await sees(t, friend, 720, 25, 32);
      // The size sent to each friend is worked out from this one.
      assert.equal(await me.page(() => state.screen.getVideoTracks()[0].getSettings().height), 720);
      await me.page(() => setQuality('1080p60'));
      await sees(t, friend, 1080, 55);
      assert.deepEqual(await captureOf(me), NATIVE);
      assert.equal((await me.helpers()).started, 1);
    },

    async sound(t) {
      const { probe, me, friend } = await room(t, 640, 360);
      await share(me, probe, { audio: true });
      assert.deepEqual(await captureOf(me), NATIVE);
      await watch(friend);
      assert.equal(await friend.page(() => [...tiles.values()][0].video.srcObject.getTracks().map((k) => k.kind).sort().join()), 'audio,video');
    },

    async screen(t) {
      const me = await openApp(t, 'Host'); // alone: the picture goes nowhere
      await createRoomIn(me);
      await share(me, null, { quality: '720p30' });
      assert.deepEqual(await captureOf(me), { kind: 'compatible', why: null });
      assert.equal((await me.helpers()).started, 0);
      await me.page(() => { stopShare(); });
      await nothingLeft(me);
    },

    async compatible(t) {
      const { probe, me, friend } = await room(t, 640, 360);
      await me.page(() => { prefs.capture = 'compatible'; });
      await share(me, probe);
      assert.deepEqual(await captureOf(me), { kind: 'compatible', why: null });
      await watch(friend);
      assert.equal((await me.helpers()).started, 0);
      await me.page(() => { stopShare(); });
      await nothingLeft(me);
    },
  };

  if (require.main !== module) {
    return { electron, PROBE, wait, until, start, openApp, createRoomIn, join, share, captureOf, watch, nothingLeft };
  }

  async function run(name) {
    const t = { over: false, cleanup: [], log: [], notes: [], signal: await startSignal() };
    const from = Date.now();
    let limit;
    try {
      await Promise.race([scenarios[name](t), new Promise((_, failed) => {
        limit = setTimeout(() => failed(new Error(`not done after ${LIMIT / 1000} s`)), LIMIT);
      })]);
      console.log(`ok    ${name} (${Math.round((Date.now() - from) / 1000)} s)${t.notes.map((n) => ` · ${n}`).join('')}`);
      return true;
    } catch (e) {
      console.log(`FAIL  ${name}: ${e.message}`);
      for (const line of t.log.slice(-15)) console.log(`      ${line}`);
      return false;
    } finally {
      clearTimeout(limit);
      t.over = true;
      await Promise.all(t.cleanup.map((close) => close()));
      t.signal.close();
    }
  }

  (async () => {
    const unknown = names.find((n) => !Object.hasOwn(scenarios, n));
    if (unknown) throw new Error(`no scenario "${unknown}". There are: ${Object.keys(scenarios).join(', ')}`);
    if (process.platform !== 'win32') throw new Error('needs Windows');
    if (!electron) throw new Error('no Electron here: run npm install, or set ELECTRON_EXE');
    let failed = 0;
    for (const name of names.length ? names : Object.keys(scenarios).filter((n) => n !== 'screen')) if (!(await run(name))) failed++;
    process.exitCode = failed ? 1 : 0;
  })().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
