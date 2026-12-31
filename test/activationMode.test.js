// The permission mode a chat starts in (SA-829), in the bundled extension against a fake VS Code API
// (test/helpers/activation.js): the newest one of its session, whatever changed it, and always the one the mode button
// shows. Each case is one way the mode changes, in one state of the chat.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const cp = require('child_process');
const { stopStandInsAndRemove, waitFor, deactivateBundle, activateWithSidebar, defaultsProbe } = require('./helpers/activation');
const { ID, CLAUDE, asked, answered } = require('./helpers/modeClaude');

/** Runs `body(kit)` with one session last in `mode` (undefined: its log names none), and `claude` as CLAUDE. */
async function withSession(mode, body, config = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-mode-'));
  const repo = path.join(root, 'repo');
  const file = path.join(root, 'projects', 'C--repo', `${ID}.jsonl`);
  const script = path.join(root, 'claude.cjs');
  const realSpawn = cp.spawn;
  const starts = [];
  let shownAtStart;
  const children = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    shownAtStart = state.panels.at(-1)?.bar?.mode;
    starts.push(args.includes('--permission-mode') ? args[args.indexOf('--permission-mode') + 1] : 'no flag');
    const child = realSpawn(process.execPath, [script, ...args], { ...opts, env: { ...(opts.env ?? process.env), CLAUDE_CONFIG_DIR: root } });
    children.push(child);
    return child;
  };
  const none = path.join(root, 'none');
  const state = { projectsDir: path.join(root, 'projects'), config: { copilotDir: none, vscodeUserDir: none, claudeCommand: process.execPath, ...config }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], warnings: [], terminals: [], infos: [] };
  try {
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(script, CLAUDE);
    const write = (...records) => {
      fs.appendFileSync(file, records.map((r) => `${JSON.stringify({ cwd: repo, sessionId: ID, ...r })}\n`).join(''));
      // Not written just now, or Chat here asks whether the session is open elsewhere.
      fs.utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    };
    write(asked(mode), answered());
    const { vscode } = await activateWithSidebar(state);
    vscode.workspace.workspaceFolders = [{ name: 'repo', uri: { ...vscode.Uri.file(repo), scheme: 'file' } }];
    state.pick = (items) => items[0];
    const reload = () => state.commands['claudeSessions.refresh']();
    const opened = async (command) => {
      const count = state.panels.length;
      await state.commands[`claudeSessions.${command}`]({ sessionKey: `claude:${ID}` });
      const panel = state.panels.at(-1);
      if (state.panels.length > count) {
        const post = panel.webview.postMessage;
        panel.webview.postMessage = (m) => {
          if (m.type === 'chatState') panel.bar = m;
          return post(m);
        };
      }
      return panel;
    };
    const kit = {
      state,
      starts,
      write,
      reload,
      open: () => opened('openTranscript'),
      fork: () => opened('forkSession'),
      newSession: () => opened('newChatSession'),
      put: (name) => fs.writeFileSync(path.join(root, name), ''),
      close: async (panel) => {
        panel.dispose();
        await new Promise((r) => setTimeout(r, 250));
      },
      settings: (defaultMode) => fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode } })),
      /** The mode the newest tab's button showed as Claude Code was last started. */
      atStart: () => shownAtStart,
      /** The mode the tab's button shows. */
      button: (panel) => panel.bar?.mode ?? /"state":\{[^{}]*"mode":"(\w+)"/.exec(panel.webview.html.replace(/&quot;/g, '"'))?.[1],
      pick: (panel, mode) => panel.onMessage({ command: 'chatMode', mode, seq: (panel.seq = (panel.seq ?? 0) + 1) }),
      send: (panel, text) => panel.onMessage({ command: 'chatSend', text }),
      end: (panel) => panel.onMessage({ command: 'chatEnd' }),
      /** Sends `text`, and waits for its reply; with `die` in it, for the process to be gone too. */
      turn: async (panel, text) => {
        panel.bar = undefined;
        await kit.send(panel, text);
        await waitFor(() => panel.bar && !panel.bar.busy && /Last turn/.test(panel.bar.last) && (!/die/.test(text) || !panel.bar.running), `the reply to ${text}`);
      },
      /** The same for a message that asks: `answer` is what the user pressed. */
      card: async (panel, text, answer) => {
        await kit.send(panel, text);
        await waitFor(() => panel.bar?.awaiting, 'the card');
        await panel.onMessage({ command: 'chatPermission', requestId: 'card', allow: true, ...answer });
        await waitFor(() => !panel.bar.busy, 'the turn to end');
      },
      /** What a terminal leaves in the log: a turn in `mode`, or only a change to it. */
      terminal: (mode, turn) => {
        const timestamp = new Date(Date.now() + 1500).toISOString();
        write(...(turn ? [asked(mode, { uuid: 't1', timestamp }), answered({ uuid: 't2', timestamp, message: { ...answered().message, id: 'm-t2' } })] : [{ type: 'permission-mode', permissionMode: mode }]));
      },
      settle: async () => {
        await reload();
        await new Promise((r) => setTimeout(r, 250));
      },
      /** The button before the next message, and what that message starts Claude Code in. */
      next: async (panel) => {
        const count = starts.length;
        const button = kit.button(panel);
        await kit.send(panel, 'Next');
        await waitFor(() => starts.length > count, 'the next start');
        return { button, start: starts[count] };
      },
    };
    await body(kit);
    assert.deepEqual(state.errors, []);
  } finally {
    await deactivateBundle();
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, children);
  }
}

