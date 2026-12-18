const test = require('node:test');
const assert = require('node:assert');
const R = require('../remote-control.js');

test('videoPoint maps inside a letterboxed picture', () => {
  const rect = { left: 100, top: 50, width: 1000, height: 1000 }; // 16:9 video -> bars top and bottom
  assert.deepStrictEqual(R.videoPoint(600, 550, rect, 1920, 1080), { x: 0.5, y: 0.5 });
  assert.deepStrictEqual(R.videoPoint(100, 268.75, rect, 1920, 1080), { x: 0, y: 0 });
});
test('videoPoint returns null over the bars and before the video has a size', () => {
  const rect = { left: 0, top: 0, width: 1000, height: 1000 };
  assert.strictEqual(R.videoPoint(500, 100, rect, 1920, 1080), null);
  assert.strictEqual(R.videoPoint(500, 500, rect, 0, 0), null);
});
test('codeToScan knows letters, extended keys and rejects junk', () => {
  assert.deepStrictEqual(R.codeToScan('KeyA'), { scan: 0x1E, ext: 0 });
  assert.deepStrictEqual(R.codeToScan('ArrowUp'), { scan: 0x48, ext: 1 });
  assert.deepStrictEqual(R.codeToScan('ControlRight'), { scan: 0x1D, ext: 1 });
  assert.strictEqual(R.codeToScan('NotAKey'), null);
  assert.strictEqual(R.codeToScan('__proto__'), null);
});
test('toHelperLines converts, clamps and drops malformed events', () => {
  assert.deepStrictEqual(R.toHelperLines([
    ['m', 0.5, 1], ['r', 5000, -3], ['b', 2, 1], ['w', 0, 99], ['k', 'KeyA', 0],
    ['m', 2, 0.5], ['m', NaN, 0], ['b', 7, 1], ['k', 'Nope', 1], 'x', null, ['z']
  ]), ['m 32768 65535', 'r 2000 -3', 'b 2 1', 'w 0 10', 'k 30 0 0']);
  assert.deepStrictEqual(R.toHelperLines('nope'), []);
  assert.strictEqual(R.toHelperLines(Array(100).fill(['b', 0, 1])).length, 64);
});
test('isHelperLine accepts produced lines and u, rejects the rest', () => {
  for (const l of ['m 0 65535', 'r -3 4', 'b 4 0', 'w 0 -10', 'k 72 1 1', 'u']) assert.ok(R.isHelperLine(l), l);
  for (const l of ['m 1 2\nu', 'k 1 2 3', 'x', 'm 70000 1', 'r 2001 0', 42]) assert.ok(!R.isHelperLine(l), String(l));
});
test('newSid is 8 lowercase alphanumerics', () => assert.match(R.newSid(), /^[a-z0-9]{8}$/));

// Extra edge cases beyond the brief.
test('constants match the plan', () => {
  assert.deepStrictEqual(R.RC, { REQUEST_TIMEOUT_MS: 30000, BATCH_MS: 16, MAX_EVENTS: 64, KILL_ACCEL: 'CommandOrControl+Shift+F12' });
});
test('codeToScan omits multi-byte Pause and PrintScreen, and covers extras', () => {
  assert.strictEqual(R.codeToScan('Pause'), null);
  assert.strictEqual(R.codeToScan('PrintScreen'), null);
  assert.deepStrictEqual(R.codeToScan('NumpadEnter'), { scan: 0x1C, ext: 1 });
  assert.deepStrictEqual(R.codeToScan('MetaLeft'), { scan: 0x5B, ext: 1 });
  assert.deepStrictEqual(R.codeToScan('IntlBackslash'), { scan: 0x56, ext: 0 });
  assert.strictEqual(R.codeToScan(42), null);
});
test('toHelperLines drops non-integer button and down flags, and bad k flags', () => {
  assert.deepStrictEqual(R.toHelperLines([['b', 1.5, 1], ['b', 1, 2], ['k', 'KeyA', 2], ['r', Infinity, 0], ['w', 1.4, -1.6]]), ['w 1 -2']);
});
test('videoPoint handles pillarbox and bad rects', () => {
  const rect = { left: 0, top: 0, width: 1000, height: 500 };
  assert.strictEqual(R.videoPoint(100, 250, rect, 1000, 1000), null);
  assert.deepStrictEqual(R.videoPoint(500, 250, rect, 1000, 1000), { x: 0.5, y: 0.5 });
  assert.strictEqual(R.videoPoint(NaN, 0, rect, 10, 10), null);
  assert.strictEqual(R.videoPoint(0, 0, { left: 0, top: 0, width: 0, height: 0 }, 10, 10), null);
});

