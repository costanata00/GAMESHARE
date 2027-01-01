// How today's window capture and the native one compare, measured in the real app:
//
//   node test/capture/bench.js --mode today|native [--load idle|full]
//        [--friends 1|3] [--fps 30|60] [--work <n>]          one run
//   node test/capture/bench.js --matrix <file> [--work <n>]  all the runs that the
//        decision needs, in pairs (today and native, back to back), then a table.
//        Each result goes to <file> at once: the same command again does only the
//        pairs that are missing, or that didn't go well from start to end
//     --estimate      only say what would run and for how long
//     --minutes <n>   stop after that long, whatever is going on (2; matrix: 9)
//     --show          show the GameShare windows (they stay hidden)
//
// Results are JSON, one line per run, on stdout; the rest goes to stderr. Windows
// only; Electron comes from ELECTRON_EXE, or from node_modules. It closes only
// what it opened, and if it's stopped halfway its programs quit by themselves.
//
// Everything runs on this PC: the scene (probe.js, 1920x1080), the sharer and the
// friends. With "full" the PC is barely usable. So many players on one graphics
// card make "full" worse than in real life, where friends decode on their own;
// it's the same for both modes.
//
// The scene lies past the right edge of the desktop, except for a 60 px strip. It
// is still drawn whole and presented at full rate: Chromium is told not to check
// whether windows can be seen, and the prototype got the card to 98% this way.
// Only Windows' own work of putting it on the monitor is missing. That the card is
// busy is not taken for granted: nvidia-smi has to say so, when the load is chosen
// and during each run.
//
//   sceneFps    pictures the scene draws per second while it's shared
//   sceneAlone  the same just before sharing. What sharing costs the scene is
//               judged by sceneFps / sceneAlone, so a card that got slower between
//               two runs doesn't count against either
//   received    pictures a friend decodes per second (the worst off, if several)
//   distinct    how many were different pictures, per second, for the first friend.
//               The native capture sends the same one again when the scene has no new
//               one. So this can't go above sceneFps, and only says something about
//               the capture if the scene draws clearly more than the limit: 60 fps
//               or more while it's shared. Read from the time codes, in the 5 s after
//               the other counts: reading costs the card something, and more for the
//               mode that delivers more, which would spoil sceneFps
//   unreadable, missed   pictures per second whose code couldn't be read, or that the
//               friend's page didn't get to look at: distinct may be short by these
//   encodeMs    the encoder's time per picture
//   redone      the app placed the call again, because it began in software
//   delayMs     from the scene starting to draw a picture until the friend's page
//               hands it over to be shown; median of 100. Each picture carries the time
//               (drawCode in probe.js). It includes drawing, capturing, encoding,
//               the friend's cushion (SCREEN_BUFFER_MS, 200 ms, more after freezes)
//               and decoding, but no real network, and no monitor. Both ends move
//               in steps of the monitor's refresh (7 ms at 144 Hz), and the two
//               clocks are matched to a ms or two: the same in both modes, so it
//               drops out when they're compared.
//   bufferMs    how much of it was spent in that cushion
//   height      of the picture that arrives (WebRTC shrinks it when it can't keep up)
//   gpu         % of the time the graphics card was busy
//   work        the scene's load. The runs of a matrix all have the same one.
'use strict';
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { startSignal } = require('../app/signal.js');
const { electron, PROBE, wait, until, start, openApp, createRoomIn, join, share, captureOf, watch, nothingLeft } = require('../app/room.js');

// Seconds: what things take (estimates), and the most they may take.
const OPEN = 15, OPEN_LIMIT = 50;
const CALIBRATE = 12, CALIBRATE_LIMIT = 30;
const RUN = 30, RUN_LIMIT = 60;

const ALONE_MS = 3000;
const SETTLE_MS = 8000;  // the bitrate climbs, and after 4 s the app checks its encoder
const MEASURE_MS = 8000;
const CODES_MS = 5000;   // at least, and until there are enough readings
const READINGS = 100;

// A full card: the scene alone draws a little more than the 60 fps to be shared,
// with nothing to spare. (The prototype's numbers were taken at about 71.)
const FULL = { least: 66, aim: 70, most: 75, busy: 95 };

