// Runs the end-to-end scenarios in one isolated VS Code (docs/dev/e2e.md).
//
//   npm run test:e2e                          every area
//   npm run test:e2e -- --area chat           only the chat area (--area chat,sidebar for several)
//   npm run test:e2e -- --only stream         one scenario, by its exact name (repeat or comma-separate for several)
//   npm run test:e2e -- stop permission       only the scenarios whose name contains one of the words
//
// Scenarios live one module per area in test/e2e/scenarios/. Exits 1 when a scenario fails, 2 when an area or scenario
// name matches nothing. A failing scenario prints what the window showed and leaves a screenshot, both from before its
// cleanup, and the stand-in's events, in .e2e-out/.
// E2E_KEEP=1 keeps the sandbox folder (logs, settings, events) and prints where it is.

import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OUT, events, failureReporter, hideSandbox, killApp, launch, makeSandbox, realProfileCheck, recordToasts, removeSandbox, resetOut, resetWorkbench, seededFiles, sessionIdFor, within } from './harness.mjs';

const SCENARIO_TIMEOUT_MS = 90_000;
const RESET_TIMEOUT_MS = 20_000;
const ESCAPE_TIMEOUT_MS = 20_000;
const AREAS_DIR = fileURLToPath(new URL('./scenarios/', import.meta.url));

/** Splits `--flag a,b`, `--flag=a,b` and repeats of them into one list; everything else is a positional word. */
function parseArgs(argv) {
  const flags = { area: [], only: [] };
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(area|only)(?:=(.*))?$/.exec(argv[i]);
    if (m) {
      const value = m[2] ?? argv[++i];
      if (!value) fail(`--${m[1]} needs a value`);
      flags[m[1]].push(...value.split(',').map((v) => v.trim()).filter(Boolean));
    } else if (argv[i].startsWith('-')) {
      fail(`Unknown option ${argv[i]}. Options: --area <a,b>, --only <scenario>`);
    } else {
      words.push(argv[i]);
    }
  }
  return { ...flags, words };
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

/** Every area module, by file name: adding an area is adding a file. */
async function loadAreas() {
  const files = readdirSync(AREAS_DIR).filter((f) => f.endsWith('.mjs')).sort();
  const areas = [];
  for (const f of files) {
    const area = (await import(pathToFileURL(path.join(AREAS_DIR, f)).href)).default;
    const expected = f.replace(/\.mjs$/, '');
    if (!area || area.name !== expected || !Array.isArray(area.scenarios)) {
      fail(`scenarios/${f} must export default { name: '${expected}', scenarios: [...] }`);
    }
    areas.push(area);
  }
  return areas;
}

const args = parseArgs(process.argv.slice(2));
const allAreas = await loadAreas();
const known = allAreas.map((a) => a.name);
const unknown = args.area.filter((a) => !known.includes(a));
if (unknown.length) fail(`Unknown area ${unknown.join(', ')}. Areas: ${known.join(', ')}`);

// Session ids are numbered over every area, so a scenario keeps its session whichever areas are chosen.
let n = 0;
const planned = [];
for (const area of allAreas) {
  const fixtures = {};
  const fixtureSessions = (area.sessions ?? []).map((f) => ({ key: f.key, id: sessionIdFor(++n), prompt: f.prompt, source: f.source }));
  for (const f of fixtureSessions) fixtures[f.key] = { id: f.id, title: f.prompt };
  const scenarios = area.scenarios.map((sc) => ({ ...sc, area: area.name, id: sessionIdFor(++n), title: sc.prompt, fixtures }));
  planned.push({ area, fixtureSessions, scenarios });
}

const everyScenario = planned.flatMap((p) => p.scenarios);
const missing = args.only.filter((name) => !everyScenario.some((sc) => sc.name === name));
if (missing.length) fail(`No scenario named ${missing.join(', ')}. Scenarios: ${everyScenario.map((sc) => sc.name).join(', ')}`);

const chosenAreas = planned.filter((p) => !args.area.length || args.area.includes(p.area.name));
const chosen = chosenAreas
  .flatMap((p) => p.scenarios)
  .filter((sc) => !args.only.length || args.only.includes(sc.name))
  .filter((sc) => !args.words.length || args.words.some((w) => sc.name.includes(w)));
if (!chosen.length) fail(`No scenario matches ${[...args.area, ...args.only, ...args.words].join(', ')}. Scenarios: ${everyScenario.map((sc) => sc.name).join(', ')}`);

resetOut();
const sandboxSessions = [
  ...chosenAreas.filter((p) => chosen.some((sc) => sc.area === p.area.name)).flatMap((p) => p.fixtureSessions),
  ...chosen,
].map((x) => ({ id: x.id, prompt: x.prompt, log: x.log, files: x.files, source: x.source }));
const s = makeSandbox(sandboxSessions);
// An area that needs sessions richer than the two-record default writes them here, into the sandbox, before VS Code starts.
for (const p of chosenAreas.filter((p) => chosen.some((sc) => sc.area === p.area.name))) await p.area.seed?.(s);
console.log(`Sandbox: ${s.dir}`);