const PLAN = { button: 'plan', start: 'plan' };
const ASK = { button: 'ask', start: 'default' };
const EDITS = { button: 'acceptEdits', start: 'acceptEdits' };

// Claude Code's settings changed since the button last showed what they give: what it shows is what is passed.
for (const ran of [true, false]) {
  test(`the settings change to Accept edits ${ran ? 'after the chat ran and its process exited' : 'before the first chat'}: the next start is in the mode the button shows`, async () => {
    await withSession(undefined, async (k) => {
      const panel = await k.open();
      if (ran) {
        await k.turn(panel, 'die');
        assert.deepEqual(k.starts, ['no flag']);
      }
      k.settings('acceptEdits');
      assert.deepEqual(await k.next(panel), ASK);
    });
  });
}

test('the settings change in a new session before its first message: it starts in the mode the button shows', async () => {
  await withSession(undefined, async (k) => {
    const panel = await k.newSession();
    k.settings('acceptEdits');
    assert.deepEqual(await k.next(panel), ASK);
  });
});

test('the settings give a mode the button has no entry for, then Accept edits: the next start asks', async () => {
  await withSession(undefined, async (k) => {
    k.settings('dontAsk');
    const panel = await k.open();
    await k.turn(panel, 'die');
    assert.equal(k.button(panel), 'dontAsk');
    k.settings('acceptEdits');
    assert.equal((await k.next(panel)).start, 'default');
  });
});

test('managed settings that give Accept edits are reported after the chat ran in Ask me and its process exited: the next start asks', async () => {
  let report;
  Object.assign(defaultsProbe, { applied: { model: 'claude-sonnet-5', effort: 'medium' }, managed: { model: 'haiku', permissions: { defaultMode: 'acceptEdits' } }, hold: new Promise((resolve) => (report = resolve)) });
  try {
    await withSession('default', async (k) => {
      const panel = await k.open();
      await k.turn(panel, 'die');
      report();
      await waitFor(() => panel.bar.defaultModel === 'haiku', 'the managed settings');
      assert.deepEqual(await k.next(panel), ASK);
    });
  } finally {
    Object.assign(defaultsProbe, { applied: undefined, managed: undefined, hold: undefined });
  }
});

