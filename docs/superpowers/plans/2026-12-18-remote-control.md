# Remote Control Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a friend watching your shared screen ask for, and after your Allow, take over your mouse and keyboard, until either of you stops it.

**Architecture:** All decisions that can be tested without Electron live in one new pure module, `remote-control.js` (UMD: `window.GSRemote` in the page, `require()` in main and in tests). Control messages ride the existing room data connection (`p.conn`). On the sharer's PC the page turns validated events into text lines that `main.js` pipes to a new native helper, `GameShareInput.exe`, which injects them with `SendInput`.

**Tech Stack:** Electron 44, PeerJS 1.5 data connections, plain browser JS (no bundler), Node's built-in `node:test`, C++ Win32 (`SendInput`, DWM) cross-compiled with MinGW like the existing helpers.

**Spec:** `docs/superpowers/specs/2026-12-18-remote-control-design.md`

## Global Constraints

- Version becomes `1.9.0` in `package.json`; remote control is only offered to/by peers whose `state` carries `rc: true` (older versions never send it).
- Request timeout `30000` ms; one `rc-in` at most every `16` ms; at most `64` events per `rc-in`; relative move clamp `±2000`; wheel clamp `±10` notches.
- Kill-switch accelerator: `CommandOrControl+Shift+F12`, registered only while a session is active.
- Being controlled: Windows x64 only, and only if `bin/win32-x64/GameShareInput.exe` exists. Controlling: any OS.
- Every user-visible string goes through `tr()` and gets a Brazilian Portuguese entry in the `PT` block of `i18n.js`. Copy report text stays English (`trEn`).
- New files must be added to `build.files` in `package.json` (`remote-control.js`, `bin/win32-x64/GameShareInput.exe`); `bin/**` is already in `asarUnpack`.
- No new npm dependencies. Tests use `node --test` only.
- Commit messages: title and description only. Never add `Co-Authored-By`, `Claude-Session` or any AI attribution trailer (repo `CLAUDE.md`).
- Match the existing code style: 2-space indent, single quotes, semicolons, comments that explain *why* in plain English.

## Review Focus

1. **Session ends while a key or button is held** (controller alt-tabs away, link drops, sharer hits the kill switch mid-drag). Expected: nothing stays pressed on the sharer's PC. Pinned by `sender.releaseAll()` tests (Task 2), helper `u` command and release-on-EOF (Task 3), and `rcStopHost` always sending `u` before `rcStop` (Task 4).
2. **Pointer over the letterbox bars, or video not yet sized** (`videoWidth === 0`). Expected: no move is sent at all, rather than one clamped to the picture's edge. Pinned by `videoPoint` tests (Task 1).
3. **`rc-in` from someone who isn't the granted controller, with a stale `sid`, or malformed.** Expected: ignored silently; malformed events dropped one by one, never thrown. Pinned by `accepts`, `toHelperLines` and `isHelperLine` tests (Tasks 1, 2).
4. **Second request while one is pending or active.** Expected: the second friend gets `busy` and the sharer never sees a second prompt (a prompt shown during a session could be clicked by the controller). Pinned by `createHost` tests (Task 2) and the guard in `rcOnRequest` (Task 4).
5. **Screen share on a monitor with 150% scaling, or a secondary monitor left of the primary.** Expected: the click lands where the controller pointed. Pinned by `targetFromSource` tests (Task 3).

---

## File Structure

| File | Responsibility |
| --- | --- |
| `remote-control.js` (new) | Pure logic: constants, pointer mapping, key-code table, event validation into helper lines, sharer session state machine, controller event sender, source → helper target |
| `test/remote-control.test.js` (new) | `node:test` tests for the above |
| `native/input.cpp` (new) → `bin/win32-x64/GameShareInput.exe` | Injects mouse/keyboard with `SendInput`, tracks and releases held input |
| `main.js` | Spawns/stops the helper, forwards lines, kill-switch shortcut |
| `preload.js` | Bridge: `rcSupported`, `rcStart`, `rcInput`, `rcStop`, `onRcKill`, `onRcGone` |
| `renderer.js` | Sharer flow (prompt, banner, applying input, cleanup) and controller flow (request button, capturing input on the tile) |
| `index.html`, `styles.css` | Request prompt and "being controlled" banner; tile controls |
| `overlay.js` | One line "X is controlling your PC" |
| `i18n.js`, `README.md`, `package.json` | Translations, docs, version/scripts/files |

