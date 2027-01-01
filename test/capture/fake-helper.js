// Stands in for GameShareCapture.exe: same arguments, same protocol, no window
// and no graphics card. capture.js runs it when it gets this file as the helper
// (in the app: GAMESHARE_CAPTURE_HELPER=<this file>).
//
// FAKE_CAPTURE is JSON that says what it does:
//   start     lines to print right away
//   onQ       lines to print each time a Q arrives
//   error     text for stderr
//   exit      exit code, right after the start lines
//   stubborn  true: stay when stdin closes
//   log       file that gets "args …", "pid …", every line received, and "end"
'use strict';
const fs = require('fs');
const readline = require('readline');

const plan = JSON.parse(process.env.FAKE_CAPTURE || '{}');
const log = (line) => { if (plan.log) fs.appendFileSync(plan.log, line + '\n'); };
const say = (lines, done) => process.stdout.write(lines.map((l) => l + '\n').join(''), done);
const leave = () => { if (plan.exit !== undefined) process.exit(plan.exit); };

log('args ' + process.argv.slice(2).join(' '));
log('pid ' + process.pid);
if (plan.error) fs.writeSync(2, plan.error + '\n');
if (plan.start) say(plan.start, leave); // only once it's all written
else leave();

readline.createInterface({ input: process.stdin })
  .on('line', (line) => {
    log(line);
    if (line.startsWith('Q ')) say(plan.onQ || []);
  })
  .on('close', () => {
    log('end');
    if (!plan.stubborn) process.exit(0);
  });

// Never left behind, whatever happens to the test.
setTimeout(() => process.exit(3), 20_000);
