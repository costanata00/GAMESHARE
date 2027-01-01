// GameShare — window capture (page). Turns the pictures that capture.js sends
// into an ordinary video track. Knows nothing about rooms or friends.
'use strict';

window.winCapture = (() => {
  const START_MS = 3000; // from start() to the first picture, whatever takes the time
  const TICK_MS = 500;
  const QUIET_TICKS = 6; // 3 s without a picture: it isn't coming back

  const api = {
    // -> Promise<MediaStreamTrack>, once the first picture is in it.
    start,
    // Changes { fps, height } while capturing.
    quality(q) { if (run) window.gameshare.captureQuality(q); },
    stop,
    // The capture ended by itself: 'closed' (the window), 'failed', or 'gpu' (the
    // graphics process died). After 'closed' the track has ended. Otherwise it's
    // left frozen on the last picture, so that it can be replaced; whoever has it
    // stops it.
    onLost: (_reason, _detail) => {},
    // Pictures shown, pictures dropped because the page was behind, and when
    // the last one came (performance.now()).
    stat: { frames: 0, skipped: 0, lastAt: 0 }
  };
  let run = null; // the current capture, see start()

  function start(sourceId, { fps, height }) {
    stop();
    return new Promise((resolve, reject) => {
      const track = new MediaStreamTrackGenerator({ kind: 'video' });
      track.contentHint = 'motion';
      const mine = run = { track, writer: track.writable.getWriter(), resolve, reject, started: false, quiet: 0, limit: null, watch: null };
      mine.limit = setTimeout(() => lose('failed', 'timed out'), START_MS);
      Object.assign(api.stat, { frames: 0, skipped: 0, lastAt: 0 });
      window.gameshare.captureStart(sourceId, { fps, height })
        .then((r) => { if (run === mine && !r.ok) lose('failed', r.error); })
        .catch((e) => { if (run === mine) lose('failed', e.message); });
    });
  }

  function begin() {
    clearTimeout(run.limit);
    run.started = true;
    // Counting ticks instead of time: after the PC sleeps, or the page hangs,
    // pictures get their 3 s again.
    run.watch = setInterval(() => { if (++run.quiet > QUIET_TICKS) lose('failed', 'no frames'); }, TICK_MS);
    run.resolve(run.track);
  }

  function onFrame(shared) {
    try {
      if (!run) return;
      const { writer } = run;
      const frame = shared.getVideoFrame();
      run.quiet = 0; // only now: pictures that can't be opened don't count
      api.stat.lastAt = performance.now();
      if (!(writer.desiredSize > 0)) {
        frame.close();
        api.stat.skipped++;
        return;
      }
      writer.write(frame).catch(() => frame.close());
      api.stat.frames++;
      if (!run.started) begin();
    } finally { shared.release(); } // the video frame keeps what it needs
  }

  // Lets go of the current run, and of the helper.
  function drop() {
    const was = run;
    run = null;
    clearTimeout(was.limit);
    clearInterval(was.watch);
    window.gameshare.captureStop();
    return was;
  }

  function stop() {
    if (!run) return;
    const was = drop();
    was.track.stop();
    was.reject(new Error('stopped')); // does nothing once it has started
  }

  function lose(reason, detail) {
    if (!run) return;
    const was = drop();
    if (reason === 'closed' || !was.started) was.track.stop();
    if (was.started) api.onLost(reason, detail);
    else was.reject(new Error(detail || reason));
  }

  window.gameshare.onCaptureFrame(onFrame);
  window.gameshare.onCaptureEnded(lose);
  return api;
})();
