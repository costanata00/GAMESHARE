// In-game overlay: who's talking right now, a reminder when you're muted, and
// who is controlling this PC (remote control).
'use strict';
const list = document.getElementById('list');
const pills = new Map();

function initials(name) {
  return (name || '?').trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '?';
}

function pill(key, make) {
  let p = pills.get(key);
  if (!p) { p = make(); pills.set(key, p); }
  return p;
}

window.overlay.onState((s) => {
  document.body.className = s.corner || 'top left';
  const labels = s.labels || {}; // in the app's language
  const want = [];
  // Someone is controlling this PC: first, in their colour, always.
  if (s.rcBy) {
    const p = pill('!rc', () => {
      const d = document.createElement('div'); d.className = 'pill';
      d.style.boxShadow = '0 0 0 2px var(--pc), 0 4px 14px rgba(0,0,0,.35)';
      const av = document.createElement('span'); av.className = 'av';
      const nm = document.createElement('span'); nm.className = 'nm';
      d.append(av, nm); return d;
    });
    p.style.setProperty('--pc', s.rcBy.color);
    p.querySelector('.av').textContent = initials(s.rcBy.name);
    p.querySelector('.nm').textContent = s.rcBy.text || s.rcBy.name;
    want.push(p);
  }
  if (s.me && s.me.muted) {
    want.push(pill('!muted', () => {
      const d = document.createElement('div'); d.className = 'pill warn';
      d.innerHTML = '<span class="ic mic"></span><span class="nm"></span>'; return d;
    }));
    want[want.length - 1].querySelector('.nm').textContent = labels.muted || 'You’re muted';
  }
  if (s.me && s.me.deafened) {
    want.push(pill('!deaf', () => {
      const d = document.createElement('div'); d.className = 'pill warn';
      d.innerHTML = '<span class="ic deaf"></span><span class="nm"></span>'; return d;
    }));
    want[want.length - 1].querySelector('.nm').textContent = labels.deafened || 'Voices muted';
  }
  for (const t of s.talking || []) {
    const p = pill(t.key, () => {
      const d = document.createElement('div'); d.className = 'pill';
      const av = document.createElement('span'); av.className = 'av';
      const nm = document.createElement('span'); nm.className = 'nm';
      d.append(av, nm); return d;
    });
    p.style.setProperty('--pc', t.color);
    p.querySelector('.av').textContent = initials(t.name);
    p.querySelector('.nm').textContent = t.name;
    want.push(p);
  }
  const keep = new Set(want);
  for (const [k, p] of pills) if (!keep.has(p)) { p.remove(); pills.delete(k); }
  want.forEach((p, i) => { if (list.children[i] !== p) list.insertBefore(p, list.children[i] || null); });
});