test('settings that stay as they are: no mode is passed, before and after the process exits', async () => {
  await withSession(undefined, async (k) => {
    k.settings('acceptEdits');
    const panel = await k.open();
    await k.turn(panel, 'die');
    assert.equal(panel.bar.modeDefault, true);
    assert.deepEqual(await k.next(panel), { button: 'acceptEdits', start: 'no flag' });
    assert.deepEqual(k.starts, ['no flag', 'no flag']);
  });
});

for (const picked of [false, true]) {
  const how = picked ? 'picked in the tab' : 'last used';
  /** A tab that will start in Accept edits. */
  const inEdits = async (k) => {
    const panel = await k.open();
    if (picked) {
      await k.pick(panel, 'acceptEdits');
    }
    return panel;
  };
  const from = picked ? 'default' : 'acceptEdits';

  test(`Accept edits ${how}, Claude enters Plan, and the process exits by itself: the next one plans`, async () => {
    await withSession(from, async (k) => {
      const panel = await inEdits(k);
      await k.turn(panel, 'to:plan die');
      // At once, and once the log is read.
      assert.equal(k.button(panel), 'plan');
      await k.settle();
      assert.deepEqual(await k.next(panel), PLAN);
    });
  });

  test(`Accept edits ${how}, Claude enters Plan, End chat: the next chat plans, before the log is read and after`, async () => {
    for (const read of [false, true]) {
      await withSession(from, async (k) => {
        const panel = await inEdits(k);
        await k.turn(panel, 'to:plan');
        await k.end(panel);
        if (read) {
          await k.settle();
        }
        assert.deepEqual(await k.next(panel), PLAN);
      });
    }
  });

  test(`Accept edits ${how}, Claude enters Plan, End chat, and a message before the process has exited: it plans`, async () => {
    await withSession(from, async (k) => {
      const panel = await inEdits(k);
      await k.turn(panel, 'to:plan');
      k.put('slow');
      const ended = k.end(panel);
      await waitFor(() => !panel.bar.running, 'the chat to end');
      const next = k.next(panel);
      k.put('go');
      await ended;
      assert.deepEqual(await next, PLAN);
    });
  });

  for (const turn of [true, false]) {
    test(`Accept edits ${how}, the process exits, and a terminal goes to Plan ${turn ? 'with a turn' : 'with no turn'}: the next start plans`, async () => {
      for (const end of [true, false]) {
        await withSession(from, async (k) => {
          const panel = await inEdits(k);
          // Was in Plan itself before, so only the order tells the terminal's change from its own.
          await k.turn(panel, `to:plan to:acceptEdits${end ? '' : ' die'}`);
          if (end) {
            await k.end(panel);
          }
          await k.settle();
          assert.equal(k.button(panel), 'acceptEdits');
          k.terminal('plan', turn);
          await k.settle();
          assert.deepEqual(await k.next(panel), PLAN, end ? 'after End chat' : 'after an exit');
        });
      }
    });
  }

  test(`Accept edits ${how}, and Claude enters Plan in the running chat: a fork of it starts in Plan`, async () => {
    await withSession(from, async (k) => {
      const panel = await inEdits(k);
      await k.turn(panel, 'to:plan');
      const fork = await k.fork();
      assert.deepEqual(await k.next(fork), PLAN);
    });
  });
}

test('a terminal goes to Plan while the process still runs, and the process then exits: which came last is not known, so the next start plans', async () => {
  await withSession('acceptEdits', async (k) => {
    const panel = await k.open();
    await k.turn(panel, 'Hello');
    k.terminal('plan', false);
    await k.end(panel);
    await k.settle();
    assert.deepEqual(await k.next(panel), PLAN);
  });
  // The other way round, the chat's own mode is the stricter one.
  await withSession('plan', async (k) => {
    const panel = await k.open();
    await k.turn(panel, 'Hello');
    k.terminal('acceptEdits', false);
    await k.end(panel);
    await k.settle();
    assert.deepEqual(await k.next(panel), PLAN);
  });
});