---

### Task 1: Pure mapping and validation (`remote-control.js`)

**Files:**
- Create: `remote-control.js`
- Create: `test/remote-control.test.js`
- Modify: `package.json` (add `"test": "node --test test/"`, add `remote-control.js` to `build.files`)
- Modify: `index.html` (add `<script src="remote-control.js"></script>` before `renderer.js`)

**Interfaces:**
- Produces (export object, `module.exports` in Node and `window.GSRemote` in the page):
  - `RC = { REQUEST_TIMEOUT_MS: 30000, BATCH_MS: 16, MAX_EVENTS: 64, KILL_ACCEL: 'CommandOrControl+Shift+F12' }`
  - `videoPoint(clientX: number, clientY: number, rect: {left, top, width, height}, videoW: number, videoH: number) -> {x: number, y: number} | null` — position inside the picture drawn with `object-fit: contain`, x and y in [0, 1]; `null` over the bars or when any size is 0.
  - `codeToScan(code: string) -> {scan: number, ext: 0|1} | null` — Set-1 scan codes for the full US 104-key layout plus `IntlBackslash`, `IntlRo`, `IntlYen`; `ext: 1` for extended keys (arrows, Insert/Delete/Home/End/PageUp/PageDown, right Ctrl/Alt, `MetaLeft`/`MetaRight`, `ContextMenu`, `NumpadEnter`, `NumpadDivide`).
  - `toHelperLines(events: unknown) -> string[]` — one line per valid event, see formats below; never throws.
  - `isHelperLine(line: unknown) -> boolean` — true for exactly the lines `toHelperLines` can produce, plus `u` (checks numbers and ranges, not just shape).
  - `newSid() -> string` — 8 chars of `[a-z0-9]`.

Helper line formats (the contract with Task 3): `m X Y` (integers 0–65535, `Math.round(x * 65535)`), `r DX DY` (integers clamped ±2000), `b N D` (N 0–4, D 0/1), `w DX DY` (integers clamped ±10), `k SCAN EXT D`, `u` (release everything).

- [ ] **Step 1: Write the failing tests**

```js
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
```

- [ ] **Step 2: Run to verify it fails**

Run: `npm test`
Expected: FAIL, `Cannot find module '../remote-control.js'`

- [ ] **Step 3: Implement the module**

Wrap in `(function (root, factory) { if (typeof module === 'object' && module.exports) module.exports = factory(); else root.GSRemote = factory(); })(this, function () { ... })`. Use a `Map` (not an object) for the code table so `__proto__` misses. `m` coordinates outside [0, 1] or not finite are dropped, not clamped: that keeps Review Focus 2 true on the sharer's side too. `isHelperLine` splits on a single space and checks each number with `Number.isInteger` and the ranges above.

- [ ] **Step 4: Run to verify it passes**