test('host: ask, allow, accept only that controller and sid', () => {
  const h = R.createHost();
  assert.strictEqual(h.request('A', 's1', 0), 'ask');
  assert.deepStrictEqual(h.answer(true), { peerId: 'A', sid: 's1' });
  assert.ok(h.accepts('A', 's1'));
  assert.ok(!h.accepts('A', 'old'));
  assert.ok(!h.accepts('B', 's1'));
});
test('host: second request while pending or active is busy', () => {
  const h = R.createHost();
  h.request('A', 's1', 0);
  assert.strictEqual(h.request('B', 's2', 1), 'busy');
  h.answer(true);
  assert.strictEqual(h.request('B', 's3', 2), 'busy');
  assert.deepStrictEqual(h.pending(), null);
});
test('host: deny, expiry and drop', () => {
  const h = R.createHost();
  h.request('A', 's1', 0);
  assert.deepStrictEqual(h.answer(false), { peerId: 'A', sid: 's1' });
  assert.strictEqual(h.active(), null);
  h.request('A', 's2', 1000);
  assert.strictEqual(h.expire(30999), null);
  assert.deepStrictEqual(h.expire(31000), { peerId: 'A', sid: 's2' });
  h.request('B', 's3', 0); h.answer(true);
  assert.strictEqual(h.drop('A'), null);
  assert.deepStrictEqual(h.drop('B'), { peerId: 'B', sid: 's3', was: 'active' });
  assert.strictEqual(h.end(), null);
});
test('host: drop of a pending asker, end, and answer with nothing pending', () => {
  const h = R.createHost();
  assert.strictEqual(h.answer(true), null);
  h.request('A', 's1', 0);
  assert.deepStrictEqual(h.drop('A'), { peerId: 'A', sid: 's1', was: 'asking' });
  assert.strictEqual(h.pending(), null);
  h.request('A', 's2', 0); h.answer(true);
  assert.deepStrictEqual(h.end(), { peerId: 'A', sid: 's2' });
  assert.ok(!h.accepts('A', 's2'));
  assert.strictEqual(h.request('B', 's3', 0), 'ask');
});
test('sender: coalesces moves, sums relative moves, keeps order of the rest', () => {
  const sent = []; let tick = null;
  const s = R.createSender((e) => sent.push(e), (fn) => { tick = fn; });
  s.push(['m', 0.1, 0.1]); s.push(['m', 0.2, 0.2]); s.push(['b', 0, 1]); s.push(['r', 3, 4]); s.push(['r', 1, -1]);
  tick();
  assert.deepStrictEqual(sent, [[['m', 0.2, 0.2], ['b', 0, 1], ['r', 4, 3]]]);
});
test('sender: a fast flick is never clamped away, however it adds up', () => {
  const sent = [];
  const s = R.createSender((e) => sent.push(e), () => {});
  // Sums that would pass ±2000 start a new relative move instead.
  s.push(['r', 1500, -10]); s.push(['r', 400, -10]); s.push(['r', 300, 0]); s.push(['r', -50, -2500]);
  // A single step bigger than the clamp is cut into pieces that fit.
  s.push(['b', 0, 1]); s.push(['r', 4500, -100]);
  s.flush();
  const batch = sent[0];
  assert.deepStrictEqual(batch, [
    ['r', 1900, -20], ['r', 300, 0], ['r', -50, -2000], ['r', 0, -500],
    ['b', 0, 1], ['r', 2000, -100], ['r', 2000, 0], ['r', 500, 0]
  ]);
  // Nothing is lost on the way to the helper: the lines add up to what was pushed.
  const lines = R.toHelperLines(batch).filter((l) => l[0] === 'r').map((l) => l.split(' ').slice(1).map(Number));
  assert.deepStrictEqual(lines.reduce((a, [x, y]) => [a[0] + x, a[1] + y], [0, 0]), [1500 + 400 + 300 - 50 + 4500, -10 - 10 - 2500 - 100]);
  assert.ok(lines.every(([x, y]) => Math.abs(x) <= 2000 && Math.abs(y) <= 2000));
});
test('sender: a move never jumps over a button press; schedules once per batch', () => {
  const sent = []; const calls = [];
  const s = R.createSender((e) => sent.push(e), (fn, ms) => calls.push([fn, ms]));
  s.push(['m', 0.1, 0.1]); s.push(['b', 0, 1]); s.push(['m', 0.2, 0.2]);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0][1], 16);
  calls[0][0]();
  assert.deepStrictEqual(sent, [[['m', 0.1, 0.1], ['b', 0, 1], ['m', 0.2, 0.2]]]);
  s.push(['b', 0, 0]);
  assert.strictEqual(calls.length, 2);
});
test('sender: flush sends nothing when empty and splits long batches', () => {
  const sent = [];
  const s = R.createSender((e) => sent.push(e), () => {});
  s.flush();
  assert.deepStrictEqual(sent, []);
  for (let i = 0; i < 70; i++) s.push(['w', 0, 1]);
  s.flush();
  assert.deepStrictEqual(sent.map(b => b.length), [64, 6]);
});
test('sender: releaseAll lifts every held key and button, once', () => {
  const sent = [];
  const s = R.createSender((e) => sent.push(e), () => {});
  s.push(['k', 'KeyW', 1]); s.push(['b', 2, 1]); s.push(['k', 'KeyW', 1]); s.push(['k', 'KeyA', 1]); s.push(['k', 'KeyA', 0]);
  assert.deepStrictEqual(s.held(), [['k', 'KeyW'], ['b', 2]]);
  s.flush(); sent.length = 0;
  s.releaseAll();
  assert.deepStrictEqual(sent, [[['k', 'KeyW', 0], ['b', 2, 0]]]);
  assert.deepStrictEqual(s.held(), []);
  s.releaseAll();
  assert.strictEqual(sent.length, 1);
});