const say = (text) => console.error(text);
const check = (ok, why) => { if (!ok) throw new Error(why); };
// Results keep three decimals: they're judged first, and shortened to be printed.
const round = (n, digits = 3) => Number(n.toFixed(digits));
const median = (list) => {
  const sorted = [...list].sort((a, b) => a - b), half = sorted.length >> 1;
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};

function within(ms, what, job) {
  let timer;
  const late = new Promise((_, failed) => {
    timer = setTimeout(() => failed(new Error(`${what}: not done after ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([job, late]).finally(() => clearTimeout(timer));
}

// % of the time the graphics card was busy, over the last moment; null if unknown.
const cardUse = () => new Promise((done) => {
  execFile('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], { timeout: 3000, windowsHide: true },
    (e, out) => { const use = parseInt(out, 10); done(e || !Number.isFinite(use) ? null : use); });
});

/* ------------------------------------------------------------ the players */

async function openScene(t) {
  let hwnd = null;
  const waiting = [];
  const { child } = start(t, [PROBE, '1920', '1080'], (line) => {
    const [kind, ...values] = line.trim().split(' ');
    if (kind === 'HWND') hwnd = values[0];
    if (kind === 'CLOCK' && waiting.length) waiting.shift()({ now: Number(values[0]), drawn: Number(values[1]) });
  });
  const send = (line) => child.stdin.write(line + '\n');
  const look = () => within(5000, 'the scene', new Promise((done) => { waiting.push(done); send('clock'); }));
  await until('the scene', () => hwnd, 15_000);
  send('code on');
  return {
    hwnd, send, look,
    async fps(ms) {
      const a = await look();
      await wait(ms);
      const b = await look();
      return sceneRate(a, b);
    },
  };
}
const sceneRate = (a, b) => (b.drawn - a.drawn) * 1000 / (b.now - a.now);

// How far a page's performance.now() is ahead of ours, from the quickest of a few
// questions. All of them tick with the PC's one high-resolution counter, so this
// stays true. Date.now() doesn't: each process works it out for itself.
async function clockOf(read) {
  let best = null;
  for (let i = 0; i < 20; i++) {
    const from = performance.now();
    const there = await read();
    const trip = performance.now() - from;
    if (!best || trip < best.trip) best = { trip, ahead: there - (from + trip / 2) };
  }
  return best;
}

// The scene and a room with everyone in it. They stay open from one run to the
// next: quicker, and both modes get the very same programs.
const newSession = async () => ({ t: { over: false, cleanup: [], log: [], notes: [], signal: await startSignal() } });

async function fill(s, count) {
  const names = Array.from({ length: count }, (_, i) => `Friend ${i + 1}`);
  const [scene, me, ...friends] = await Promise.all([openScene(s.t), openApp(s.t, 'Host'), ...names.map((name) => openApp(s.t, name))]);
  Object.assign(s, { scene, me, friends });
  const code = await createRoomIn(me);
  for (const friend of friends) await join(friend, code, me);
  await until('everyone in the room', () => me.page(
    (n) => [...state.peers.values()].filter((p) => p.greeted && health(p.voice) === 'up').length === n, [count]), 20_000);
  // Now, while the PC is idle and answers quickly.
  s.sceneClock = await clockOf(async () => (await scene.look()).now);
  s.friendClock = await clockOf(() => friends[0].page(() => performance.now()));
  say(`clocks matched to ${round((s.sceneClock.trip + s.friendClock.trip) / 2, 1)} ms or better`);
}

async function close(s) {
  s.t.over = true;
  await Promise.all(s.t.cleanup.map((one) => one()));
  s.t.signal.close();
}

// Finds the load that fills the card. Nothing is being shared yet, and the load
// isn't touched again: whatever the scene loses later is the sharing's doing.
async function calibrate(scene) {
  let work = 100, good = 0, seen = '';
  for (let step = 0; step < 18; step++) {
    scene.send(`load ${work}`);
    await wait(300);
    const fps = await scene.fps(700);
    const use = await cardUse();
    seen = `${round(fps, 0)} fps, card ${use ?? '?'}% busy`;
    if (fps < FULL.least || fps > FULL.most) {
      good = 0;
      work = Math.max(1, Math.round(work * Math.min(2.5, Math.max(0.5, fps / FULL.aim))));
    } else if (use === null) {
      throw new Error('nvidia-smi doesn\'t answer: nothing tells whether the card is full');
    } else if (use < FULL.busy) {
      good = 0;
      work = Math.ceil(work * 1.04);
    } else if (++good === 2) { // the card's own speed changes with the load: twice in a row
      say(`load: --work ${work} (${seen})`);
      return work;
    }
  }
  throw new Error(`no load fills the card; the last one, ${work}: ${seen}`);
}

/* ------------------------------------------------------------ one run */

// These four run inside the apps' pages.
const sending = async () => {
  const calls = [];
  for (const p of state.peers.values()) {
    const pc = p.screenOut && p.screenOut.peerConnection;
    const r = pc && [...(await pc.getStats()).values()].find((x) => x.type === 'outbound-rtp' && x.kind === 'video');
    if (r) calls.push({ id: r.ssrc, t: r.timestamp, frames: r.framesEncoded, ms: r.totalEncodeTime * 1000, name: r.encoderImplementation, hardware: r.powerEfficientEncoder === true, redone: !!p.encRedone });
  }
  return calls.sort((a, b) => a.id - b.id);
};
const receiving = async () => {
  const p = [...state.peers.values()].find((q) => q.screenIn);
  const pc = p && p.screenIn.peerConnection;
  const r = pc && [...(await pc.getStats()).values()].find((x) => x.type === 'inbound-rtp' && x.kind === 'video');
  return r ? { id: r.ssrc, t: r.timestamp, frames: r.framesDecoded, height: r.frameHeight, freezes: r.freezeCount || 0, waited: r.jitterBufferDelay, out: r.jitterBufferEmittedCount } : null;
};
// Reads the time code of every picture the friend's page presents, for `least` ms
// and until `wanted` different ones were read; gives up after `limit` ms.
// -> readings: [when it was presented (performance.now()), code], without repeats
const readCodes = (wanted, least, limit) => new Promise((done) => {
  const shown = [...tiles].find(([id]) => id !== 'me');
  const video = shown && shown[1].video;
  const readings = [];
  let first = null, latest = null, looked = 0, unreadable = 0, over = false;
  const finish = () => {
    if (over) return;
    over = true;
    done({
      readings, looked, unreadable,
      presented: first ? latest.presentedFrames - first.presentedFrames + 1 : 0,
      ms: first ? latest.presentationTime - first.presentationTime : 0,
    });
  };
  if (!video) { finish(); return; }
  // Every block of the code becomes 4x4 pixels, of which the middle ones count.
  const pen = new OffscreenCanvas(64, 8).getContext('2d', { willReadFrequently: true });
  const readCode = () => {
    pen.drawImage(video, 0, 0, video.videoWidth * 16 / 20, video.videoHeight * 2 / 18, 0, 0, 64, 8);
    const { data } = pen.getImageData(0, 0, 64, 8);
    const light = (column, row) => {
      let sum = 0;
      for (const y of [1, 2]) for (const x of [1, 2]) sum += data[((row * 4 + y) * 64 + column * 4 + x) * 4 + 1];
      return sum / 4;
    };
    let code = 0;
    for (let column = 0; column < 16; column++) {
      const difference = light(column, 0) - light(column, 1);
      if (Math.abs(difference) < 100) return null;
      code = code * 2 + (difference > 0 ? 1 : 0);
    }
    return code;
  };
  // The time is the picture's own, not that of this call, which may come late. (If
  // it's so late that the next picture is already there, that one is read with this
  // one's time. As long as those are few, the median leaves them out.)
  const look = (_now, info) => {
    if (over) return;
    video.requestVideoFrameCallback(look);
    looked++;
    latest = info;
    first = first || info;
    const code = readCode();
    if (code === null) unreadable++;
    else if (!readings.length || readings[readings.length - 1][1] !== code) readings.push([info.presentationTime, code]);
    if (info.presentationTime - first.presentationTime >= least && readings.length >= wanted) finish();
  };
  video.requestVideoFrameCallback(look);
  setTimeout(finish, limit);
});
const useCapture = (capture) => { prefs.capture = capture; };

async function watchCodes(s) {
  const { readings, looked, unreadable, presented, ms } = await s.friends[0].page(readCodes, [READINGS, CODES_MS, 10_000], 15_000);
  check(looked, 'the friend\'s page presented no picture (if --show helps, hidden windows are to blame)');
  check(readings.length >= READINGS && ms >= CODES_MS,
    `only ${readings.length} time codes read in ${round(ms / 1000, 1)} s: ${presented} pictures presented, ${presented - looked} missed, ${unreadable} unreadable`);
  const perSecond = (n) => round(n * 1000 / ms);
  // As many for both modes, from all along.
  const some = Array.from({ length: READINGS }, (_, i) => readings[Math.floor(i * readings.length / READINGS)]);
  const delayMs = median(some.map(([at, code]) => {
    const now = at - s.friendClock.ahead + s.sceneClock.ahead; // on the scene's clock
    return (((now - code) % 65536) + 65536) % 65536; // the code starts over every 65 s
  }));
  check(delayMs < 5000, `a delay of ${round(delayMs)} ms can't be right`);
  return { delayMs: round(delayMs), distinct: perSecond(readings.length - 1), unreadable: perSecond(unreadable), missed: perSecond(presented - looked) };
}

async function measure(s, { mode, load, friends: count, fps }, work) {
  const { scene, me, friends } = s;
  const full = load === 'full';
  const kind = mode === 'native' ? 'native' : 'compatible';
  // Never a number from the wrong capture: the app falls back without a word.
  const sameCapture = async () => {
    const got = await captureOf(me);
    check(got && got.kind === kind && !got.why, `not the ${kind} capture: ${JSON.stringify(got)}`);
  };

  scene.send(`load ${full ? work : 0}`);
  await wait(1000);
  const sceneAlone = await scene.fps(ALONE_MS);
  check(!full || (sceneAlone >= 60 && sceneAlone <= 80),
    `the scene alone draws ${round(sceneAlone, 0)} fps with --work ${work}, instead of about ${FULL.aim}: something else is using the card, or the load needs calibrating again`);

  await me.page(useCapture, [mode === 'native' ? 'auto' : 'compatible']);
  await share(me, scene, { quality: `1080p${fps}` });
  await sameCapture();
  await Promise.all(friends.map(watch));
  await wait(SETTLE_MS);

  const look = () => Promise.all([scene.look(), me.page(sending), ...friends.map((f) => f.page(receiving))]);
  const [scene0, out0, ...in0] = await look();
  const uses = [];
  for (let i = 1; i <= 4; i++) {
    await wait(MEASURE_MS / 4);
    if (i < 4) uses.push(await cardUse());
  }
  const [scene1, out1, ...in1] = await look();
  const { delayMs, ...codes } = await watchCodes(s);
  await sameCapture();

  check(out0.length === count && out1.length === count, `${out1.length} screen calls instead of ${count}`);
  check(in0.every(Boolean) && in1.every(Boolean), 'a friend gets no picture');
  check(out1.every((c, i) => c.id === out0[i].id) && in1.every((c, i) => c.id === in0[i].id), 'a screen call was placed again meanwhile');
  const encoder = [...new Set(out1.map((c) => c.name))].join(', ');
  check([...out0, ...out1].every((c) => c.hardware), `not the hardware encoder: ${encoder}`);
  const frames = (a, b) => b.frames - a.frames;
  check(out1.every((c, i) => frames(out0[i], c) > 0) && in1.every((c, i) => frames(in0[i], c) > 0), 'the picture stands still');
  const known = uses.filter((use) => use !== null);
  const gpu = known.length ? median(known) : null;
  check(!full || known.length >= 2, `nvidia-smi answered ${known.length} of ${uses.length} times: nothing tells whether the card was full`);
  check(!full || gpu >= 90, `the card was only ${gpu}% busy`);

  await me.page(() => { stopShare(); });
  await nothingLeft(me);
  for (const friend of friends) await friend.until('the screen to go away', () => tiles.size === 0);

  const waits = in1.map((c, i) => (c.waited - in0[i].waited) * 1000 / Math.max(1, c.out - in0[i].out));
  return {
    sceneFps: round(sceneRate(scene0, scene1)),
    received: round(Math.min(...in1.map((c, i) => frames(in0[i], c) * 1000 / (c.t - in0[i].t)))),
    encodeMs: round(out1.reduce((sum, c, i) => sum + (c.ms - out0[i].ms) / frames(out0[i], c), 0) / count),
    encoder, delayMs, ...codes,
    redone: out1.some((c) => c.redone),
    sceneAlone: round(sceneAlone),
    bufferMs: round(Math.max(...waits)),
    height: Math.min(...in1.map((c) => c.height)),
    freezes: in1.reduce((sum, c, i) => sum + c.freezes - in0[i].freezes, 0),
    gpu, work: full ? work : 0,
  };
}

/* ------------------------------------------------------------ all the runs */

// Each pair compares the modes back to back. The second turn goes the other way
// around, so that a card getting warmer weighs on both.
const MATRIX = [{ load: 'idle', friends: 1, fps: 60 }, { load: 'full', friends: 1, fps: 60 }, { load: 'full', friends: 1, fps: 30 }].flatMap(
  (what) => [{ ...what, turn: 1, modes: ['today', 'native'] }, { ...what, turn: 2, modes: ['native', 'today'] }]);

const heavy = (pair) => pair.load === 'full';
const secondsFor = (pairs, work) => OPEN + RUN * pairs.reduce((sum, pair) => sum + pair.modes.length, 0)
  + (!work && pairs.some(heavy) ? CALIBRATE : 0);

// A single run is a pair with only one mode. onWork: the load was found. onResult:
// a run is over, well or not. fullMs: the most the card may be kept full. -> all
// went well
async function runAll(pairs, { work, deadline, fullMs, onWork, onResult }) {
  let s = null, started = false;
  const failures = { today: 0, native: 0 };
  const limited = (seconds, what, job) => within(Math.max(0, Math.min(seconds * 1000, deadline - Date.now())), what, job);
  const finish = async () => { const was = s; s = null; if (was) await close(was); };
  try {
    for (const { modes, ...what } of pairs) {
      if (heavy(what) && !started) {
        started = true;
        deadline = Math.min(deadline, Date.now() + fullMs);
      }
      // Half a pair is worth nothing.
      if (deadline - Date.now() < (secondsFor([{ ...what, modes }], work) - (s ? OPEN : 0)) * 1000) {
        say('no time left for more');
        return false;
      }
      const pair = modes.length > 1 ? { pair: new Date().toISOString() } : {};
      for (const mode of modes) {
        let result;
        let blame = ['today', 'native']; // what fails before the run itself isn't the mode's doing
        try {
          if (!s) {
            s = await newSession();
            await limited(OPEN_LIMIT, 'opening everything', fill(s, what.friends));
          }
          if (heavy(what) && !work) {
            work = await limited(CALIBRATE_LIMIT, 'finding the load', calibrate(s.scene));
            onWork(work);
          }
          blame = [mode];
          result = { mode, ...what, ...(await limited(RUN_LIMIT, 'the run', measure(s, { mode, ...what }, work))), ...pair };
        } catch (e) {
          result = { mode, ...what, error: e.message, ...pair };
          for (const line of s ? s.t.log.slice(-15) : []) say(`      ${line}`);
          await finish(); // who knows what state it's in
          for (const one of blame) failures[one]++;
        }
        onResult(result);
        if (!result.error) continue;
        // By mode: as they take turns, the other one going well says nothing about this one.
        const broken = Object.keys(failures).find((one) => failures[one] >= 2);
        if (broken) { say(`second failure of "${broken}": giving up`); return false; }
        if (mode !== modes[modes.length - 1]) say('leaving out the other half of this pair');
        break;
      }
    }
  } finally { await finish(); }
  return !failures.today && !failures.native;
}

const short = (n) => round(n, 2);
// What is left of the scene's pictures while it's shared.
const kept = (r) => r.sceneFps / r.sceneAlone;
// Both numbers have to do. Codes that couldn't be read make "distinct" too low, so
// by itself it doesn't fail a run.
const smooth = (name, load, least) => ({
  name, load, fps: 60, limit: `both >= ${least} fps`,
  show: (r) => `${short(r.received)} (${short(r.distinct)})`,
  compare: () => '',
  judge: (_today, native) => (native.received < least ? 'FAIL' : native.distinct < least ? 'UNCLEAR' : 'PASS'),
});
const scene = (name, fps, least) => ({
  name, load: 'full', fps, limit: `>= ${least}% of today`,
  show: (r) => `${short(r.sceneFps)} of ${short(r.sceneAlone)}`,
  compare: (today, native) => `${short(kept(native) / kept(today) * 100)}%`,
  judge: (today, native) => (kept(native) / kept(today) * 100 < least ? 'FAIL' : 'PASS'),
});
const delay = (name, load) => ({
  name, load, fps: 60, limit: '<= today + 40 ms',
  show: (r) => `${short(r.delayMs)}`,
  compare: (today, native) => `${short(native.delayMs - today.delayMs)} ms`,
  judge: (today, native) => (native.delayMs - today.delayMs > 40 ? 'FAIL' : 'PASS'),
});
const CRITERIA = [
  smooth('1 received, idle', 'idle', 57),
  smooth('2 received, full', 'full', 50),
  scene('2 scene, full', 60, 90),
  scene('3 scene, full, 30 fps', 30, 95),
  delay('4 delay, idle', 'idle'),
  delay('4 delay, full', 'full'),
];

// -> [today's run, the native one], if both went well in the same go
function pairIn(results, { load, fps, turn }) {
  const good = results.filter((r) => r.load === load && r.fps === fps && r.turn === turn);
  for (const today of good.filter((r) => r.mode === 'today')) {
    const native = good.find((r) => r.mode === 'native' && r.pair === today.pair);
    if (native) return [today, native];
  }
  return null;
}

// Each turn is judged by itself: when the two disagree, the numbers are too close
// (or too noisy) to call.
function printTable(results) {
  const row = (...cells) => console.log(cells.map((c, i) => String(c).padEnd([22, 31, 31, 19, 17, 0][i])).join(' ').trimEnd());
  console.log('');
  row('criterion', 'today', 'native', 'compared', 'limit', 'verdict');
  for (const c of CRITERIA) {
    const pairs = MATRIX.filter((m) => m.load === c.load && m.fps === c.fps).map((m) => pairIn(results, m)).filter(Boolean);
    const verdicts = pairs.map((pair) => c.judge(...pair));
    row(c.name, pairs.map(([today]) => c.show(today)).join(' / '), pairs.map(([, native]) => c.show(native)).join(' / '),
      pairs.map((pair) => c.compare(...pair)).filter(Boolean).join(' / '), c.limit,
      pairs.length < 2 ? 'runs missing' : verdicts[0] === verdicts[1] ? verdicts[0] : 'UNCLEAR');
  }
  console.log('\nTurn 1 / turn 2. received: all the pictures (the different ones). scene: fps while shared of fps alone;');
  console.log('what\'s compared is the part that is left.');
  for (const m of MATRIX) {
    const pair = pairIn(results, m);
    if (!pair) continue;
    const [today, native] = pair;
    const note = (text) => console.log(`note: ${m.load}, ${m.fps} fps, turn ${m.turn}: ${text}`);
    for (const r of pair) {
      if (r.unreadable + r.missed > 1) note(`${r.mode}: ${short(r.unreadable)} unreadable and ${short(r.missed)} missed pictures per second, so more may have been different`);
      if (r.redone) note(`${r.mode}: the call began on a software encoder and was placed again`);
    }
    if (m.fps === 60 && native.sceneFps < 60) note(`the scene itself drew only ${short(native.sceneFps)} fps in the native run, so no more could be different`);
    if (today.height !== native.height) note(`different sizes arrived, ${today.height}p today and ${native.height}p native`);
    if (Math.abs(today.bufferMs - native.bufferMs) > 50) note(`the friend's cushion was ${short(today.bufferMs)} ms today and ${short(native.bufferMs)} ms native; that's part of the delay`);
  }
  for (const mode of ['today', 'native']) {
    console.log(`encoder, ${mode}: ${[...new Set(results.filter((r) => r.mode === mode).map((r) => r.encoder))].join(', ') || '?'}`);
  }
  console.log('(a run on a software encoder counts as failed)');
}

/* ------------------------------------------------------------ command line */

function readArgs() {
  const given = {};
  const args = process.argv.slice(2);
  while (args.length) {
    const name = args.shift();
    if (name === '--show' || name === '--estimate') given[name.slice(2)] = true; // room.js looks for --show too
    else if (['--mode', '--load', '--friends', '--fps', '--work', '--matrix', '--minutes'].includes(name) && args.length) given[name.slice(2)] = args.shift();
    else throw new Error(`what is "${name}"? See the top of bench.js`);
  }
  for (const key of ['friends', 'fps', 'work', 'minutes']) {
    if (given[key] === undefined) continue;
    given[key] = Number(given[key]);
    check(given[key] > 0 && (key === 'minutes' || Number.isInteger(given[key])), `--${key} must be a number above 0`);
  }
  if (given.matrix) {
    check(!['mode', 'load', 'friends', 'fps'].some((key) => key in given), '--matrix has its own runs: leave out --mode, --load, --friends and --fps');
  } else {
    Object.assign(given, { load: 'idle', friends: 1, fps: 60, ...given });
    for (const [key, values] of [['mode', ['today', 'native']], ['load', ['idle', 'full']], ['friends', [1, 3]], ['fps', [30, 60]]]) {
      check(values.includes(given[key]), `--${key} must be ${values.join(' or ')}`);
    }
  }
  return given;
}

// The matrix's file: a line with the load, and one for each run.
function readResults(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const lines = [];
  for (const line of text.split('\n')) {
    try { lines.push(JSON.parse(line)); } catch { /* empty, or cut short when the PC was needed */ }
  }
  const load = lines.find((l) => l.calibrated);
  return { work: load ? load.calibrated : null, results: lines.filter((l) => l.mode && !l.error) };
}

async function main() {
  const args = readArgs();
  const file = args.matrix && path.resolve(args.matrix);
  const before = file ? readResults(file) : { work: null, results: [] };
  check(!before.work || !args.work || before.work === args.work, `the runs in that file have --work ${before.work}: leave it out, or use a new file`);
  const work = before.work || args.work || null;
  const pairs = file ? MATRIX.filter((pair) => !pairIn(before.results, pair))
    : [{ load: args.load, friends: args.friends, fps: args.fps, modes: [args.mode] }];

  const minutes = args.minutes || (file ? 9 : 2);
  // The light runs come first; the rest of the time is the most the card may be full.
  const light = pairs.filter((pair) => !heavy(pair)), full = pairs.filter(heavy);
  const fullMs = Math.max(0, minutes * 60 - (light.length ? secondsFor(light, work) : 0)) * 1000;
  if (pairs.length) {
    const inMinutes = (seconds) => Math.ceil(seconds / 6) / 10;
    say(`about ${inMinutes(secondsFor(pairs, work))} min, ${minutes} at most, and up to 10 s to close everything`);
    say(full.length ? `the PC is barely usable for about ${inMinutes(secondsFor(full, work) - OPEN)} min of it, ${inMinutes(fullMs / 1000)} at most` : 'light on the PC');
    for (const p of pairs) say(`  ${p.load}, ${p.fps} fps, ${p.friends} friend(s): ${p.modes.join(', then ')}`);
  }
  if (args.estimate) return;

  if (pairs.length) {
    check(process.platform === 'win32', 'needs Windows');
    check(electron, 'no Electron here: run npm install, or set ELECTRON_EXE');
    const use = await cardUse();
    check(use !== null || !full.length, 'nvidia-smi doesn\'t answer: nothing would tell whether the card is full');
    check(use === null || use < 50, `the graphics card is already ${use}% busy: close what is using it`);

    const keep = (line) => { if (file) fs.appendFileSync(file, JSON.stringify(line) + '\n'); };
    if (file) fs.appendFileSync(file, '\n'); // the last line may have been cut short
    if (file && work && !before.work) keep({ calibrated: work });
    const well = await runAll(pairs, {
      work, fullMs,
      deadline: Date.now() + minutes * 60_000,
      onWork: (found) => keep({ calibrated: found }),
      onResult: (result) => {
        console.log(JSON.stringify(result));
        keep(result);
      },
    });
    if (!well) process.exitCode = 1;
  }
  if (file) printTable(readResults(file).results);
}

main().catch((e) => { console.error(e.message); process.exitCode = 1; });