// Every seeded session file, checked after each scenario: a seeded log that vanishes mid-run (SA-182: Windows' temp
// cleanup took the back-dated ones when the sandbox was in %TEMP%) fails the run by name, not as a dozen scenarios
// that cannot find their sessions.
const seeded = seededFiles(s);
const lost = [];
function checkSeeded(after) {
  const gone = seeded.filter((f) => !lost.some((l) => l.file === f) && !existsSync(f));
  if (!gone.length) return;
  for (const file of gone) lost.push({ file, after });
  const shown = gone.slice(0, 5).map((f) => path.relative(s.dir, f));
  console.log(`LOST ${gone.length} seeded file${gone.length === 1 ? '' : 's'} after ${after}: ${shown.join(', ')}${gone.length > shown.length ? ', ...' : ''}`);
}

/** A failed scenario's events: its own session's, plus any session it names in `dumpIds` (one it works on but did not create). */
function dumpEvents(s, sc) {
  const seen = new Set();
  return [sc.id, ...(sc.dumpIds ?? [])]
    .flatMap((id) => events(s, id))
    .filter((e) => !seen.has(e.i) && seen.add(e.i))
    .sort((a, b) => a.i - b.i);
}

const checkRealProfile = realProfileCheck(s);
let app;
let page;
const results = [];
try {
  ({ app, page } = await launch(s));
  for (const sc of chosen) {
    const started = Date.now();
    const ctx = { page, app, s, id: sc.id, title: sc.title, fixtures: sc.fixtures };
    const shot = path.join(OUT, `${sc.name}.png`);
    ctx.failed = failureReporter(ctx, shot);
    let stuck;
    try {
      // The notification recorder and the reset each have a limit of their own, so one that hangs says so rather than
      // counting against the scenario.
      await within(RESET_TIMEOUT_MS, 'starting the notification recorder before the scenario', () => recordToasts(page));
      await within(SCENARIO_TIMEOUT_MS, 'scenario', async () => {
        // Each scenario starts on an empty editor area, whatever the one before left open (see resetWorkbench).
        await within(RESET_TIMEOUT_MS, 'the reset before the scenario', () => resetWorkbench(page));
        await sc.run(ctx);
      });
      results.push({ area: sc.area, name: sc.name, ok: true, ms: Date.now() - started });
      console.log(`ok   ${sc.area}/${sc.name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    } catch (err) {
      // Already taken when a helper reported the failure before its cleanup; `at` says so if the cleanup then failed too.
      const { error, shows } = await ctx.failed(err);
      const message = hideSandbox(err.message, s.dir);
      const at = error === message ? '' : ` when ${error}`;
      writeFileSync(path.join(OUT, `${sc.name}.events.json`), JSON.stringify(dumpEvents(s, sc), null, 2));
      results.push({ area: sc.area, name: sc.name, ok: false, error: message, shows, ...(at ? { firstError: error } : {}) });
      console.log(`FAIL ${sc.area}/${sc.name}: ${message}\n     showed${at}: ${JSON.stringify(shows)}\n     screenshot: ${shot}`);
      // Close whatever the failure left open (a menu, a dialog) so the next scenario starts clean.
      await within(ESCAPE_TIMEOUT_MS, `the Escape press after the failure of ${sc.area}/${sc.name}`, () => page.keyboard.press('Escape').catch(() => undefined)).catch((late) => (stuck = late.message));
    }
    checkSeeded(`${sc.area}/${sc.name}`);
    // By now the page has answered nothing for the failure's report either, so every later scenario would only time out.
    if (stuck) {
      const left = chosen.length - chosen.indexOf(sc) - 1;
      const error = `${stuck}, so the workbench page no longer answers; ${left} scenario${left === 1 ? '' : 's'} not run`;
      results.push({ area: 'harness', name: 'page-answers', ok: false, error });
      console.log(`FAIL harness/page-answers: ${error}`);
      break;
    }
  }
  results.push({
    area: 'harness',
    name: 'seeded-logs',
    ok: !lost.length,
    ...(lost.length ? { error: `${lost.length} of ${seeded.length} seeded files went missing during the run, first after ${lost[0].after}`, lost } : {}),
  });
  console.log(lost.length ? `FAIL harness/seeded-logs: ${lost.length} of ${seeded.length} seeded files went missing` : `ok   harness/seeded-logs (${seeded.length} files kept)`);
} catch (err) {
  console.error(`The harness could not run: ${err.stack || err.message}`);
  if (page) await page.screenshot({ path: path.join(OUT, 'harness.png') }).catch(() => undefined);
  results.push({ area: 'harness', name: 'harness', ok: false, error: err.message });
} finally {
  if (app) {
    const closed = app.close().catch(() => undefined);
    const timedOut = await Promise.race([closed.then(() => false), new Promise((r) => setTimeout(() => r(true), 20_000))]);
    if (timedOut) killApp(app);
    // Whether this VS Code left anything of the user's own pointing at it (SA-574).
    const { error, note } = checkRealProfile();
    results.push({ area: 'harness', name: 'real-profile', ok: !error, ...(error ? { error } : {}) });
    console.log(error ? `FAIL harness/real-profile: ${error}` : 'ok   harness/real-profile');
    if (note) console.log(`     note: ${note}`);
  }
  if (process.env.E2E_KEEP) {
    console.log(`Kept the sandbox: ${s.dir}`);
  } else {
    await removeSandbox(s);
  }
}

console.log('');
for (const area of [...new Set(results.map((r) => r.area))]) {
  const mine = results.filter((r) => r.area === area);
  const bad = mine.filter((r) => !r.ok).length;
  console.log(`${area}: ${mine.length - bad} passed, ${bad} failed`);
}
const failed = results.filter((r) => !r.ok);
console.log(`Total: ${results.length - failed.length} passed, ${failed.length} failed`);
writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
process.exit(failed.length ? 1 : 0);
