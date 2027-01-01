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
    const script = String((rest[0] || [])[0]); // of a stand-in helper
    if (/^GameShareCapture/i.test(path.basename(command)) || path.basename(script) === 'fake-helper.js') helpers.push(child);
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
      const { id, code, here } = JSON.parse(line);
      const reply = { id };
      try {
        reply.value = here ? await eval(here) // with `app` and `helpers` in reach
          : code ? await (await page).executeJavaScript(code)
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
    const ask = (code, ms, where = 'code') => new Promise((done, failed) => {
      if (gone) { failed(new Error(`${name}'s app closed`)); return; }
      const id = ++requests;
      const late = setTimeout(() => { waiting.delete(id); failed(new Error(`${name}'s app didn't answer in ${ms} ms: ${code}`)); }, ms);
      waiting.set(id, {
        done: (value) => { clearTimeout(late); done(value); },
        failed: (e) => { clearTimeout(late); failed(e); },
      });
      child.stdin.write(JSON.stringify({ id, [where]: code }) + '\n');
    });
    const app = {
      // Runs a function in the app's page, where GameShare's own are in reach.
      page: (fn, args = [], ms = 20_000) => ask(`(${fn})(...${JSON.stringify(args)})`, ms),
      until: (what, fn, ms) => until(`${what} (${name})`, () => app.page(fn), ms),
      // Runs one in its main process, inside runApp() above.
      main: (fn, args = []) => ask(`(${fn})(...${JSON.stringify(args)})`, 5000, 'here'),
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

  /* When the native capture fails */

  // The next share runs this program instead of the real helper. fake-helper.js
  // does what `plan` says.
  const FAKE = path.join(ROOT, 'test', 'capture', 'fake-helper.js');
  const useHelper = (app, file, plan) => app.main((file, plan) => {
    process.env.GAMESHARE_CAPTURE_HELPER = file;
    process.env.FAKE_CAPTURE = plan;
  }, [file, JSON.stringify(plan || {})]);

  const killHelper = (app) => app.main(() => { helpers.at(-1).kill(); });
  // (getAppMetrics only lists this app's own processes.)
  const killGpu = (app) => app.main(() => { process.kill(app.getAppMetrics().find((m) => m.type === 'GPU').pid); });
  // Says that it died, without touching it.
  const sayGpuGone = (app) => app.main(() => { app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 1 }); });

  const errors = (app) => app.page(() => document.querySelectorAll('#toasts .toast.err:not(.out)').length);
  const refuseCapture = (app) => app.page(() => { navigator.mediaDevices.getDisplayMedia = async () => { throw new Error('refused'); }; });

  // Today's capture opens, but stays out of the share until window.hold is resolved.
  const holdSwap = (app) => app.page(() => {
    window.hold = Promise.withResolvers();
    const open = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getDisplayMedia = async (...args) => {
      const stream = await open(...args);
      window.held = stream.getVideoTracks()[0];
      await window.hold.promise;
      return stream;
    };
  });

  // Runs `then` in the page as soon as the native capture of the current share is
  // lost: the swap has begun, and waits its second.
  const whenLost = (app, then) => app.page(`() => {
    const lost = winCapture.onLost;
    winCapture.onLost = (...args) => { lost(...args); (${then})(); };
  }`);

  // How long today's capture may take to open in a swap, instead of SWAP_MS.
  const swapLimit = (app, ms) => app.page((limit) => {
    const real = window.setTimeout;
    window.setTimeout = (run, ms, ...args) => real(run, ms === SWAP_MS ? limit : ms, ...args);
  }, [ms]);

  // Runs in the page: today's capture has taken the native one's place.
  const SWAPPED = () => !!state.screen && !(state.screen.getVideoTracks()[0] instanceof MediaStreamTrackGenerator);

  // Sharing with today's capture, because the native one failed. Nobody is told.
  async function fellBack(t, app) {
    const got = await captureOf(app);
    assert.ok(got && got.kind === 'compatible' && got.why, `should have fallen back: ${JSON.stringify(got)}`);
    assert.equal(await errors(app), 0);
    await until('the helper to quit', async () => (await app.helpers()).running === 0, 3000);
    t.notes.push(`why: ${got.why}`);
  }

  // The friend decodes ten pictures more than now.
  async function picturesCome(friend, ms) {
    const decoded = () => friend.page(async () => {
      const p = [...state.peers.values()].find((q) => q.screenIn);
      const pc = p && p.screenIn.peerConnection;
      const r = pc && [...(await pc.getStats()).values()].find((s) => s.type === 'inbound-rtp' && s.kind === 'video');
      return (r && r.framesDecoded) || 0;
    });
    const before = await decoded();
    await until('new pictures at the friend', async () => await decoded() >= before + 10, ms);
  }

  // The native capture fails before its first picture.
  async function startsCompatible(t, file, plan) {
    const { probe, me, friend } = await room(t, 640, 360);
    await useHelper(me, file, plan);
    await choose(me, probe);
    const from = Date.now();
    await me.page(() => startShare());
    const took = Date.now() - from;
    await fellBack(t, me);
    assert.ok(took < 5000, `it took ${took} ms`);
    t.notes.push(`${took} ms`);
    await watch(friend);
    await picturesCome(friend, 10_000);
  }

  // Breaks the native capture during a share: in `ms` the friend has to get
  // pictures again, through the same call.
  async function swaps(t, me, friend, ms, breakIt) {
    assert.deepEqual(await captureOf(me), NATIVE);
    await watch(friend);
    await picturesCome(friend, 15_000);
    const callOf = () => [...state.peers.values()].map((p) => p.screenOut || p.screenIn).find(Boolean);
    for (const app of [me, friend]) await app.page(`() => { window.theCall = (${callOf})(); }`);
    await whenLost(me, () => { window.lostAt = performance.now(); });
    await me.page(() => {
      const open = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getDisplayMedia = (...args) => { window.askedAt = performance.now(); return open(...args); };
    });
    const from = Date.now();
    await breakIt();
    await me.until('the swap', SWAPPED, ms);
    await picturesCome(friend, ms - (Date.now() - from));
    t.notes.push(`pictures again after ${((Date.now() - from) / 1000).toFixed(1)} s`);
    for (const app of [me, friend]) assert.equal(await app.page(`() => window.theCall === (${callOf})()`), true, 'the call was replaced');
    const waited = Math.round(await me.page(() => window.askedAt - window.lostAt));
    assert.ok(waited >= 900, `today's capture was asked for after ${waited} ms`);
    await fellBack(t, me);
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

    'no-helper': (t) => startsCompatible(t, path.join(ROOT, 'test', 'no-such-helper.exe')),

    'silent-helper': (t) => startsCompatible(t, FAKE, { start: ['T 1 640 360 4 8 12 16 20 24 28 32'] }),

    // Handles that are nobody's: too high for a process to have that many.
    'import-fails': (t) => startsCompatible(t, FAKE, {
      start: [`T 1 640 360${' 2147483632'.repeat(8)}`, ...Array.from({ length: 40 }, (_, i) => `F 1 ${i % 8} ${i * 16667}`)]
    }),

    async 'helper-dies'(t) {
      const { probe, me, friend } = await room(t, 640, 360);
      await share(me, probe);
      await swaps(t, me, friend, 5000, () => killHelper(me));
    },

    async 'helper-stalls'(t) {
      const { probe, me, friend } = await room(t, 640, 360);
      await sayGpuGone(me); // with no capture on, that's not the capture's fault
      await share(me, probe);
      // Nothing it says gets through any more. Noticing that takes 3 s.
      await swaps(t, me, friend, 8000, () => me.main(() => { helpers.at(-1).stdout.pause(); }));
      assert.deepEqual(await me.page(() => [state.gpuCrashed, prefs.captureCrashes]), [false, 0]);
      // The graphics process dying was what was wrong, it turns out. That counts,
      // and it doesn't disturb the share.
      await sayGpuGone(me);
      await me.until('the crash to be counted', () => state.gpuCrashed && prefs.captureCrashes === 1);
      await picturesCome(friend, 5000);
      await fellBack(t, me);
      assert.equal((await me.helpers()).started, 1);
    },

    // The app's sound takes as long as the test wants, and the helper dies meanwhile.
    async 'dies-in-setup'(t) {
      const { probe, me, friend } = await room(t, 640, 360);
      await choose(me, probe, { audio: true });
      await me.page(() => {
        const real = startAppAudioTrack;
        startAppAudioTrack = async (id) => { window.atSound = true; await window.hold.promise; return real(id); };
      });
      const shareAndDie = async () => {
        await me.page(() => { window.atSound = false; window.hold = Promise.withResolvers(); startShare(); });
        await me.until('the sound to start', () => window.atSound);
        assert.deepEqual(await captureOf(me), NATIVE);
        await killHelper(me);
        await me.until('the native capture to be given up', () => !isNative());
        await me.page(() => { window.hold.resolve(); });
        await me.until('the set-up to end', () => !state.shareStarting, 15_000);
      };
      await shareAndDie();
      await fellBack(t, me);
      await watch(friend);
      await picturesCome(friend, 10_000);
      assert.equal(await friend.page(() => [...tiles.values()][0].video.srcObject.getTracks().map((k) => k.kind).sort().join()), 'audio,video');
      await me.page(() => { stopShare(); });
      await nothingLeft(me);

      // Today's capture fails too: the usual error, and no share.
      await refuseCapture(me);
      await shareAndDie();
      await nothingLeft(me);
      assert.equal(await errors(me), 1);
    },

    async 'gpu-dies'(t) {
      const { probe, me, friend } = await room(t, 640, 360);
      await share(me, probe);
      await swaps(t, me, friend, 8000, () => killGpu(me));
      assert.equal((await captureOf(me)).why, 'gpu');
      const got = await received(friend), coder = await encoder(me);
      t.notes.push(`then ${got ? got.fps : 0} fps`, `encoder ${(coder && coder.impl) || 'not reported'}`); // any will do
      assert.deepEqual(await me.page(() => [prefs.captureCrashes, prefs.capture, notices.size]), [1, 'auto', 0]);
      await me.page(() => { stopShare(); });
      await nothingLeft(me);
      await share(me, probe);
      assert.deepEqual(await captureOf(me), { kind: 'compatible', why: null });
      assert.equal((await me.helpers()).started, 1);
    },

    // Alone in the room, so the warm-up pair is there too. The quality changes
    // while the app waits for the graphics process to be back.
    async 'gpu-dies-twice'(t) {
      const [probe, me] = await Promise.all([openProbe(t, 1920, 1080), openApp(t, 'Host')]);
      await createRoomIn(me);
      await me.page(() => { prefs.captureCrashes = 1; });
      await share(me, probe);
      assert.deepEqual(await captureOf(me), NATIVE);
      assert.equal(await me.page(() => !!warmPair), true);
      await whenLost(me, () => { setQuality('720p30'); });
      await killGpu(me);
      await me.until('the swap', SWAPPED, 8000);
      await me.until('the new quality', () => state.screen.getVideoTracks()[0].getSettings().height === 720, 5000);
      await fellBack(t, me);
      await sayGpuGone(me); // dies again: nothing more to say
      await wait(300);
      assert.deepEqual(
        await me.page(() => [prefs.captureCrashes, JSON.parse(localStorage.getItem('gs-prefs')).capture, document.querySelectorAll('#toasts .notice').length, !!warmPair]),
        [2, 'compatible', 1, false]);
    },

    async 'swap-fails'(t) {
      const { probe, me, friend } = await room(t, 640, 360);
      await share(me, probe);
      assert.deepEqual(await captureOf(me), NATIVE);
      await watch(friend);
      await refuseCapture(me);
      await killHelper(me);
      await nothingLeft(me);
      assert.equal(await errors(me), 1);
      await friend.until('the screen to go away', () => tiles.size === 0 && ![...state.peers.values()].some((p) => p.sharing));
    },

    // Today's capture doesn't answer during the swap (10 s, made shorter here).
    async 'swap-hangs'(t) {
      const [probe, me] = await Promise.all([openProbe(t, 640, 360), openApp(t, 'Host')]);
      await createRoomIn(me);
      await holdSwap(me);
      await swapLimit(me, 1000);
      await share(me, probe);
      assert.deepEqual(await captureOf(me), NATIVE);
      await killHelper(me);
      await nothingLeft(me);
      assert.equal(await errors(me), 1);
      // The next share isn't held up, nor disturbed by what arrives late.
      await share(me, probe);
      assert.deepEqual(await captureOf(me), NATIVE);
      await me.page(() => { window.hold.resolve(); });
      await me.until('the late capture to be closed', () => !!window.held && window.held.readyState === 'ended');
      assert.deepEqual(await captureOf(me), NATIVE);
      assert.equal(await me.page(() => state.screen.getVideoTracks()[0].readyState), 'live');
      assert.deepEqual(await me.helpers(), { started: 2, running: 1 });
    },

    async 'stop-in-swap'(t) {
      const [probe, me] = await Promise.all([openProbe(t, 640, 360), openApp(t, 'Host')]);
      await createRoomIn(me);
      await holdSwap(me);
      const breakNow = async () => {
        assert.deepEqual(await captureOf(me), NATIVE);
        await killHelper(me);
        await me.until('the swap', () => !!window.held);
      };
      const letGo = async () => {
        await me.page(() => { window.hold.resolve(); });
        await me.until('the late capture to be closed', () => window.held.readyState === 'ended');
      };
      // Stopped while the swap waits its second: today's capture is never opened.
      await share(me, probe);
      assert.deepEqual(await captureOf(me), NATIVE);
      await whenLost(me, () => { stopShare(); });
      await killHelper(me);
      await nothingLeft(me);
      await share(me, probe); // the old swap is over by the time this one is up
      assert.equal(await me.page(() => !!window.held), false, 'it was opened anyway');

      // Stopped while it opens. Sharing again waits for the old swap to be over.
      await breakNow();
      await me.page(() => { stopShare(); });
      await nothingLeft(me);
      await me.page(() => { startShare(); });
      await wait(500);
      assert.equal((await me.helpers()).started, 2);
      await letGo();
      await me.until('the new share', () => !!state.screen && !state.shareStarting);
      assert.deepEqual(await me.helpers(), { started: 3, running: 1 });

      await me.page(() => { window.hold = Promise.withResolvers(); window.held = null; });
      await breakNow();
      await me.page(() => { leave(); });
      await letGo();
      await nothingLeft(me);
      assert.equal(await errors(me), 0);
    },

    async 'join-in-swap'(t) {
      const [probe, me, friend] = await Promise.all([openProbe(t, 640, 360), openApp(t, 'Host'), openApp(t, 'Friend', FRIEND_APP)]);
      const code = await createRoomIn(me);
      await share(me, probe);
      assert.deepEqual(await captureOf(me), NATIVE);
      await holdSwap(me);
      await swapLimit(me, 60_000); // however long the friend takes
      await killHelper(me);
      await me.until('the swap', () => !!window.held);
      await join(friend, code, me);
      await watch(friend);
      await me.page(() => { window.hold.resolve(); });
      await me.until('the swap to end', SWAPPED);
      await picturesCome(friend, 10_000);
      await fellBack(t, me);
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