test('a plan approved into Accept edits: the next start is in it, after an exit and after End chat', async () => {
  for (const end of [false, true]) {
    await withSession('plan', async (k) => {
      const panel = await k.open();
      await k.card(panel, `plancard${end ? '' : ' die'}`, { planMode: 'acceptEdits' });
      if (end) {
        await k.end(panel);
      } else {
        await waitFor(() => !panel.bar.running, 'the exit');
      }
      await k.settle();
      assert.deepEqual(await k.next(panel), EDITS);
    });
  }
});

test('Allow for this session that switches to Accept edits ends with a process that exits by itself, and stays after End chat', async () => {
  await withSession('default', async (k) => {
    const panel = await k.open();
    await k.card(panel, 'grant', { session: true });
    assert.equal(k.button(panel), 'acceptEdits');
    await k.turn(panel, 'die');
    await k.settle();
    assert.deepEqual(await k.next(panel), { button: 'ask', start: 'no flag' });
  });
  await withSession('default', async (k) => {
    const panel = await k.open();
    await k.card(panel, 'grant', { session: true });
    await k.turn(panel, 'Again');
    await k.end(panel);
    await k.settle();
    assert.deepEqual(await k.next(panel), EDITS);
  });
});

test('a mode picked while the ended chat still exits shows at once, and is what the next chat starts in', async () => {
  await withSession('acceptEdits', async (k) => {
    const panel = await k.open();
    await k.turn(panel, 'Hello');
    k.put('slow');
    const ended = k.end(panel);
    await waitFor(() => !panel.bar.running, 'the chat to end');
    await k.pick(panel, 'plan');
    assert.equal(k.button(panel), 'plan');
    k.put('go');
    await ended;
    assert.deepEqual(await k.next(panel), PLAN);
  });
});

test('a mode picked after the process exited is kept until a start uses it, also when a terminal changes the mode', async () => {
  await withSession('acceptEdits', async (k) => {
    const panel = await k.open();
    await k.turn(panel, 'die');
    await k.settle();
    await k.pick(panel, 'plan');
    k.terminal('acceptEdits', true);
    await k.settle();
    assert.deepEqual(await k.next(panel), PLAN);
  });
});

test('Decline prompts stays after End chat, though the log calls it default', async () => {
  await withSession('acceptEdits', async (k) => {
    const panel = await k.open();
    await k.pick(panel, 'deny');
    await k.turn(panel, 'Hello');
    await k.end(panel);
    await k.settle();
    assert.deepEqual(await k.next(panel), { button: 'deny', start: 'default' });
  });
});

test('a new session that Claude took to Plan, ended before the tab has it: the next chat plans, not in the setting\'s mode', async () => {
  await withSession('default', async (k) => {
    k.put('latelog');
    const panel = await k.newSession();
    await k.turn(panel, 'to:plan');
    assert.ok(!panel.webview.html.includes('data-adopted-from'), 'the tab has no session yet');
    k.put('slow');
    const ended = k.end(panel);
    await waitFor(() => !panel.bar.running, 'the chat to end');
    const next = k.next(panel);
    k.put('go');
    await ended;
    assert.deepEqual(await next, PLAN);
  }, { chatPermissionMode: 'acceptEdits' });
});

test("a fork that ran in Plan goes on in it, not in the original's newer mode that Reload read as it started", async () => {
  await withSession('plan', async (k) => {
    const panel = await k.fork();
    k.put('held');
    k.put('latelog');
    await k.send(panel, 'In the fork');
    await waitFor(() => k.starts.length === 1, 'the fork to start');
    k.terminal('acceptEdits', true);
    await panel.onMessage({ command: 'refresh' });
    k.put('go');
    await waitFor(() => panel.bar && !panel.bar.busy && /Last turn/.test(panel.bar.last), 'the reply');
    await k.end(panel);
    assert.deepEqual(await k.next(panel), PLAN);
  });
});

