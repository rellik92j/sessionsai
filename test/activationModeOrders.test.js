// The permission mode a chat starts in (SA-829), over many random orders of everything that changes it, in the bundled
// extension against a fake VS Code API. activationMode.test.js has the orders known by name; this one finds the others.
//
// A normal run takes ORDERS orders from a fixed seed. For a longer one: SESSIONSAI_MODE_ORDERS=3000, with
// SESSIONSAI_MODE_SEED=<n> to start at another seed and SESSIONSAI_MODE_FAILURES=<n> to go on after the first failure. A
// failure names its seed and the shortest order that still fails; SESSIONSAI_MODE_STEPS='[["log","plan"],...]' replays one.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const cp = require('child_process');
const { deactivateBundle, activateWithSidebar } = require('./helpers/activation');
const { asked, answered, claudeHere } = require('./helpers/modeClaude');

const ORDERS = Number(process.env.SESSIONSAI_MODE_ORDERS) || 50;
const SEED = Number(process.env.SESSIONSAI_MODE_SEED) || 86;
const STEPS = 40;

// ---------- the rule ----------
//
// The next start is in the mode the button shows, and lets no more run than the newest of these allows:
// - a mode picked in the tab that no process has run in yet;
// - else the last change of the session's mode, by a pick a process ran in, by Claude, by an approved plan or in a
//   terminal. One that can't be put in order, a terminal's change of only the mode while a chat has its process,
//   counts only where it is the stricter one;
// - with none of these, Claude Code's settings: what they gave as the button showed it or give now, the stricter one.
// "Allow for this session" is no such change once its process has exited by itself, or where a mode was picked and used.
// `dontAsk` lets no more run than Ask me. Chat here never starts in it: as before any mode was picked and used, a session
// last in it starts as one with no mode.

const RANK = { plan: 0, default: 1, dontAsk: 1, acceptEdits: 2, auto: 3 };
const stricter = (a, b) => (a !== undefined && (b === undefined || RANK[a] < RANK[b]) ? a : b);
const looser = (a, b) => (RANK[a] >= RANK[b] ? a : b);
/** The button's mode as Claude Code names it. */
const cli = (button) => (button === 'ask' || button === 'deny' ? 'default' : button);

/** The loosest mode the tab's next start may be in. */
function allowed(tab, settings) {
  if (tab.pick) {
    return cli(tab.pick.mode);
  }
  const { changes, picked } = tab.session;
  const after = (list) => {
    // `before`: the mode before an "Allow for this session" that nothing has followed.
    const known = list.findLast((c) => !c.unordered) ?? {};
    const other = list.at(-1)?.unordered ? list.at(-1).mode : undefined;
    const mode = stricter(other, known.mode);
    const before = known.before && stricter(other, known.before);
    const last = before && (picked || tab.exited) ? before : mode;
    return last && (last !== 'dontAsk' || picked) ? last : stricter(cli(tab.seen), settings);
  };
  // Of a terminal's changes that the window has not read yet, any first ones may count.
  const most = [...changes.keys(), changes.length].map((n) => after(changes.filter((c, i) => !c.unread || i < n))).reduce(looser);
  return tab.follows ? stricter(most, settings) : most;
}

// ---------- the steps ----------

const PICKS = ['ask', 'acceptEdits', 'plan', 'auto', 'deny'];
const LOGGED = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'];
const TEXTS = ['Hello', 'Hello', 'to:plan', 'to:plan', 'die', 'to:plan die', 'grant', 'grant', 'grant', 'grant die', 'plancard', 'plancard', 'plancard die'];

