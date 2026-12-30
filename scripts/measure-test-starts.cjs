'use strict';
// Preload for a test run (`node --require ./scripts/measure-test-starts.cjs --test test/x.test.js`): counts and times what each test
// file starts, mostly Git (SA-699). Adds one JSON line per file to the file named in TEST_STARTS_OUT.
if (process.env.NODE_TEST_CONTEXT && /\.test\.js$/.test(process.argv[1] ?? '')) {
  const cp = require('node:child_process');
  const fs = require('node:fs');
  const path = require('node:path');
  const util = require('node:util');
  const t0 = Date.now() - process.uptime() * 1000;
  const c = { git: 0, gitMs: 0, gitSync: 0, gitSyncMs: 0, other: 0, otherMs: 0, watch: 0, vaults: 0 };
  let active = 0, since = 0, gitWall = 0;
  const kind = (f) => (/(^|[\\/])git(\.exe)?$/i.test(String(f)) ? 'git' : 'other');
  const asked = {};
  const count = (f, args) => {
    if (kind(f) !== 'git' || !Array.isArray(args)) return;
    const what = args.find((a, i) => !a.startsWith('-') && args[i - 1] !== '-c') ?? args[0];
    asked[what] = (asked[what] ?? 0) + 1;
  };
  const track = (child, f, args) => {
    count(f, args);
    const k = kind(f), s = Date.now();
    c[k]++;
    if (k === 'git' && active++ === 0) since = s;
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      c[k + 'Ms'] += Date.now() - s;
      if (k === 'git' && --active === 0) gitWall += Date.now() - since;
    };
    child.once('close', end);
    child.once('error', end);
    return child;
  };
  const realSpawn = cp.spawn, realExecFile = cp.execFile;
  // execFile calls the module's own spawn, not this one, so each is wrapped once.
  cp.spawn = (f, ...r) => track(realSpawn(f, ...r), f, r[0]);
  const wrapped = (f, ...r) => track(realExecFile(f, ...r), f, r[0]);
  wrapped[util.promisify.custom] = (f, ...r) => {
    const p = util.promisify(realExecFile)(f, ...r);
    track(p.child, f, r[0]);
    return p;
  };
  cp.execFile = wrapped;
  const realSync = cp.execFileSync;
  cp.execFileSync = (f, ...r) => {
    const s = Date.now();
    count(f, r[0]);
    try { return realSync(f, ...r); } finally {
      if (kind(f) === 'git') { c.gitSync++; c.gitSyncMs += Date.now() - s; } else { c.other++; c.otherMs += Date.now() - s; }
    }
  };
  const realWatch = fs.watch;
  fs.watch = (...a) => (c.watch++, realWatch(...a));
  const realMk = fs.mkdtempSync;
  fs.mkdtempSync = (...a) => (c.vaults++, realMk(...a));
  setImmediate(() => (c.loadMs = Date.now() - t0));
  process.on('exit', () => {
    const cpu = process.cpuUsage();
    fs.appendFileSync(process.env.TEST_STARTS_OUT, JSON.stringify({ file: path.basename(process.argv[1]), s: +((Date.now() - t0) / 1000).toFixed(1), gitWallS: +(gitWall / 1000).toFixed(1), ownCpuS: +((cpu.user + cpu.system) / 1e6).toFixed(1), ...c, asked }) + '\n');
  });
}