// A mode picked in the tab and used once: passed from then on, also where the settings files give the same one.
for (const how of ['End chat', 'a fork', 'a terminal turn in Ask me after an exit', 'a terminal that leaves it in a mode the button lacks']) {
  test(`Ask me picked and used, then ${how}: it is passed, though the settings files give it too`, async () => {
    await withSession('acceptEdits', async (k) => {
      k.put('hidden');
      let panel = await k.open();
      await k.pick(panel, 'ask');
      await k.turn(panel, /terminal/.test(how) ? 'die' : 'Hello');
      if (how === 'End chat') {
        await k.end(panel);
      } else if (how === 'a fork') {
        panel = await k.fork();
      } else {
        await k.settle();
        k.terminal(/lacks/.test(how) ? 'dontAsk' : 'default', true);
      }
      await k.settle();
      assert.deepEqual(await k.next(panel), ASK);
    });
  });
}

test('Allow for this session that switches to Accept edits, after a used pick of Ask me: the pick stays, after End chat too', async () => {
  for (const exits of [false, true]) {
    await withSession('acceptEdits', async (k) => {
      const panel = await k.open();
      await k.pick(panel, 'ask');
      await k.turn(panel, 'Hello');
      // In the next chat of the tab as well.
      for (let chat = 1; chat <= 2; chat++) {
        await k.card(panel, 'grant', { session: true });
        assert.equal(k.button(panel), 'acceptEdits');
        if (exits) {
          await k.turn(panel, 'die');
        }
        await k.end(panel);
        await k.settle();
        assert.deepEqual(await k.next(panel), ASK, `chat ${chat}, ${exits ? 'after an exit' : 'at once'}`);
        await waitFor(() => panel.bar.running && !panel.bar.busy, 'the reply');
      }
    });
  }
});

for (const when of ['while the chat runs', 'after End chat, before the log is read']) {
  test(`a chat that was in Plan goes to Accept edits, and a terminal back to Plan ${when}: the next start plans`, async () => {
    await withSession('plan', async (k) => {
      const panel = await k.open();
      await k.turn(panel, 'to:acceptEdits');
      if (/while/.test(when)) {
        k.terminal('plan', false);
        await k.end(panel);
      } else {
        await k.end(panel);
        k.terminal('plan', false);
      }
      await k.settle();
      assert.deepEqual(await k.next(panel), PLAN);
    });
  });
}

for (const state of ['after the process exited', 'while it runs', 'during a turn']) {
  test(`Accept edits picked ${state} and the tab closed with no message: the session opens again in its own mode, Plan`, async () => {
    await withSession('plan', async (k) => {
      const panel = await k.open();
      await k.turn(panel, /exited/.test(state) ? 'die' : 'Hello');
      if (/turn/.test(state)) {
        await k.send(panel, 'plancard');
        await waitFor(() => panel.bar?.awaiting, 'the card');
      }
      await k.pick(panel, 'acceptEdits');
      assert.equal(k.button(panel), 'acceptEdits');
      await k.close(panel);
      assert.deepEqual(await k.next(await k.open()), PLAN);
      await k.settle();
    });
  });
}

// Settings made stricter since the button showed what they give: the stricter mode, on the button before the start.
for (const [to, want] of [['plan', PLAN], ['default', ASK], ['dontAsk', ASK]]) {
  for (const ran of [false, true]) {
    test(`the settings go from Accept edits to ${to} ${ran ? 'after the process exited' : 'before the first chat'}: the next start is in the stricter mode, and the button shows it first`, async () => {
      await withSession(undefined, async (k) => {
        k.settings('acceptEdits');
        const panel = await k.open();
        if (ran) {
          await k.turn(panel, 'die');
        }
        k.settings(to);
        const { start } = await k.next(panel);
        assert.equal(start, want.start);
        assert.equal(k.atStart(), want.button);
      });
    });
  }
}

