// What an in-app update carries. Packs one from a temporary copy of the project,
// signed with a key made for it. Opens no windows.
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const asar = require('@electron/asar');
const { packUpdate } = require('../app/update.js');

const ROOT = path.join(__dirname, '..', '..');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

let dir, update;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-pack-test-'));
  update = packUpdate(dir, '99.0.0');
}, { timeout: 60_000 });
after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

test('the capture helper goes along, as it is in the project', () => {
  const file = path.join('bin', 'win32-x64', 'GameShareCapture.exe');
  assert.equal(sha256(asar.extractFile(update.archive, file)), sha256(fs.readFileSync(path.join(ROOT, file))));
});

test('so does the code that uses it, but not what stays with the installer', () => {
  const files = asar.listPackage(update.archive).map((f) => f.replaceAll('\\', '/'));
  for (const f of ['/main.js', '/capture.js', '/window-capture.js']) assert.ok(files.includes(f), `${f} is missing`);
  for (const f of ['/boot.js', '/bin/win32-x64/GameShareAudio.exe', '/bin/win32-x64/GameShareKeys.exe']) {
    assert.ok(!files.includes(f), `${f} shouldn't be there`);
  }
});

// What updater.js and boot.js look at before they use it.
test('the installed loader accepts it', () => {
  const { manifest: text, sig } = JSON.parse(fs.readFileSync(update.feed, 'utf8'));
  const key = crypto.createPublicKey({ key: Buffer.from(update.publicKey, 'base64'), format: 'der', type: 'spki' });
  assert.ok(crypto.verify(null, Buffer.from(text), key, Buffer.from(sig, 'base64')), 'bad signature');
  const manifest = JSON.parse(text);
  const data = fs.readFileSync(update.archive);
  assert.equal(manifest.version, '99.0.0');
  assert.equal(manifest.file, path.basename(update.archive));
  assert.equal(manifest.size, data.length);
  assert.equal(manifest.sha256, sha256(data));
  assert.equal(manifest.shell, Number(/SHELL_API = (\d+)/.exec(fs.readFileSync(path.join(ROOT, 'boot.js'), 'utf8'))[1]));
});
