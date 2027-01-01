// The real app, several at once in one room, on a matchmaking server of our own:
//
//   node test/app/room.js [<scenario> ...]       no names: all but "screen",
//                                                which captures your whole screen
//     --friend-app <folder>   run the friends from another copy of GameShare,
//                             such as a checkout of an older version
//     --show                  show the GameShare windows (they stay hidden)
//     --pictures <folder>     save pictures of Settings → Sharing there, one per
//                             language, to look at (nothing else runs, unless named).
//                             Shows the GameShare window for a few seconds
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
  const PICTURES = option('--pictures', 1);
  if (PICTURES) names.push('pictures');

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
    return { hwnd, still: (on) => child.stdin.write(`still ${on ? 'on' : 'off'}\n`), close: () => { child.stdin.write('close\n'); return exited; } };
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

    /* What the person sees */

    async setting(t) {
      const [probe, me] = await Promise.all([openProbe(t, 640, 360), openApp(t, 'Host')]);
      const pick = (value) => me.page((value) => {
        $('#captureSelect').value = value;
        $('#captureSelect').dispatchEvent(new Event('change'));
      }, [value]);
      const now = () => me.page(() => [$('#captureSelect').value, prefs.capture, JSON.parse(localStorage.getItem('gs-prefs')).capture, prefs.captureCrashes]);

      // Only on Windows. (The same function, told that this is another system.)
      const shown = () => me.page(() => !$('#captureRow').classList.contains('hidden'));
      const code = await me.page(() => String(updateControls));
      await me.page(`() => ((window) => (${code})())({ gameshare: { platform: 'darwin' } })`);
      assert.equal(await shown(), false);
      await me.page(() => { updateControls(); });
      assert.equal(await shown(), true);

      // The second crash changes it. Changed back, the count starts again, but
      // after a crash there's no native capture until GameShare is reopened, and
      // the person is told. The notice of the second crash isn't true any more.
      // -> [toasts about reopening, is that notice there?, toasts about the next share]
      const told = () => me.page(() => {
        const count = (text) => [...document.querySelectorAll('#toasts .toast-msg')].filter((m) => m.textContent === text).length;
        return [count(tr('Automatic capture comes back when you reopen GameShare.')), notices.has('capture'), count(tr('Applies from your next share.'))];
      });
      await me.page(() => { prefs.captureCrashes = 1; nativeFailedAt = performance.now(); blameCapture(); });
      assert.deepEqual(await now(), ['compatible', 'compatible', 'compatible', 2]);
      assert.deepEqual(await told(), [0, true, 0]);
      await pick('auto');
      assert.deepEqual(await now(), ['auto', 'auto', 'auto', 0]);
      assert.deepEqual(await told(), [1, false, 0]);
      assert.equal(await me.page(() => wantsNative({ kind: 'window' })), false);
      assert.match(await me.page(() => diagnostics()), /Window capture: automatic \(native capture off until GameShare is reopened/);

      // Opening the page again reads the settings as opening GameShare does.
      await pick('compatible');
      await me.page(() => { sessionStorage.removeItem('gs-gpu-crashed'); });
      await me.main(async () => {
        const contents = await page;
        const loaded = new Promise((done) => contents.once('did-finish-load', done));
        contents.reload();
        await loaded;
      });
      await me.until('the version', () => !!state.version);
      assert.deepEqual(await now(), ['compatible', 'compatible', 'compatible', 0]);

      // A change counts from the next share on.
      const next = async () => {
        await me.page(() => { stopShare(); });
        await nothingLeft(me);
        await share(me, probe);
      };
      await me.page(() => { $('#nameInput').value = 'Host'; });
      await createRoomIn(me);
      await pick('auto');
      assert.deepEqual(await told(), [0, false, 0]); // no crash since the reload, and not sharing yet
      await share(me, probe);
      await pick('compatible');
      assert.deepEqual(await told(), [0, false, 1]);
      await wait(300);
      assert.deepEqual(await captureOf(me), NATIVE);
      await next();
      assert.deepEqual(await captureOf(me), { kind: 'compatible', why: null });
      await pick('auto');
      await wait(300);
      assert.deepEqual(await captureOf(me), { kind: 'compatible', why: null });
      await next();
      assert.deepEqual(await captureOf(me), NATIVE);
      assert.equal((await me.helpers()).started, 2);
      // Sharing, and after a crash: only the one about reopening.
      await me.page(() => { $('#toasts').replaceChildren(); state.gpuCrashed = true; });
      await pick('auto');
      assert.deepEqual(await told(), [1, false, 0]);
    },

    // 1080p, to get the hardware encoder: only its times count.
    async stats(t) {
      const { probe, me, friend } = await room(t, 1920, 1080);
      await me.page(() => {
        window.encodes = [];
        const real = encoderBusy;
        encoderBusy = (sample) => { window.encodes.push(sample); return real(sample); };
      });
      await share(me, probe);
      assert.deepEqual(await captureOf(me), NATIVE);
      await watch(friend);
      // My preview's numbers, then what a small preview says about the share.
      const preview = (lang) => me.page(async (lang) => {
        setLanguage(lang);
        await updateStats();
        return [tiles.get('me').tile.querySelector('.tile-stats').textContent, describeShare(null, true)];
      }, [lang]);
      for (const text of await preview('en')) assert.match(text, /native capture/);
      for (const text of await preview('pt')) assert.match(text, /captura nativa/);
      assert.match(await me.page(() => diagnostics()), /My share: .*native capture/);

      await me.until('the encoder\'s time per picture', () => window.encodes.some((s) => s.encodeMs), 15_000);
      const { fps, encodeMs } = await me.page(() => window.encodes.find((s) => s.encodeMs));
      assert.equal(fps, 60);
      assert.ok(encodeMs > 0.2 && encodeMs < 500, `not in milliseconds? ${encodeMs}`);
      t.notes.push(`${encodeMs.toFixed(1)} ms per picture`);

      // Only to know: how long a picture takes while the window stands still.
      probe.still(true);
      await wait(1000);
      const still = await me.page(async () => {
        const pc = [...state.peers.values()].find((p) => p.screenOut).screenOut.peerConnection;
        const look = async () => [...(await pc.getStats()).values()].find((r) => r.type === 'outbound-rtp' && r.kind === 'video');
        const before = await look();
        await new Promise((done) => setTimeout(done, 5000));
        const after = await look();
        const pictures = after.framesEncoded - before.framesEncoded;
        return { fps: pictures / 5, ms: pictures ? ((after.totalEncodeTime - before.totalEncodeTime) * 1000) / pictures : 0 };
      });
      t.notes.push(`standing still: ${still.ms.toFixed(1)} ms, ${still.fps.toFixed(1)} fps`);
      probe.still(false);

      await killHelper(me);
      await me.until('the swap', SWAPPED);
      const { why } = await captureOf(me);
      for (const text of await preview('en')) {
        assert.match(text, /compatible capture/);
        assert.ok(!text.includes(why), `too much for a preview: ${text}`);
      }
      for (const text of await preview('pt')) assert.match(text, /captura compatível/);
      const report = await me.page(() => diagnostics());
      assert.match(report, /My share: .*compatible capture/);
      assert.ok(report.includes(`native capture failed: ${why}`), report);
      // There is only one way to capture a whole screen: nothing to say.
      assert.doesNotMatch(await me.page(() => {
        const { pick } = state.capture;
        state.capture.pick = { ...pick, kind: 'screen' };
        const text = describeShare(null, false, trEn);
        state.capture.pick = pick;
        return text;
      }), /capture/);
    },

    // Made-up numbers and a made-up clock: nothing is shared.
    async 'limit-notice'(t) {
      const me = await openApp(t, 'Host');
      // Samples are [second, ms per picture, fps]. At which seconds is it true?
      const busy = (samples) => me.page((samples) => {
        resetShareWatch();
        return samples.filter(([at, encodeMs, fps]) => encoderBusy({ fps, encodeMs, now: at * 1000 })).map(([at]) => at);
      }, [samples]);
      const every3s = (from, to, encodeMs, fps = 60) => Array.from({ length: (to - from) / 3 + 1 }, (_, i) => [from + 3 * i, encodeMs, fps]);
      assert.deepEqual(await busy(every3s(0, 9, 21)), []);
      assert.deepEqual(await busy(every3s(0, 60, 21)), [12]);
      assert.deepEqual(await busy(every3s(0, 60, 20)), []);
      assert.deepEqual(await busy(every3s(0, 60, 40, 30)), []);
      for (const pause of [19, null]) { // null: not known
        assert.deepEqual(await busy([...every3s(0, 9, 21), [12, pause, 60], ...every3s(15, 24, 21)]), []);
        assert.deepEqual(await busy([...every3s(0, 9, 21), [12, pause, 60], ...every3s(15, 60, 21)]), [27]);
      }

      // The whole way, from a viewer's numbers: 15 looks, 3 s apart. At which of
      // them does the notice appear?
      const noticed = (what) => me.page(async ({ ms = 25, source = 'window', quality = '1080p60', hardware = true, fps = 60, swapAt }) => {
        resetShareWatch();
        state.quality = quality;
        state.screen = new MediaStream();
        state.capture = { kind: 'native', why: null, pick: { kind: source }, stream: state.screen };
        let look = 0, last;
        const getStats = async () => new Map([
          [1, { type: 'media-source', kind: 'video', frames: 180 * look }],
          [2, { type: 'outbound-rtp', kind: 'video', timestamp: 3000 * look, bytesSent: 1e6 * look,
                framesEncoded: 3 * fps * look, totalEncodeTime: 3 * fps * look * ms / 1000, powerEfficientEncoder: hardware }],
        ]);
        state.peers.set('x', { name: 'Friend', lost: 1, screenOut: { peerConnection: { connectionState: 'connected', getStats, getSenders: () => [] } } });
        const at = [];
        for (; look < 15; look++) {
          if (look === swapAt) state.capture.kind = 'compatible';
          await watchShare();
          const notice = notices.get('gpu-limit');
          if (notice && notice !== last) {
            at.push(look);
            window.said = [...notice.querySelectorAll('b, p')].map((n) => n.textContent);
          }
          last = notice;
        }
        state.peers.clear();
        state.screen = state.capture = null;
        resetShareWatch(); // as stopShare() does
        if (notices.size) at.push('still there');
        return at;
      }, [what]);
      // The first look has nothing to compare with, so the count starts at 1.
      for (const [lang, ...text] of [
        ['en', 'Your graphics card is at its limit',
          'Friends may see a choppy picture and your game may slow down. Share at 30 fps, or limit your game’s frame rate.'],
        ['pt', 'Sua placa de vídeo está no limite',
          'Os amigos podem ver a imagem engasgando, e seu jogo pode ficar mais lento. Compartilhe em 30 fps ou limite o fps do jogo.'],
      ]) {
        await me.page((lang) => { setLanguage(lang); }, [lang]);
        assert.deepEqual(await noticed({}), [5]);
        assert.deepEqual(await me.page(() => window.said), text);
      }
      assert.deepEqual(await noticed({ swapAt: 3 }), [8]);
      assert.deepEqual(await noticed({ swapAt: 7 }), [5]);
      assert.deepEqual(await noticed({ ms: 19 }), []);
      assert.deepEqual(await noticed({ quality: '1080p30' }), []);
      assert.deepEqual(await noticed({ hardware: false }), []); // that's the processor's time
      assert.deepEqual(await noticed({ source: 'screen' }), []);
      assert.deepEqual(await noticed({ fps: 2 }), []); // a window that stands still

      // Sharing at 30 fps is what it asks for, so then it goes away.
      assert.deepEqual(await me.page(async () => {
        state.quality = '1080p30';
        showNotice('gpu-limit', '', '');
        const open = [];
        for (const q of ['1080p60', '720p30']) { await setQuality(q); open.push(notices.has('gpu-limit')); }
        return open;
      }), [true, false]);
    },

    async pictures(t) {
      assert.ok(PICTURES, 'say where to save them: --pictures <folder>');
      const fileOf = (lang) => path.resolve(PICTURES, `sharing-${lang}.png`);
      fs.mkdirSync(PICTURES, { recursive: true });
      for (const lang of ['en', 'pt']) fs.rmSync(fileOf(lang), { force: true }); // none from an earlier run, if this one fails
      const me = await openApp(t, 'Host');
      await createRoomIn(me);
      // Hidden windows hand out pictures of what they showed earlier.
      await me.main(async () => { require('electron').BrowserWindow.fromWebContents(await page).showInactive(); });

      // So each picture has to show a mark that the page puts in its corner, in a
      // new color, once everything else is in place: an older one doesn't have it.
      const take = async (name, color) => {
        const mark = await me.page((color) => {
          const mark = $('#testMark') || document.body.appendChild(el('div'));
          mark.id = 'testMark';
          mark.style.cssText = `position: fixed; top: 0; right: 0; width: 24px; height: 24px; z-index: 2147483647; pointer-events: none; background: rgb(${color})`;
          const box = mark.getBoundingClientRect();
          return { x: box.x + 12, y: box.y + 12, page: innerWidth };
        }, [color]);
        await until(`a picture of "${name}" that isn't an old one`, () => me.main(async (name, [r, g, b], mark) => {
          const image = await (await page).capturePage();
          const pixels = image.toBitmap(); // blue, green, red, alpha
          if (!pixels.length) return false;
          const size = image.getSize();
          const line = Math.round(size.width * Math.sqrt(pixels.length / 4 / (size.width * size.height)));
          const scale = line / mark.page; // the picture's pixels per pixel of the page
          const at = (Math.floor(mark.y * scale) * line + Math.floor(mark.x * scale)) * 4;
          // (The monitor's color profile may change them a little.)
          if ([b, g, r].some((value, i) => Math.abs(pixels[at + i] - value) > 80)) return false;
          (globalThis.shots ||= {})[name] = { image, pixels, line, scale };
          return true;
        }, [name, color, mark]), 5000);
      };
      // How much of that part of the page looks different in two pictures, 0 to 1.
      const difference = (one, other, box) => me.main((one, other, { x, y, width, height }) => {
        const a = globalThis.shots[one], b = globalThis.shots[other];
        if (a.line !== b.line || a.pixels.length !== b.pixels.length) throw new Error('the window changed size');
        let all = 0, different = 0;
        for (let row = Math.ceil(y * a.scale); row < Math.floor((y + height) * a.scale); row++) {
          for (let col = Math.ceil(x * a.scale); col < Math.floor((x + width) * a.scale); col++) {
            const at = (row * a.line + col) * 4;
            all++;
            if ([0, 1, 2].some((i) => Math.abs(a.pixels[at + i] - b.pixels[at + i]) > 24)) different++;
          }
        }
        return all ? different / all : 0;
      }, [one, other, box]);

      // Shows the setting in that language. What's wrong with what the page shows,
      // what is cut off, and where the row is.
      const open = (...what) => me.page(async (lang, title, choice) => {
        setLanguage(lang);
        const menu = $('#settingsMenu'), row = $('#captureRow'), select = $('#captureSelect');
        row.scrollIntoView({ block: 'nearest' });
        await Promise.all(menu.getAnimations().map((a) => a.finished)); // it fades in
        const wrong = [], cut = [];
        const check = (ok, what) => { if (!ok) wrong.push(what); };
        const [name, text] = [row.querySelector('b'), row.querySelector('small')];
        check(!menu.classList.contains('hidden') && !$('#page-sharing').classList.contains('hidden'), 'Settings → Sharing is not open');
        check(document.documentElement.lang.startsWith(lang), `the page is in ${document.documentElement.lang}`);
        check(name.textContent === title, `the title is "${name.textContent}"`);
        check(select.selectedOptions[0].text === choice, `the choice is "${select.selectedOptions[0].text}"`);
        const box = row.getBoundingClientRect(), around = menu.getBoundingClientRect();
        check(box.height > 0 && box.top >= Math.max(0, $('#settingsMenu .menu-tabs').getBoundingClientRect().bottom) && box.bottom <= Math.min(innerHeight, around.bottom)
          && box.left >= Math.max(0, around.left) && box.right <= Math.min(innerWidth, around.right), 'the row is not all in sight');
        for (const part of [name, text, select]) {
          const r = part.getBoundingClientRect();
          check(row.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)), `something covers the ${part.tagName}`);
        }

        for (const part of [row, name, text]) {
          if (part.scrollWidth > part.clientWidth + 1 || part.scrollHeight > part.clientHeight + 1) cut.push(part.tagName);
        }
        // A select doesn't tell, so measure its texts.
        const style = getComputedStyle(select), pen = document.createElement('canvas').getContext('2d');
        pen.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const free = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20; // less its arrow
        for (const o of select.options) if (pen.measureText(o.text).width > free) cut.push(`"${o.text}"`);
        return { wrong, cut, box: { x: box.x, y: box.y, width: box.width, height: box.height } };
      }, what);

      await take('before', [255, 0, 255]);
      await me.page(() => { openSettings(); showSettingsTab('sharing'); });
      const cutOff = [];
      let last = 'before';
      for (const [lang, color, ...words] of [
        ['en', [0, 255, 255], 'Window capture', 'Automatic capture'],
        ['pt', [255, 255, 0], 'Captura de janelas', 'Captura automática'],
      ]) {
        const { wrong, cut, box } = await open(lang, ...words);
        assert.ok(!wrong.length, `${lang}: not what should be pictured: ${wrong.join('; ')}`);
        await take(lang, color);
        for (const other of new Set(['before', last])) {
          const part = await difference(lang, other, box);
          assert.ok(part > 0.01, `the setting looks the same in "${lang}" and "${other}" (${(part * 100).toFixed(2)}% differs)`);
        }
        last = lang;
        const file = fileOf(lang);
        await me.main((lang, file) => { require('node:fs').writeFileSync(file, globalThis.shots[lang].image.toPNG()); }, [lang, file]);
        t.notes.push(file);
        if (cut.length) cutOff.push(`${lang}: ${cut.join(', ')}`);
      }
      assert.ok(!cutOff.length, `cut off: ${cutOff.join('; ')} (the pictures are in ${PICTURES})`);
      t.notes.push('nothing cut off');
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
    // (empty: an unset variable. Without this, all the scenarios would run.)
    if (PICTURES !== null && !PICTURES) throw new Error('usage: node test/app/room.js --pictures <folder>');
    const unknown = names.find((n) => !Object.hasOwn(scenarios, n));
    if (unknown) throw new Error(`no scenario "${unknown}". There are: ${Object.keys(scenarios).join(', ')}`);
    if (process.platform !== 'win32') throw new Error('needs Windows');
    if (!electron) throw new Error('no Electron here: run npm install, or set ELECTRON_EXE');
    let failed = 0;
    for (const name of names.length ? names : Object.keys(scenarios).filter((n) => n !== 'screen' && n !== 'pictures')) if (!(await run(name))) failed++;
    process.exitCode = failed ? 1 : 0;
  })().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