for (const [from, terminal, want] of [['acceptEdits', 'plan', PLAN], ['auto', 'default', { button: 'ask', start: 'no flag' }]]) {
  test(`the chat's process still runs in ${from}, a terminal goes to ${terminal}, and the session is forked: the fork is in the stricter mode`, async () => {
    for (const turn of [true, false]) {
      for (const early of [true, false]) {
        await withSession(from, async (k) => {
          const panel = await k.open();
          await k.turn(panel, 'Hello');
          let fork = early && (await k.fork());
          k.terminal(terminal, turn);
          await k.settle();
          fork ||= await k.fork();
          assert.deepEqual(await k.next(fork), want, `the fork's tab opened ${early ? 'before' : 'after'} the terminal's ${turn ? 'turn' : 'change'}`);
        });
      }
    }
  });
}

test('a plan approved into Accept edits in the running chat, and the session forked before the log is read: the fork is in it too', async () => {
  await withSession('plan', async (k) => {
    const panel = await k.open();
    await k.card(panel, 'plancard', { planMode: 'acceptEdits' });
    assert.deepEqual(await k.next(await k.fork()), EDITS);
  });
});

test("a terminal goes to Auto between two of the chat's processes: a fork's tab goes back to the chat's mode with it", async () => {
  await withSession('default', async (k) => {
    const panel = await k.open();
    await k.turn(panel, 'die');
    const fork = await k.fork();
    await k.settle();
    k.put('held');
    await k.send(panel, 'Hello');
    await waitFor(() => k.starts.length === 2, 'the second process');
    k.terminal('auto', false);
    await k.settle();
    assert.equal(k.button(fork), 'auto');
    k.put('go');
    await waitFor(() => k.button(panel) === 'ask' && /Last turn/.test(panel.bar?.last) && !panel.bar.busy, 'the reply');
    assert.deepEqual(await k.next(fork), { button: 'ask', start: 'no flag' });
  });
});

for (const from of ['auto', 'acceptEdits']) {
  test(`a terminal goes to dontAsk with no turn while the chat runs in ${from}: the next start asks`, async () => {
    await withSession(from, async (k) => {
      const panel = await k.open();
      await k.turn(panel, 'Hello');
      k.terminal('dontAsk', false);
      await k.end(panel);
      await k.settle();
      assert.deepEqual(await k.next(panel), { button: 'ask', start: 'no flag' });
    });
  });
}

test('Accept edits picked and used, the process exits, and a terminal goes to dontAsk: the next start asks', async () => {
  await withSession('default', async (k) => {
    const panel = await k.open();
    await k.pick(panel, 'acceptEdits');
    await k.turn(panel, 'die');
    await k.settle();
    k.terminal('dontAsk', true);
    await k.settle();
    assert.deepEqual(await k.next(panel), ASK);
  });
});

/** Presses End chat, and stops where the process has yet to exit. The result ends that. */
const ending = async (k, panel) => {
  k.put('slow');
  const ended = k.end(panel);
  await waitFor(() => !panel.bar.running, 'the chat to end');
  return () => (k.put('go'), ended);
};

for (const from of ['default', 'plan']) {
  test(`Allow for this session that switches ${from} to Accept edits, End chat, and a message before the exit: the button shows Accept edits all along`, async () => {
    await withSession(from, async (k) => {
      const panel = await k.open();
      await k.card(panel, 'grant', { session: true });
      await k.settle();
      const exit = await ending(k, panel);
      const next = k.next(panel);
      await exit();
      assert.deepEqual(await next, EDITS);
    });
  });
}