Run: `npm test`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add remote-control.js test/remote-control.test.js package.json index.html
git commit -m "Add remote control mapping and validation module"
```

---

### Task 2: Session state machine and controller sender

**Files:**
- Modify: `remote-control.js`
- Modify: `test/remote-control.test.js`

**Interfaces:**
- Consumes: `RC` from Task 1.
- Produces:
  - `createHost() -> Host`, where `Host` has:
    - `request(peerId: string, sid: string, now: number) -> 'ask' | 'busy'`
    - `pending() -> {peerId, sid, at} | null`
    - `answer(allow: boolean) -> {peerId, sid} | null` (the pending request, now active if allowed, cleared otherwise)
    - `expire(now: number) -> {peerId, sid} | null` (clears and returns a pending request at least `RC.REQUEST_TIMEOUT_MS` old)
    - `active() -> {peerId, sid} | null`
    - `accepts(peerId: string, sid: string) -> boolean`
    - `end() -> {peerId, sid} | null` (ends the active session)
    - `drop(peerId: string) -> {peerId, sid, was: 'asking' | 'active'} | null`
  - `createSender(send: (events: any[]) => void, schedule = setTimeout) -> Sender`, where `Sender` has `push(ev: any[])`, `flush()`, `releaseAll()`, `held() -> any[]` (list of `['b', n]` / `['k', code]` currently down).

- [ ] **Step 1: Write the failing tests**

```js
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
test('sender: coalesces moves, sums relative moves, keeps order of the rest', () => {
  const sent = []; let tick = null;
  const s = R.createSender((e) => sent.push(e), (fn) => { tick = fn; });
  s.push(['m', 0.1, 0.1]); s.push(['m', 0.2, 0.2]); s.push(['b', 0, 1]); s.push(['r', 3, 4]); s.push(['r', 1, -1]);
  tick();
  assert.deepStrictEqual(sent, [[['m', 0.2, 0.2], ['b', 0, 1], ['r', 4, 3]]]);
});
test('sender: releaseAll lifts every held key and button, once', () => {
  const sent = [];
  const s = R.createSender((e) => sent.push(e), () => {});
  s.push(['k', 'KeyW', 1]); s.push(['b', 2, 1]); s.push(['k', 'KeyW', 1]); s.push(['k', 'KeyA', 1]); s.push(['k', 'KeyA', 0]);
  s.flush(); sent.length = 0;
  s.releaseAll();
  assert.deepStrictEqual(sent, [[['k', 'KeyW', 0], ['b', 2, 0]]]);
  assert.deepStrictEqual(s.held(), []);
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npm test`
Expected: FAIL, `R.createHost is not a function`

- [ ] **Step 3: Implement `createHost` and `createSender` in `remote-control.js`**

Sender: a queue plus one scheduled flush per `RC.BATCH_MS`; a new `m` replaces the last queued `m` only if nothing but `m`/`r` follows it (a move must not jump over a button press); consecutive `r` merge the same way. Split batches longer than `RC.MAX_EVENTS`. Key auto-repeat (`down` for a key already held) is queued but not double-counted in `held()`.

- [ ] **Step 4: Run to verify it passes**

Run: `npm test`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add remote-control.js test/remote-control.test.js
git commit -m "Add remote control session state and input sender"
```

---

### Task 3: Native input helper and main-process bridge

**Files:**
- Create: `native/input.cpp` (built to `bin/win32-x64/GameShareInput.exe`)
- Modify: `remote-control.js`, `test/remote-control.test.js` (`targetFromSource`)
- Modify: `main.js`, `preload.js`
- Modify: `package.json` (`"build:input": "x86_64-w64-mingw32-g++ -O2 -static -municode -o bin/win32-x64/GameShareInput.exe native/input.cpp -ldwmapi"`, add the exe to `build.files`)

**Interfaces:**
- Consumes: helper line formats and `isHelperLine` (Task 1), `RC.KILL_ACCEL`.
- Produces:
  - `targetFromSource(source: {id: string, display_id?: string}, displays: {id, bounds}[], toPhysical: (rect) => rect) -> string[] | null` — helper argv: `['screen', L, T, W, H]` (strings, physical pixels) or `['window', hwnd]` (from `window:<hwnd>:<n>`); for a screen with empty `display_id` use the only display if there is exactly one, else `null`.
  - Helper CLI: `GameShareInput.exe screen L T W H` | `GameShareInput.exe window HWND`. Reads lines from stdin; writes `READY` to stderr when started; writes `GONE\n` to stdout and exits 3 if the target window disappears; on `u` and on stdin EOF releases every key and button it pressed.
  - IPC / preload (`window.gameshare`): `rcSupported() -> Promise<boolean>`, `rcStart(sourceId: string) -> Promise<boolean>`, `rcInput(lines: string[])` (fire-and-forget `send`), `rcStop() -> Promise<true>`, `onRcKill(cb)` (kill switch pressed), `onRcGone(cb)` (helper exited on its own).

- [ ] **Step 1: Write the failing tests for `targetFromSource`**

```js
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
```

- [ ] **Step 2: Run to verify it fails**

Run: `npm test`
Expected: FAIL, `R.targetFromSource is not a function`

- [ ] **Step 3: Implement `targetFromSource`**, then run `npm test` and expect PASS.

- [ ] **Step 4: Write `native/input.cpp`**

Same shape as `native/keys.cpp` (header comment with usage and build line, `wmain`, stdin read loop). Call `SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)` first. `m`: target rect (screen args, or `DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS)` per move for a window; skip if `IsIconic`, print `GONE` and exit 3 if `!IsWindow`) → pixel → normalise over the virtual desktop (`SM_XVIRTUALSCREEN`… `SM_CYVIRTUALSCREEN`) → `MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`. `r`: `MOUSEEVENTF_MOVE`. `b`: DOM 0/1/2 → LEFT/MIDDLE/RIGHT, 3/4 → `XBUTTON1`/`XBUTTON2`. `w`: `MOUSEEVENTF_WHEEL` with `-dy * WHEEL_DELTA`, `MOUSEEVENTF_HWHEEL` with `dx * WHEEL_DELTA`. `k`: `KEYEVENTF_SCANCODE` (+ `KEYEVENTF_EXTENDEDKEY` if ext, + `KEYEVENTF_KEYUP` if up). Keep a set of held scans and buttons; `u`/EOF releases them. Ignore any malformed line.

- [ ] **Step 5: Build the helper**

Run: `npm run build:input`
Expected: exits 0 and `bin/win32-x64/GameShareInput.exe` exists. (Needs `x86_64-w64-mingw32-g++`; if it isn't installed, `apt-get install g++-mingw-w64-x86-64`.)

- [ ] **Step 6: Wire `main.js` and `preload.js`**

In `main.js`, a new section `/* --- remote control */` modelled on push-to-talk: find the exe the same way (`app.asar.unpacked` replacement), `rc-supported`, `rc-start` (look up `cachedSources.get(sourceId)`, build argv with `targetFromSource(src, screen.getAllDisplays(), (r) => screen.dipToScreenRect(null, r))`, spawn, register `RC.KILL_ACCEL` with `globalShortcut` and send `rc-kill`), `rc-input` (`ipcMain.on`, write only lines passing `isHelperLine`, at most `RC.MAX_EVENTS` per call), `rc-stop` (write `u\n`, end stdin, unregister the accelerator, kill after 500 ms). Helper `exit` while active → send `rc-gone`. Stop it in `before-quit`. Do not touch the `registered` list the `shortcuts` handler owns.

- [ ] **Step 7: Verify on a Windows PC**

Run `npm start`, open DevTools, share a screen, then in the console: `await gameshare.rcStart(<the source id>)`, `gameshare.rcInput(['m 32768 32768'])` → cursor jumps to the centre of the shared monitor; `gameshare.rcInput(['k 30 0 1'])` with Notepad focused → `a` keeps repeating; `await gameshare.rcStop()` → repeat stops. Press Ctrl+Shift+F12 during a session → `rc-kill` reaches the page (`gameshare.onRcKill(() => console.log('kill'))`).

- [ ] **Step 8: Commit**

```bash
git add native/input.cpp bin/win32-x64/GameShareInput.exe remote-control.js test/remote-control.test.js main.js preload.js package.json
git commit -m "Add input helper and main-process bridge for remote control"
```

---

### Task 4: Sharer side in the room

**Files:**
- Modify: `renderer.js`, `index.html`, `styles.css`, `overlay.js`

**Interfaces:**
- Consumes: `GSRemote.createHost`, `GSRemote.toHelperLines`, `GSRemote.RC` (Tasks 1–2); `window.gameshare.rc*` (Task 3).
- Produces (used by Task 5 and the report):
  - `state.rc = { supported: boolean, host: Host }`; `state.shareSource: string | null` (set in `startShare`, cleared in `stopShare`).
  - `myState()` adds `rc: state.rc.supported && !!state.screen` and `rcBy: (state.rc.host.active() || {}).peerId || null`.
  - Message handling in `onMessage`: `rc-request`, `rc-in`, and the sharer half of `rc-end`.
  - `rcStopHost(reason: 'button' | 'kill' | 'share-stop' | 'peer-gone' | 'helper-gone' | 'leave' | 'remote')`.

- [ ] **Step 1: State and capability**

On startup `state.rc.supported = await window.gameshare.rcSupported()`. Store `state.shareSource = pick.id` in `startShare`; if a session is active when a new share starts, `rcStopHost('share-stop')` first.

- [ ] **Step 2: Request prompt (`rcOnRequest(p, msg)`)**

Reply `rc-deny` with `why: 'unsupported'` if not supported or not sharing; `busy` if `host.request` says so (never show a second prompt). Otherwise show `#rcAsk` (non-modal card at the top of the stage: "**{name} wants to control your PC**", **Allow**, **Deny**), call `attention()` and `cue('share')`, and arm a timer at `RC.REQUEST_TIMEOUT_MS` that calls `host.expire` and replies `timeout`. Allow → `rcStart(state.shareSource)`; if that resolves false, reply `unsupported` and toast the error; else reply `rc-grant`, show the banner `#rcBanner` ("**{name} is controlling your PC** · Stop control · Ctrl+Shift+F12"), `broadcast(myState())`, update the overlay.

- [ ] **Step 3: Applying input (`rc-in`)**

`if (!state.rc.host.accepts(p.id, msg.sid)) break;` then `window.gameshare.rcInput(GSRemote.toHelperLines(msg.e))`.

- [ ] **Step 4: `rcStopHost(reason)` and every way a session ends**

It calls `host.end()` (or uses `host.drop`'s result), `rcInput(['u'])`, `rcStop()`, hides the banner, sends `rc-end` to the controller unless the reason is `remote` or `peer-gone`, broadcasts `myState()`, toasts "Remote control ended". Call it from: the banner button, `onRcKill`, `onRcGone`, `stopShare()`, `removePeer()` and `linkLost()` when the dropped peer is the controller (a pending request for that peer just hides the prompt), `leave()`, and `rc-end` from the controller.

- [ ] **Step 5: Overlay**

Pass `rcBy` (the controller's name or null) in the overlay state; `overlay.js` shows one extra line "{name} is controlling your PC" in the controller's colour.

- [ ] **Step 6: Verify on two PCs (sharer on Windows)**

With a temporary console call from the other PC (`send(state.peers.get(id), { type: 'rc-request', sid: 'test1234' })`): prompt shows; Deny → the other side receives `rc-deny`; a second request during a pending one gets `busy` with no second prompt; Allow → banner shows; Ctrl+Shift+F12 ends it; stopping the share ends it; closing the other app ends it within the reconnect window without waiting 50 s.

- [ ] **Step 7: Commit**

```bash
git add renderer.js index.html styles.css overlay.js
git commit -m "Let a sharer allow, see and stop remote control"
```

---

### Task 5: Controller side on the friend's tile

**Files:**
- Modify: `renderer.js`, `styles.css`

**Interfaces:**
- Consumes: `GSRemote.newSid`, `GSRemote.videoPoint`, `GSRemote.createSender` (Tasks 1–2); peer fields `p.rc`, `p.rcBy` from the `state` message (Task 4).
- Produces: `state.rcCtl: { peerId, sid, phase: 'asking' | 'active', sender: Sender | null, mode: 'pointer' | 'game', timer } | null`; `rcAsk(id: string)`, `rcStopController(tell: boolean)`.

- [ ] **Step 1: Read the new state fields**

In the `state` case: `p.rc = !!msg.rc; p.rcBy = typeof msg.rcBy === 'string' ? msg.rcBy : null;`. In `renderPeople`, show a tag "controlling {name}'s PC" next to a player whose id is someone's `rcBy` (including mine: "You're controlling…").

- [ ] **Step 2: Tile button and request**

In `addTile`, for friends' tiles add a `tile-btn rc-btn` before Cinema, shown only when `p.rc` and nobody else is controlling (`!p.rcBy || p.rcBy === state.peer.id`). Labels: "Request control" → "Waiting…" (click cancels with `rc-end`) → "Stop control". `rcAsk(id)` sends `rc-request` with `newSid()` and gives up locally after `RC.REQUEST_TIMEOUT_MS + 5000`. Handle `rc-grant` (matching sid → active, create the sender wired to `send(p, { type: 'rc-in', sid, e })`), `rc-deny` (toast per `why`: "{name} said no", "Someone else is controlling {name}'s PC", "{name} didn't answer", "{name}'s GameShare can't be controlled (Windows only)") and `rc-end` (toast "Remote control ended").

- [ ] **Step 3: Capturing input while active**

Listen on the tile's `video` (capture phase, and `stopPropagation` so the tile's own click/dblclick don't enlarge or full-screen it): `pointermove` → `['m', ...videoPoint(...)]` only when not null; `pointerdown/up` → `['b', e.button, 1|0]`; `wheel` (passive: false, `preventDefault`) → notches from `deltaY`/`deltaX` (`deltaMode` 0: divide by 100, 1: by 3, 2: by 1, round away from zero) ; `contextmenu` → `preventDefault`. Keyboard on `window` while the pointer is over the tile or the tile is full screen: `keydown/keyup` → `['k', e.code, 1|0]` with `preventDefault`, skipping events from `input`/`textarea`. In full screen call `navigator.keyboard.lock()` and `unlock()` on leaving. `blur` and `visibilitychange` → `sender.releaseAll()`.

- [ ] **Step 4: Game mouse**

A "Game mouse" toggle in the tile bar while active: on → `video.requestPointerLock({ unadjustedMovement: true })` and send `['r', e.movementX, e.movementY]` instead of `m`; `pointerlockchange` to unlocked → back to Pointer mode.

- [ ] **Step 5: `rcStopController(tell)`**

`sender.releaseAll()`, then `rc-end` if `tell`, remove listeners, exit pointer lock and keyboard lock, reset the button. Call it from Stop control, `rc-end` from the sharer, the tile being removed (`removeTile`), `screen-stop`, `removePeer`/`linkLost` for that peer, and `leave()`.

- [ ] **Step 6: Verify on two PCs**

Controller clicks Request control → sharer allows → moving over the picture moves the sharer's cursor to the same spot, including over a window share after the window is dragged; clicks in the black bars do nothing; typing in the sharer's Notepad works with a non-US layout on the controller; hold W, alt-tab away on the controller → W is released on the sharer; Game mouse turns the camera in a 3D game; clicking the tile while active doesn't enlarge it.

- [ ] **Step 7: Commit**

```bash
git add renderer.js styles.css
git commit -m "Let a friend request and use remote control from a shared screen"
```

---

### Task 6: Translations, report, docs and version

**Files:**
- Modify: `i18n.js`, `renderer.js` (Copy report), `README.md`, `package.json`

- [ ] **Step 1: Portuguese**

Add a `// ---- remote control` group to `PT` with every new string from Tasks 4–5. Run `grep -o "tr('[^']*'" renderer.js | sort -u` and check each new one has an entry (e.g. `'Request control': 'Pedir controle'`, `'Stop control': 'Parar controle'`, `'{name} wants to control your PC': '{name} quer controlar seu PC'`, `'Allow': 'Permitir'`, `'Deny': 'Recusar'`, `'Game mouse': 'Mouse de jogo'`).

- [ ] **Step 2: Copy report**

Add one English line: `Remote control: supported yes/no · controlled by <name>|nobody · controlling <name>|nobody` plus a recent-events entry each time a session starts or ends with its reason.

- [ ] **Step 3: README and version**

Bump `version` to `1.9.0`. Add a numbered "**Remote control**" item to *How to use it* (request, allow, stop, kill switch, Game mouse, "needs the sharer on Windows and both on 1.9") and a short *Remote control limits* note right after it with the three known limits from the spec; add `native/input.cpp` and `remote-control.js` rows to the Files table.

- [ ] **Step 4: Final check**

Run: `npm test` → all pass. Run: `npm start`, switch the language to Português in a room and confirm every remote control text is translated.

- [ ] **Step 5: Commit**

```bash
git add i18n.js renderer.js README.md package.json
git commit -m "Document and translate remote control, bump to 1.9.0"
```