/** Numbers from 0 up to 1 that are the same for the same seed (mulberry32). */
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** One random step: what happens, in which of the open tabs, and how. Mostly in the tab of the last one, and going on there. */
function anyStep(rnd, tabs, last) {
  const one = (list) => list[Math.floor(rnd() * list.length)];
  const tab = rnd() < 0.7 ? last : Math.floor(rnd() * 3);
  const t = tabs[tab % (tabs.length || 1)];
  const next = !t ? 'open' : t.waits || t.open === 'held' ? 'release' : t.open ? 'answer' : t.ending ? 'send' : one(['send', 'end']);
  const what = one([...Array(10).fill(next), 'pick', 'pick', 'end', 'terminal', 'terminal', 'read', 'read', 'read', 'settings', 'fork', 'close', 'open']);
  const how = { send: () => [one(TEXTS), rnd() < 0.35], pick: () => [one([...PICKS, PICKS.find((mode) => mode === t?.panel.shown) ?? 'plan'])], answer: () => [one(['default', 'acceptEdits', 'auto'])], end: () => [rnd() < 0.6], terminal: () => [one(LOGGED), rnd() < 0.5], settings: () => [one(LOGGED)] }[what];
  return [what, tab, ...(how?.() ?? [])];
}

// Timers up to this long are the extension's own short waits: they run at once here, and quiet() waits for them.
const SHORT = 250;
const shortTimers = new Set();
const realTimers = { setTimeout, clearTimeout };
const quiet = async () => {
  for (let still = 0; still < 5; still++) {
    await new Promise(setImmediate);
    if (shortTimers.size || process.getActiveResourcesInfo().some((r) => /^(FSReq|CloseReq)/.test(r))) {
      still = -1;
    }
  }
};