test('Accept edits runs and is picked again, End chat, and a terminal goes to Plan: the next start plans', async () => {
  for (const turn of [true, false]) {
    await withSession('acceptEdits', async (k) => {
      const panel = await k.open();
      await k.turn(panel, 'Hello');
      await k.pick(panel, 'acceptEdits');
      await k.end(panel);
      await k.settle();
      k.terminal('plan', turn);
      await k.settle();
      assert.deepEqual(await k.next(panel), PLAN);
    });
  }
});

for (const again of [false, true]) {
  test(`Accept edits picked, End chat before the process has begun, and Claude enters Plan in that reply: ${again ? 'Accept edits picked again after End chat still counts' : 'the next start plans'}`, async () => {
    await withSession('default', async (k) => {
      const panel = await k.open();
      await k.pick(panel, 'acceptEdits');
      k.put('held');
      await k.send(panel, 'to:plan');
      await waitFor(() => k.starts.length === 1, 'the start');
      const ended = k.end(panel);
      if (again) {
        await k.pick(panel, 'acceptEdits');
      }
      k.put('go');
      await ended;
      assert.deepEqual(await k.next(panel), again ? EDITS : PLAN);
    });
  });
}

test('Accept edits picked during a turn, and a plan approved into it: the pick is used, so a later change to Plan in a terminal counts', async () => {
  await withSession('plan', async (k) => {
    const panel = await k.open();
    await k.send(panel, 'plancard');
    await waitFor(() => panel.bar?.awaiting, 'the card');
    await k.pick(panel, 'acceptEdits');
    await panel.onMessage({ command: 'chatPermission', requestId: 'card', allow: true, planMode: 'acceptEdits' });
    await waitFor(() => !panel.bar.busy, 'the turn to end');
    await k.end(panel);
    await k.settle();
    k.terminal('plan', false);
    await k.settle();
    assert.deepEqual(await k.next(panel), PLAN);
  });
});

test('Accept edits picked twice during a turn in Plan and the tab closed: no process ran in it, so the session opens again in Plan', async () => {
  await withSession('plan', async (k) => {
    const panel = await k.open();
    await k.send(panel, 'plancard');
    await waitFor(() => panel.bar?.awaiting, 'the card');
    await k.pick(panel, 'acceptEdits');
    await k.pick(panel, 'acceptEdits');
    await k.close(panel);
    assert.deepEqual(await k.next(await k.open()), PLAN);
    await k.settle();
  });
});

test('a terminal turn in Auto while the chat runs in Ask me, and then Decline prompts picked: the pick is newer, so it stays', async () => {
  await withSession('default', async (k) => {
    const panel = await k.open();
    await k.turn(panel, 'Hello');
    k.terminal('auto', true);
    await k.settle();
    // The terminal's turn is dated a moment ahead (terminal).
    await new Promise((r) => setTimeout(r, 1600));
    await k.pick(panel, 'deny');
    await k.end(panel);
    await k.settle();
    assert.deepEqual(await k.next(panel), { button: 'deny', start: 'default' });
  });
});

test('a terminal turn while the chat runs, then Allow for this session in the chat, and its process exits by itself: the grant ends with it', async () => {
  await withSession('default', async (k) => {
    const panel = await k.open();
    await k.turn(panel, 'Hello');
    k.terminal('default', true);
    await k.settle();
    await new Promise((r) => setTimeout(r, 1600));
    await k.card(panel, 'grant die', { session: true });
    await waitFor(() => !panel.bar.running, 'the exit');
    await k.settle();
    assert.deepEqual(await k.next(panel), { button: 'ask', start: 'no flag' });
  });
});

test('a terminal turn in Auto, read while the ended chat still exits: the button shows Auto before the next message', async () => {
  await withSession('default', async (k) => {
    const panel = await k.open();
    await k.turn(panel, 'Hello');
    const exit = await ending(k, panel);
    k.terminal('auto', true);
    await k.settle();
    const next = k.next(panel);
    await exit();
    assert.deepEqual(await next, { button: 'auto', start: 'auto' });
  });
});