const scale15 = (r) => ({ x: r.x * 1.5, y: r.y * 1.5, width: r.width * 1.5, height: r.height * 1.5 });
test('targetFromSource: screen share uses that display in physical pixels', () => {
  const displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 720 } },
                    { id: 2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 } }];
  assert.deepStrictEqual(R.targetFromSource({ id: 'screen:1:0', display_id: '1' }, displays, scale15),
    ['screen', '0', '0', '1920', '1080']);
  assert.deepStrictEqual(R.targetFromSource({ id: 'screen:0:0', display_id: '2' }, displays, (r) => r),
    ['screen', '-1920', '0', '1920', '1080']);
});
test('targetFromSource: window share passes the handle; unknown is null', () => {
  assert.deepStrictEqual(R.targetFromSource({ id: 'window:132456:0' }, [], (r) => r), ['window', '132456']);
  assert.strictEqual(R.targetFromSource({ id: 'screen:5:0', display_id: '' }, [{ id: 1 }, { id: 2 }], (r) => r), null);
  assert.strictEqual(R.targetFromSource({ id: 'window:abc:0' }, [], (r) => r), null);
});
test('targetFromSource: one monitor without display_id, unknown display, odd input', () => {
  const one = [{ id: 7, bounds: { x: 0, y: 0, width: 1280, height: 720 } }];
  assert.deepStrictEqual(R.targetFromSource({ id: 'screen:0:0', display_id: '' }, one, scale15),
    ['screen', '0', '0', '1920', '1080']);
  assert.strictEqual(R.targetFromSource({ id: 'screen:0:0', display_id: '9' }, one, (r) => r), null);
  assert.strictEqual(R.targetFromSource({ id: 'window:0:0' }, [], (r) => r), null);
  assert.strictEqual(R.targetFromSource({ id: 'tab:1:0' }, one, (r) => r), null);
  assert.strictEqual(R.targetFromSource(null, one, (r) => r), null);
  assert.strictEqual(R.targetFromSource({ id: 'screen:0:0', display_id: '7' },
    [{ id: 7, bounds: { x: 0, y: 0, width: 0, height: 720 } }], (r) => r), null);
});
test('createWheel: one mouse notch is one notch, in every delta mode', () => {
  assert.deepStrictEqual(R.createWheel().add(0, 100, 0), [0, 1]);
  assert.deepStrictEqual(R.createWheel().add(0, -100, 0), [0, -1]);
  assert.deepStrictEqual(R.createWheel().add(0, 3, 1), [0, 1]);
  assert.deepStrictEqual(R.createWheel().add(0, -3, 1), [0, -1]);
  assert.deepStrictEqual(R.createWheel().add(0, 2, 2), [0, 2]);
  assert.deepStrictEqual(R.createWheel().add(100, 0, 0), [1, 0]);
});

