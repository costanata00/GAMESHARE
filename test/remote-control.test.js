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