/** Runs the steps, those that can happen where they come, and resolves to what was wrong with a start, if anything. */
async function run(world, id, steps, rnd) {
  const { root, state } = world;
  const repo = path.join(root, 'repos', id.slice(-12));
  const logs = path.join(root, 'projects', 'C--repo');
  const done = [];
  const tabs = [];
  let settings = 'default';
  let wrong;
  let last = 0;
  const file = (session) => path.join(logs, `${session.id}.jsonl`);
  const write = (session, ...records) => fs.appendFileSync(file(session), records.map((r) => `${JSON.stringify({ cwd: repo, sessionId: session.id, ...r })}\n`).join(''));
  const flag = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const button = (tab) => tab.panel.shown;

  // A pick counts as used once a process runs in it.
  const use = (p, pick) => {
    p.session.picked = true;
    p.session.changes.push({ mode: p.mode });
    p.before = undefined;
    // Not one made after End chat, which is for the next chat.
    if (p.tab.pick === pick) {
      p.tab.pick = undefined;
    }
  };
  const changed = (p, mode, before) => {
    p.mode = mode;
    p.before = before;
    p.session.changes.push({ mode, before });
    if (p.tab.follows && p.session.changes.length > 1 && p.settings !== mode) {
      p.tab.follows = false;
    }
    if (p.tab.p === p && !p.ended && p.tab.pick && cli(p.tab.pick.mode) === mode) {
      use(p, p.tab.pick);
    }
  };

  world.spawn = (args) => {
    const tab = tabs.find((t) => t.sending && t.session.id === flag(args, '--resume') && !!t.unmade === args.includes('--fork-session'));
    assert.ok(tab, 'a message asked for this start');
    tab.sending = false;
    const passed = flag(args, '--permission-mode');
    const mode = passed ?? settings;
    const most = allowed(tab, settings);
    const about = `started with ${passed ?? 'no flag'} (${mode}), where the button showed ${button(tab)}, and ${tab.seen} before; the rule allows ${most}`;
    world.starts = (world.starts ?? 0) + 1;
    if (cli(button(tab)) !== mode || RANK[mode] > RANK[most] || RANK[mode] > RANK[cli(tab.seen)] || (!passed && (tab.pick || tab.session.picked))) {
      wrong ??= about;
    }
    done.push(`  -> ${about}`);
    // A fork is a session of its own.
    const session = tab.unmade ? { id: flag(args, '--session-id'), changes: [], picked: tab.session.picked } : tab.session;
    const p = (tab.p = { tab, session, mode, settings, up: true, pick: tab.pick, gates: new Set(tab.held ? ['held'] : []) });
    tab.follows = !passed && !tab.session.changes.length;
    p.child = claudeHere(args, { cwd: repo, env: { CLAUDE_CONFIG_DIR: root } }, (what, to) => {
      if (what === 'init') {
        if (!p.inited) {
          p.inited = true;
          tab.session = session;
          tab.unmade = false;
          if (p.pick) {
            use(p, p.pick);
          }
        }
        changed(p, to, p.before);
      } else if (what === 'status') {
        changed(p, to);
      } else if (what === 'result') {
        p.replied = true;
      } else if (what === 'exit') {
        p.up = false;
        tab.exited = !p.ended;
      }
    }, p.gates);
    return p.child;
  };

  const opened = async (command, session) => {
    const count = state.panels.length;
    await state.commands[`claudeSessions.${command}`]({ sessionKey: `claude:${session.id}` });
    await quiet();
    return state.panels.length > count ? tabs[tabs.push({ panel: state.panels.at(-1), session }) - 1] : undefined;
  };
  /** Waits for the reply, or for the card that is in its way. */
  const reply = async (tab) => {
    const { p } = tab;
    for (let i = 0; !p.replied && !tab.panel.bar?.awaiting; i++) {
      assert.ok(i < 2000, 'a reply or a card');
      await quiet();
    }
    await quiet();
    tab.open = p.replied ? undefined : 'card';
  };

  /** A session can't be forked in the middle of a reply. */
  const atWork = (session) => tabs.some((o) => (o.open || o.ending || o.sending) && o.session === session && !o.unmade);
  const can = {
    send: (t) => !t.open && !t.waits && !(t.unmade && atWork(t.session)),
    release: (t) => t.open === 'held' || !!t.ending,
    answer: (t) => t.open === 'card' && !t.ending,
    end: (t) => !!t.chat && !t.ending,
    fork: (t) => !!t.session.known && tabs.length < 3 && !atWork(t.session),
    close: (t) => t.open !== 'held' && !t.ending,
    open: () => !tabs.length || tabs.every((t) => t.chat),
  };
  const act = {
    pick: async (t, mode) => {
      const p = t.p?.up && !t.p.ended && t.p.inited ? t.p : undefined;
      t.pick = { mode };
      if (p && cli(mode) === p.mode) {
        use(p, t.pick);
      }
      t.follows = false;
      await t.panel.onMessage({ command: 'chatMode', mode, seq: (t.seq = (t.seq ?? 0) + 1) });
      if (mode === 'deny' && t.open === 'card' && !t.ending) {
        // Declines the card that waits, so the reply goes on.
        t.panel.bar = undefined;
        await reply(t);
      }
    },
    send: async (t, text, held) => {
      const starts = !(t.chat && t.p?.up);
      const waits = !!t.ending;
      t.held = held && starts && !waits;
      t.sending = starts;
      t.chat = true;
      t.text = text;
      if (!starts) t.p.replied = false;
      const sent = t.panel.onMessage({ command: 'chatSend', text, mode: button(t) });
      if (waits) {
        t.waits = true;
        return;
      }
      await sent;
      assert.ok(!t.sending, 'the message started a process');
      if (t.held) {
        t.open = 'held';
      } else {
        await reply(t);
      }
    },
    /** What a process waits for: before its first message (`held`), or before it exits (`slow`). */
    release: async (t) => {
      const { p, sending } = t;
      t.open = t.waits = undefined;
      p.gates.add('go');
      if (t.ending) {
        await t.ending;
        t.ending = undefined;
        for (let i = 0; sending && t.p === p; i++) {
          assert.ok(i < 2000, 'the start of the waiting message');
          await quiet();
        }
      }
      if (!t.ending && t.chat) {
        await reply(t);
      }
      p.gates.delete('go');
    },
    answer: async (t, planMode) => {
      const plan = t.text.includes('plancard');
      const mode = plan ? planMode : 'acceptEdits';
      changed(t.p, mode, plan ? undefined : (t.p.before ?? t.p.mode));
      await t.panel.onMessage({ command: 'chatPermission', requestId: 'card', allow: true, ...(plan ? { planMode: { default: 'ask' }[planMode] ?? planMode } : { session: true }) });
      await reply(t);
    },
    end: async (t, slow) => {
      const { p } = t;
      slow &&= p.up;
      if (slow) p.gates.add('slow');
      p.ended = true;
      t.chat = t.exited = t.follows = false;
      const ending = t.panel.onMessage({ command: 'chatEnd' });
      if (slow || t.open === 'held') {
        t.ending = ending;
        if (t.open !== 'held') t.open = undefined;
      } else {
        t.open = undefined;
        await ending;
      }
    },
    terminal: async (t, mode, turn) => {
      const timestamp = new Date().toISOString();
      const n = `${id}-${done.length}`;
      const { session } = t;
      write(session, ...(turn ? [asked(mode, { uuid: `t${n}`, timestamp }), answered({ uuid: `u${n}`, timestamp, message: { ...answered().message, id: `m-${n}` } })] : [{ type: 'permission-mode', permissionMode: mode }]));
      session.changes.push({ mode, unread: true, unordered: !turn && !session.changes.at(-1)?.dated && tabs.some((o) => o.p?.up && o.p.session === session), dated: turn || session.changes.at(-1)?.dated });
      tabs.filter((o) => o.session === session).forEach((o) => (o.follows = false));
    },
    read: async () => {
      await state.commands['claudeSessions.refresh']();
      for (const { session } of [{ session: first }, ...tabs]) {
        session.known = fs.existsSync(file(session));
        session.changes.forEach((c) => (c.unread = false));
      }
    },
    settings: async (t, mode) => {
      settings = mode;
      fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode: mode } }));
    },
    fork: async (t) => {
      // A mode picked in the original's own tab is the fork's too.
      const original = tabs.find((o) => o.session === t.session && !o.unmade);
      Object.assign(await opened('forkSession', t.session), { unmade: true, pick: original?.pick });
    },
    close: async (t) => {
      tabs.splice(tabs.indexOf(t), 1);
      t.panel.dispose();
      for (let i = 0; t.p?.up; i++) {
        assert.ok(i < 2000, 'the exit of a closed tab');
        await quiet();
      }
    },
    open: async (t) => {
      if (!tabs.some((o) => o.session === first && !o.unmade)) await opened('openTranscript', first);
    },
  };

  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  const mode = rnd && ['default', 'default', 'acceptEdits', 'plan', 'auto', undefined][Math.floor(rnd() * 6)];
  const first = { id, changes: [], known: true };
  const start = steps[0]?.[0] === 'log' ? steps[0][1] : mode;
  write(first, asked(start), answered());
  if (start) first.changes.push({ mode: start });
  done.push(['log', start]);
  try {
    await state.commands['claudeSessions.refresh']();
    await opened('openTranscript', first);
    for (let i = 0; !wrong && (i < (rnd ? STEPS : steps.length)); i++) {
      const [what, tab, ...how] = rnd ? anyStep(rnd, tabs, last) : steps[i];
      if (what === 'log') continue;
      const t = tabs[tab % (tabs.length || 1)];
      if ((!t && what !== 'open') || !(can[what]?.(t) ?? true)) continue;
      done.push([what, tab, ...how]);
      last = tab;
      world.clock(5000);
      for (const o of tabs) o.seen = button(o);
      await act[what](t, ...how);
      await quiet();
    }
  } catch (err) {
    wrong ??= err.stack;
  }
  // Lets whatever still waits go, and leaves nothing for the next order.
  tabs.forEach((t) => t.p?.gates.add('go'));
  world.spawn = () => assert.fail('the order is over');
  for (const t of tabs) {
    t.sending = false;
    t.panel.dispose();
  }
  for (let i = 0; i < 2000 && tabs.some((t) => t.p?.up); i++) await quiet();
  await quiet();
  fs.readdirSync(logs).forEach((name) => fs.rmSync(path.join(logs, name), { recursive: true, force: true }));
  return { wrong, done };
}