test('createWheel: small touchpad steps add up instead of each becoming a notch', () => {
  for (const sign of [1, -1]) {
    const w = R.createWheel();
    for (let i = 1; i <= 9; i++) assert.deepStrictEqual(w.add(0, sign * 10, 0), [0, 0], 'step ' + i);
    assert.deepStrictEqual(w.add(0, sign * 10, 0), [0, sign]);
    assert.deepStrictEqual(w.add(0, sign * 10, 0), [0, 0]);
  }
});

test('createWheel: the remainder carries, per axis', () => {
  const w = R.createWheel();
  assert.deepStrictEqual(w.add(150, -250, 0), [1, -2]);
  assert.deepStrictEqual(w.add(50, -40, 0), [1, 0]);
  assert.deepStrictEqual(w.add(0, -10, 0), [0, -1]);
  assert.deepStrictEqual(w.add(0, 0, 0), [0, 0]);
  // A step the other way eats into the leftover first.
  const v = R.createWheel();
  assert.deepStrictEqual(v.add(0, 60, 0), [0, 0]);
  assert.deepStrictEqual(v.add(0, -60, 0), [0, 0]);
  assert.deepStrictEqual(v.add(0, -100, 0), [0, -1]);
  // reset() drops the leftover.
  const r = R.createWheel();
  r.add(0, 90, 0);
  r.reset();
  assert.deepStrictEqual(r.add(0, 10, 0), [0, 0]);
});

test('createWheel: a huge step is clamped to 10 notches and not saved up', () => {
  const w = R.createWheel();
  assert.deepStrictEqual(w.add(-2000, 2000, 0), [-10, 10]);
  assert.deepStrictEqual(w.add(0, 0, 0), [0, 0]);
  assert.deepStrictEqual(w.add(0, 10, 0), [0, 0]);
  assert.deepStrictEqual(R.createWheel().add(0, 50, 2), [0, 10]);
});

test('createWheel: zero and junk give nothing and leave the leftover alone', () => {
  const w = R.createWheel();
  assert.deepStrictEqual(w.add(0, 0, 0), [0, 0]);
  assert.deepStrictEqual(w.add(NaN, undefined, 0), [0, 0]);
  assert.deepStrictEqual(w.add(Infinity, -Infinity, 1), [0, 0]);
  assert.deepStrictEqual(w.add(0, 50, 0), [0, 0]);
  assert.deepStrictEqual(w.add('x', null, 0), [0, 0]);
  assert.deepStrictEqual(w.add(0, 50, 0), [0, 1]);
  assert.ok(!Object.is(R.createWheel().add(-0, -0.5, 1)[1], -0));
});
