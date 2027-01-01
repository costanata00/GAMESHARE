// A window to capture in tests, titled gs-capture-probe. Run it with Electron:
//
//   electron probe.js [<width> <height>]
//
// Sizes are the visible picture in physical pixels (default 1280 720). Prints
// "HWND <n>" once the window is on screen, then takes one command per line on
// stdin, and quits when stdin closes:
//
//   size <w> <h>      resize
//   still on|off      stop or resume the animation
//   minimize          minimize
//   restore           back from minimized
//   close             close the window and quit
//   load <n>          graphics work per frame (starts at 0: next to nothing)
//   color <css>       one flat color; only a small square keeps moving, inside
//                     the band from 1/8 to 1/4 of the height, so frames keep coming
'use strict';
const { app, BrowserWindow, screen } = require('electron');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const readline = require('readline');

const [width, height] = process.argv.slice(2).filter((a) => /^\d+$/.test(a)).map(Number);

// Never the real GameShare profile.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'gs-capture-probe-')));
}
app.commandLine.appendSwitch('force-device-scale-factor', '1');
// Keep drawing at full speed behind other windows.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const page = `<!DOCTYPE html><title>gs-capture-probe</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #000; }
  canvas, #flat { position: fixed; inset: 0; width: 100%; height: 100%; }
  #square { position: absolute; top: 12.5%; height: 12.5%; width: 5%; background: #808080; }
</style>
<canvas id="scene"></canvas><div id="flat" hidden><div id="square"></div></div>
<script>
const scene = document.getElementById('scene');
const flat = document.getElementById('flat');
const square = document.getElementById('square');
const gl = scene.getContext('webgl2', { powerPreference: 'high-performance' });
const program = gl.createProgram();
for (const [type, source] of [
  [gl.VERTEX_SHADER, \`#version 300 es
    in vec2 corner;
    void main() { gl_Position = vec4(corner, 0, 1); }\`],
  [gl.FRAGMENT_SHADER, \`#version 300 es
    precision highp float;
    uniform float time;
    uniform int work;
    out vec4 color;
    void main() {
      vec2 p = gl_FragCoord.xy / 300. + vec2(time, time * .6);
      vec3 sum = vec3(0);
      for (int i = 0; i <= work; i++) {
        p = abs(fract(p * 1.07 + .1) - .5) * 2. + sin(p.yx * 1.3 + time * .2) * .12;
        sum += vec3(sin(p.x * 3.), cos(p.y * 3.), sin(p.x + p.y)) / float(work + 1);
      }
      color = vec4(.5 + .9 * sum, 1);
    }\`],
]) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  gl.attachShader(program, shader);
}
gl.linkProgram(program);
gl.useProgram(program);
gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW); // covers the canvas
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
const time = gl.getUniformLocation(program, 'time');
const work = gl.getUniformLocation(program, 'work');

let load = 0, running = 0;
function draw() {
  const now = performance.now() / 1000;
  if (flat.hidden) {
    if (scene.width !== innerWidth || scene.height !== innerHeight) {
      scene.width = innerWidth;
      scene.height = innerHeight;
      gl.viewport(0, 0, innerWidth, innerHeight);
    }
    gl.uniform1f(time, now);
    gl.uniform1i(work, load);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  } else {
    square.style.left = 5 + (now * 40) % 85 + '%';
  }
}
function animate(on) {
  cancelAnimationFrame(running);
  if (on) running = requestAnimationFrame(() => { draw(); animate(true); });
}
animate(true);
addEventListener('resize', draw);
function setColor(css) {
  flat.style.background = css;
  flat.hidden = false;
  scene.hidden = true;
}
</script>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false, frame: false, enableLargerThanScreen: true,
    title: 'gs-capture-probe', webPreferences: { backgroundThrottling: false },
  });
  // Nearly all of it lies past the right edge of the desktop, so it covers only a
  // strip of what the person is doing. Windows captures the whole window anyway.
  const x = Math.max(...screen.getAllDisplays().map(({ bounds }) => bounds.x + bounds.width)) - 60;
  const resize = (w, h) => win.setBounds({ x, y: 0, width: w, height: h });
  resize(width || 1280, height || 720); // asked for above, it would be cut to fit the desktop
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
  const inPage = (code) => win.webContents.executeJavaScript(code + ';0').catch(() => {});

  const commands = {
    size: (w, h) => resize(Number(w), Number(h)),
    still: (state) => inPage(`animate(${state !== 'on'})`),
    minimize: () => win.minimize(),
    restore: () => win.showInactive(), // win.restore() would take the focus
    close: () => win.close(),
    load: (n) => inPage(`load = ${Number(n)}`),
    color: (...css) => inPage(`setColor(${JSON.stringify(css.join(' '))})`),
  };
  // Electron's process.stdin is always empty on Windows, so read the pipe itself.
  readline.createInterface({ input: new net.Socket({ fd: 0 }) })
    .on('line', (line) => {
      const [name, ...args] = line.trim().split(/\s+/);
      if (!win.isDestroyed() && Object.hasOwn(commands, name)) commands[name](...args);
    })
    .on('close', () => app.quit());

  win.showInactive();
  // Shown for real, with the first picture drawn.
  await inPage('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))');
  console.log('HWND ' + win.getNativeWindowHandle().readBigUInt64LE());
});