const shown = (done) => done.map((d) => (Array.isArray(d) ? JSON.stringify(d) : d)).join('\n');

test(`${ORDERS} random orders of what changes the mode: each start is in the mode the button shows, and no less strict than the rule`, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-mode-orders-'));
  const none = path.join(root, 'none');
  const state = { projectsDir: path.join(root, 'projects'), config: { copilotDir: none, vscodeUserDir: none, claudeCommand: process.execPath }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], warnings: [], terminals: [], infos: [] };
  // The button, from the page as it is drawn and each state posted to it after.
  state.onPanel = (panel) => {
    let html = '';
    Object.defineProperty(panel.webview, 'html', {
      get: () => html,
      set: (to) => {
        html = to;
        panel.shown = /"state":\{.*?"mode":"(\w+)"/s.exec(to.replace(/&quot;/g, '"'))?.[1] ?? panel.shown;
      },
    });
    panel.webview.postMessage = async (m) => {
      if (m.type === 'chatState') {
        panel.bar = m;
        panel.shown = m.mode;
      }
    };
  };
  const realSpawn = cp.spawn;
  const world = { root, state };
  // Each step is seconds after the one before, so a terminal's turn is dated after the chat's.
  let now = Date.now() + 3_600_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  world.clock = (ms) => t.mock.timers.setTime((now += ms));
  globalThis.setTimeout = (f, ms = 0, ...args) => {
    if (ms > SHORT) return realTimers.setTimeout(f, ms, ...args);
    const timer = realTimers.setTimeout(() => (shortTimers.delete(timer), f(...args)), ms / 50);
    shortTimers.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => (shortTimers.delete(timer), realTimers.clearTimeout(timer));
  try {
    fs.mkdirSync(path.join(root, 'projects', 'C--repo'), { recursive: true });
    cp.spawn = (exe, args, opts) => (exe === process.execPath && args.includes('--input-format') ? world.spawn(args) : realSpawn(exe, args, opts));
    await activateWithSidebar(state);
    const name = (n) => `8a8a8a8a-1111-4222-8333-${String(n).padStart(12, '0')}`;
    if (process.env.SESSIONSAI_MODE_STEPS) {
      const { wrong, done } = await run(world, name(0), JSON.parse(process.env.SESSIONSAI_MODE_STEPS));
      return assert.fail(`${wrong}\n${shown(done)}`);
    }
    let extra = 0;
    let failed = 0;
    for (let seed = SEED; seed < SEED + ORDERS; seed++) {
      let { wrong, done } = await run(world, name(seed), [], random(seed));
      if (!wrong) continue;
      // The shortest order that is still wrong: one step after the other is left out, for as long as that helps.
      const steps = (list) => list.filter(Array.isArray);
      for (let i = steps(done).length - 1; i > 0; i--) {
        const less = await run(world, name(9e9 + extra++), steps(done).filter((_, n) => n !== i));
        if (less.wrong) {
          ({ wrong, done } = less);
          i = Math.min(i, steps(done).length);
        }
      }
      failed++;
      t.diagnostic(`seed ${seed}: ${wrong}\n${shown(done)}`);
      if (failed >= (Number(process.env.SESSIONSAI_MODE_FAILURES) || 1)) break;
    }
    t.diagnostic(`${world.starts} starts checked`);
    assert.equal(failed, 0, 'orders whose next start is wrong, listed below');
    assert.deepEqual(state.errors, []);
  } finally {
    Object.assign(globalThis, realTimers);
    await deactivateBundle();
    cp.spawn = realSpawn;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
