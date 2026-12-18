'use strict';
// Pure logic for remote control. No DOM, no Electron, no require(): it loads as a
// plain <script> (window.GSRemote) under sandbox + contextIsolation, and via
// require() in main and in tests.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GSRemote = factory();
})(this, function () {
  const RC = {
    REQUEST_TIMEOUT_MS: 30000,
    BATCH_MS: 16,
    MAX_EVENTS: 64,
    KILL_ACCEL: 'CommandOrControl+Shift+F12'
  };

  const MOVE_CLAMP = 2000;
  const WHEEL_CLAMP = 10;

  // Where a pointer over the <video> lands inside the picture, which is drawn with
  // object-fit: contain. Over the letterbox bars (or before the video has a size)
  // we return null so no move is sent, rather than one stuck to the picture's edge.
  function videoPoint(clientX, clientY, rect, videoW, videoH) {
    if (![clientX, clientY, videoW, videoH].every(Number.isFinite)) return null;
    if (!rect || ![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite)) return null;
    if (videoW <= 0 || videoH <= 0 || rect.width <= 0 || rect.height <= 0) return null;
    const scale = Math.min(rect.width / videoW, rect.height / videoH);
    const w = videoW * scale;
    const h = videoH * scale;
    // Round off float noise (the picture's own edge can come out as 5e-17) before the bounds check.
    const x = Math.round((clientX - (rect.left + (rect.width - w) / 2)) / w * 1e9) / 1e9;
    const y = Math.round((clientY - (rect.top + (rect.height - h) / 2)) / h * 1e9) / 1e9;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return { x, y };
  }

  // KeyboardEvent.code -> Set-1 scan code. A Map, not an object, so '__proto__'
  // and friends simply miss. Pause and PrintScreen are multi-byte sequences in
  // Set 1, so they are left out on purpose.
  const CODES = new Map();
  function add(ext, list) {
    for (const [code, scan] of list) CODES.set(code, { scan, ext });
  }
  add(0, [
    ['Escape', 0x01],
    ['Digit1', 0x02], ['Digit2', 0x03], ['Digit3', 0x04], ['Digit4', 0x05], ['Digit5', 0x06],
    ['Digit6', 0x07], ['Digit7', 0x08], ['Digit8', 0x09], ['Digit9', 0x0A], ['Digit0', 0x0B],
    ['Minus', 0x0C], ['Equal', 0x0D], ['Backspace', 0x0E], ['Tab', 0x0F],
    ['KeyQ', 0x10], ['KeyW', 0x11], ['KeyE', 0x12], ['KeyR', 0x13], ['KeyT', 0x14],
    ['KeyY', 0x15], ['KeyU', 0x16], ['KeyI', 0x17], ['KeyO', 0x18], ['KeyP', 0x19],
    ['BracketLeft', 0x1A], ['BracketRight', 0x1B], ['Enter', 0x1C], ['ControlLeft', 0x1D],
    ['KeyA', 0x1E], ['KeyS', 0x1F], ['KeyD', 0x20], ['KeyF', 0x21], ['KeyG', 0x22],
    ['KeyH', 0x23], ['KeyJ', 0x24], ['KeyK', 0x25], ['KeyL', 0x26],
    ['Semicolon', 0x27], ['Quote', 0x28], ['Backquote', 0x29], ['ShiftLeft', 0x2A], ['Backslash', 0x2B],
    ['KeyZ', 0x2C], ['KeyX', 0x2D], ['KeyC', 0x2E], ['KeyV', 0x2F], ['KeyB', 0x30],
    ['KeyN', 0x31], ['KeyM', 0x32], ['Comma', 0x33], ['Period', 0x34], ['Slash', 0x35],
    ['ShiftRight', 0x36], ['NumpadMultiply', 0x37], ['AltLeft', 0x38], ['Space', 0x39], ['CapsLock', 0x3A],
    ['F1', 0x3B], ['F2', 0x3C], ['F3', 0x3D], ['F4', 0x3E], ['F5', 0x3F],
    ['F6', 0x40], ['F7', 0x41], ['F8', 0x42], ['F9', 0x43], ['F10', 0x44],
    ['NumLock', 0x45], ['ScrollLock', 0x46],
    ['Numpad7', 0x47], ['Numpad8', 0x48], ['Numpad9', 0x49], ['NumpadSubtract', 0x4A],
    ['Numpad4', 0x4B], ['Numpad5', 0x4C], ['Numpad6', 0x4D], ['NumpadAdd', 0x4E],
    ['Numpad1', 0x4F], ['Numpad2', 0x50], ['Numpad3', 0x51], ['Numpad0', 0x52], ['NumpadDecimal', 0x53],
    ['IntlBackslash', 0x56], ['F11', 0x57], ['F12', 0x58],
    ['IntlRo', 0x73], ['IntlYen', 0x7D]
  ]);
  add(1, [
    ['NumpadEnter', 0x1C], ['ControlRight', 0x1D], ['NumpadDivide', 0x35], ['AltRight', 0x38],
    ['Home', 0x47], ['ArrowUp', 0x48], ['PageUp', 0x49], ['ArrowLeft', 0x4B], ['ArrowRight', 0x4D],
    ['End', 0x4F], ['ArrowDown', 0x50], ['PageDown', 0x51], ['Insert', 0x52], ['Delete', 0x53],
    ['MetaLeft', 0x5B], ['MetaRight', 0x5C], ['ContextMenu', 0x5D]
  ]);

  function codeToScan(code) {
    const hit = typeof code === 'string' ? CODES.get(code) : undefined;
    return hit ? { scan: hit.scan, ext: hit.ext } : null;
  }

  function clampInt(n, lim) {
    return Math.max(-lim, Math.min(lim, Math.round(n)));
  }
  function isInt(n, min, max) {
    return Number.isInteger(n) && n >= min && n <= max;
  }

  // One event from the wire -> one helper line, or null if it is malformed.
  function toLine(ev) {
    if (!Array.isArray(ev)) return null;
    const [t, a, b] = ev;
    switch (t) {
      case 'm':
        // Outside [0, 1] is dropped, not clamped, so a bad point never moves the cursor.
        if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || a > 1 || b < 0 || b > 1) return null;
        return 'm ' + Math.round(a * 65535) + ' ' + Math.round(b * 65535);
      case 'r':
        if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
        return 'r ' + clampInt(a, MOVE_CLAMP) + ' ' + clampInt(b, MOVE_CLAMP);
      case 'w':
        if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
        return 'w ' + clampInt(a, WHEEL_CLAMP) + ' ' + clampInt(b, WHEEL_CLAMP);
      case 'b':
        if (!isInt(a, 0, 4) || !isInt(b, 0, 1)) return null;
        return 'b ' + a + ' ' + b;
      case 'k': {
        const key = codeToScan(a);
        if (!key || !isInt(b, 0, 1)) return null;
        return 'k ' + key.scan + ' ' + key.ext + ' ' + b;
      }
      default:
        return null;
    }
  }

  // Never throws: whatever arrives over the network, bad events are skipped one by one.
  function toHelperLines(events) {
    if (!Array.isArray(events)) return [];
    const out = [];
    for (const ev of events.slice(0, RC.MAX_EVENTS)) {
      const line = toLine(ev);
      if (line) out.push(line);
    }
    return out;
  }

  const INT = /^-?\d+$/;
  // Last check before a line reaches the helper's stdin: exactly what toHelperLines
  // can produce (plus 'u'), with every number range-checked, not just the shape.
  function isHelperLine(line) {
    if (typeof line !== 'string') return false;
    if (line === 'u') return true;
    const p = line.split(' ');
    if (!p.slice(1).every(s => INT.test(s))) return false;
    const n = p.slice(1).map(Number);
    switch (p[0]) {
      case 'm': return n.length === 2 && isInt(n[0], 0, 65535) && isInt(n[1], 0, 65535);
      case 'r': return n.length === 2 && isInt(n[0], -MOVE_CLAMP, MOVE_CLAMP) && isInt(n[1], -MOVE_CLAMP, MOVE_CLAMP);
      case 'w': return n.length === 2 && isInt(n[0], -WHEEL_CLAMP, WHEEL_CLAMP) && isInt(n[1], -WHEEL_CLAMP, WHEEL_CLAMP);
      case 'b': return n.length === 2 && isInt(n[0], 0, 4) && isInt(n[1], 0, 1);
      case 'k': return n.length === 3 && isInt(n[0], 1, 255) && isInt(n[1], 0, 1) && isInt(n[2], 0, 1);
      default: return false;
    }
  }

  const SID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
  function newSid() {
    let s = '';
    for (let i = 0; i < 8; i++) s += SID_CHARS[Math.floor(Math.random() * SID_CHARS.length)];
    return s;
  }

  // Sharer side: at most one pending request or one active session at a time, so a
  // second friend never gets a prompt on top of (or during) a running session.
  function createHost() {
    let pend = null;
    let act = null;
    const copy = (o) => (o ? { peerId: o.peerId, sid: o.sid } : null);
    return {
      request(peerId, sid, now) {
        if (pend || act) return 'busy';
        pend = { peerId, sid, at: now };
        return 'ask';
      },
      pending() { return pend ? { peerId: pend.peerId, sid: pend.sid, at: pend.at } : null; },
      answer(allow) {
        if (!pend) return null;
        const r = copy(pend);
        if (allow) act = r;
        pend = null;
        return copy(r);
      },
      expire(now) {
        if (!pend || now - pend.at < RC.REQUEST_TIMEOUT_MS) return null;
        const r = copy(pend);
        pend = null;
        return r;
      },
      active() { return copy(act); },
      accepts(peerId, sid) { return !!act && act.peerId === peerId && act.sid === sid; },
      end() {
        const r = copy(act);
        act = null;
        return r;
      },
      drop(peerId) {
        if (pend && pend.peerId === peerId) {
          const r = Object.assign(copy(pend), { was: 'asking' });
          pend = null;
          return r;
        }
        if (act && act.peerId === peerId) {
          const r = Object.assign(copy(act), { was: 'active' });
          act = null;
          return r;
        }
        return null;
      }
    };
  }

  // Controller side: batches events into one send per BATCH_MS and remembers what is
  // held down, so releaseAll() can lift it all when the session ends mid-press.
  function createSender(send, schedule = setTimeout) {
    let queue = [];
    let scheduled = false;
    const down = new Map(); // insertion order = order first pressed

    function flush() {
      scheduled = false;
      if (!queue.length) return;
      const q = queue;
      queue = [];
      for (let i = 0; i < q.length; i += RC.MAX_EVENTS) send(q.slice(i, i + RC.MAX_EVENTS));
    }

    function track(ev) {
      const [t, a, b] = ev;
      if (t !== 'b' && t !== 'k') return;
      const id = t + ':' + a;
      if (b) { if (!down.has(id)) down.set(id, [t, a]); }
      else down.delete(id);
    }

    // Relative moves are summed into the queued one before them, but each 'r' is
    // clamped to ±MOVE_CLAMP on the way to the helper: a fast flick in Game mouse
    // would lose everything past that. So a sum that would not fit starts a new
    // 'r', and a single step that big is cut into pieces that each fit.
    const fits = (n) => Math.abs(n) <= MOVE_CLAMP;
    function pushRelative(dx, dy) {
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
      const last = queue.length ? queue[queue.length - 1] : null;
      if (last && last[0] === 'r' && fits(last[1] + dx) && fits(last[2] + dy)) {
        queue[queue.length - 1] = ['r', last[1] + dx, last[2] + dy];
        return;
      }
      // At most MAX_EVENTS pieces: no real mouse moves that far between two events.
      for (let n = 0; (dx || dy) && n < RC.MAX_EVENTS; n++) {
        const px = Math.max(-MOVE_CLAMP, Math.min(MOVE_CLAMP, dx));
        const py = Math.max(-MOVE_CLAMP, Math.min(MOVE_CLAMP, dy));
        queue.push(['r', px, py]);
        dx -= px;
        dy -= py;
      }
    }

    function push(ev) {
      if (!Array.isArray(ev)) return;
      track(ev);
      const t = ev[0];
      if (t === 'm') {
        // Replace an earlier queued move only if nothing but moves/relative moves came
        // after it; a move must not jump over a button press.
        let i = queue.length - 1;
        while (i >= 0 && queue[i][0] === 'r') i--;
        if (i >= 0 && queue[i][0] === 'm') queue[i] = ev;
        else queue.push(ev);
      } else if (t === 'r') {
        pushRelative(ev[1], ev[2]);
      } else {
        queue.push(ev);
      }
      if (!scheduled) {
        scheduled = true;
        schedule(flush, RC.BATCH_MS);
      }
    }

    function releaseAll() {
      for (const [t, a] of down.values()) queue.push([t, a, 0]);
      down.clear();
      flush();
    }

    return {
      push,
      flush,
      releaseAll,
      held() { return Array.from(down.values(), v => v.slice()); }
    };
  }

  // Wheel events -> whole notches for 'w' (positive = down/right, as in the DOM).
  // deltaMode 0 is pixels (about 100 per notch), 1 is lines (3 per notch), 2 is
  // pages. A touchpad sends many small pixel steps, so each axis keeps the
  // fraction of a notch left over and adds the next step to it: ten steps of 10
  // pixels make one notch, not ten. One wheel per session, so a leftover never
  // spills into the next one.
  function createWheel() {
    const acc = [0, 0];
    function axis(i, delta, per) {
      if (!Number.isFinite(delta) || delta === 0) return 0;
      // Round off float noise, or ten steps of 0.1 would add up to 0.9999999999999999.
      acc[i] = Math.round((acc[i] + delta / per) * 1e9) / 1e9;
      const n = Math.trunc(acc[i]);
      acc[i] -= n; // keep only the fraction: a huge step is clamped, not saved up for later
      return Math.max(-WHEEL_CLAMP, Math.min(WHEEL_CLAMP, n)) || 0; // || 0: no -0
    }
    return {
      add(dx, dy, deltaMode) {
        const per = deltaMode === 1 ? 3 : deltaMode === 2 ? 1 : 100;
        return [axis(0, dx, per), axis(1, dy, per)];
      },
      reset() { acc[0] = 0; acc[1] = 0; }
    };
  }

  // Which part of the desktop the helper maps 'm' moves onto, as its command-line
  // arguments. A shared screen becomes that monitor's rectangle in physical pixels
  // (the helper is DPI aware, Electron's bounds are not, hence toPhysical); a
  // shared window becomes its handle, so the helper can follow it as it moves.
  function targetFromSource(source, displays, toPhysical) {
    if (!source || typeof source.id !== 'string') return null;
    const m = /^window:(\d{1,20}):/.exec(source.id);
    if (m) return Number(m[1]) > 0 ? ['window', m[1]] : null;
    if (!/^screen:/.test(source.id) || !Array.isArray(displays)) return null;
    const did = source.display_id == null ? '' : String(source.display_id);
    // Some systems leave display_id empty; with a single monitor there is no doubt which one it is.
    const d = did ? displays.find(x => x && String(x.id) === did)
      : (displays.length === 1 ? displays[0] : null);
    if (!d || !d.bounds || typeof toPhysical !== 'function') return null;
    const r = toPhysical(d.bounds);
    if (!r) return null;
    const box = [r.x, r.y, r.width, r.height].map(Math.round);
    if (!box.every(Number.isFinite) || box[2] <= 0 || box[3] <= 0) return null;
    return ['screen'].concat(box.map(String));
  }

  return { RC, videoPoint, codeToScan, toHelperLines, isHelperLine, newSid, createHost, createSender, createWheel, targetFromSource };
});
