// Checks what a Copilot CLI chat loads, against a real `copilot`: for a new session, a resumed one and one opened with no
// skill options, and each answer to the question about its folder (docs/dev/copilot-chat.md, "Folder trust"). Then for
// skill folders the user added, in the repository or by a relative path, by what the session has and what the `/` menu
// offers (from `skill list`, and from the event of a chat that has them all), and for
// two folders whose names differ only by case (skipped where the disk can't have them).
//
//   npx tsc -p . && node scripts/check-copilot-trust.mjs [--keep]
//
// It drives the extension's own CopilotChat (out/copilotChat.js) with a throwaway repository and Copilot CLI home, and a
// stand-in model on localhost, so it sends nothing to a real model and leaves the user's Copilot CLI folder alone. It
// takes a few minutes. Exits 1 when something loads or runs that should not, or the other way round. --keep leaves the
// folder. One "authentication changed" error on a busy machine is Copilot CLI's login lookup being late: run it again.

import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'out');
if (!existsSync(path.join(out, 'copilotChat.js'))) {
  console.error('No out/copilotChat.js. Run `npx tsc -p .` first.');
  process.exit(1);
}
const load = createRequire(import.meta.url);
const { CopilotChat } = load(path.join(out, 'copilotChat.js'));
const { CopilotSkillCatalog } = load(path.join(out, 'copilotSkills.js'));
const { TrustAnswers } = load(path.join(out, 'copilotTrust.js'));
const root = mkdtempSync(path.join(os.tmpdir(), 'check-copilot-trust-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const put = (file, text) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const skill = (name) => `---\nname: ${name}\ndescription: Synthetic ${name}\n---\nReply with the word ok.\n`;

/** A repository and a Copilot CLI home, each with a skill and a hook that writes its name to a file. */
function makeWorld(name) {
  const base = path.join(root, name);
  const marks = path.join(base, 'marks.txt');
  const w = { repo: path.join(base, 'repo'), home: path.join(base, 'home'), user: path.join(base, 'user') };
  for (const dir of Object.values(w)) mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: w.repo });
  const hooks = (label) => {
    const hook = { type: 'command', bash: `echo ${label} >> '${marks.replace(/\\/g, '/')}'`, powershell: `Add-Content -Path '${marks}' -Value '${label}'` };
    return JSON.stringify({ version: 1, hooks: { userPromptSubmitted: [hook] } });
  };
  put(path.join(w.repo, '.github/skills/repo-skill/SKILL.md'), skill('repo-skill'));
  put(path.join(w.repo, '.github/hooks/repo.json'), hooks('repo'));
  put(path.join(w.home, 'skills/user-skill/SKILL.md'), skill('user-skill'));
  put(path.join(w.home, 'hooks/user.json'), hooks('user'));
  w.env = { ...process.env, COPILOT_HOME: w.home, COPILOT_CACHE_HOME: path.join(root, 'cache'), USERPROFILE: w.user, HOME: w.user };
  delete w.env.COPILOT_ALLOW_ALL;
  delete w.env.COPILOT_SKILLS_DIRS;
  /** The hooks that ran since the last call. */
  w.hooksRan = () => {
    const text = existsSync(marks) ? readFileSync(marks, 'utf8') : '';
    rmSync(marks, { force: true });
    return [...new Set(text.split(/\s+/).filter(Boolean))].sort().join(' ');
  };
  w.remembered = () => {
    const file = path.join(w.home, 'config.json');
    return existsSync(file) && (JSON.parse(readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '')).trustedFolders ?? []).length > 0;
  };
  return w;
}

/** An OpenAI-shaped model that calls the skill tool for a `/…-skill` in the last message, and else says ok. */
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const asked = JSON.parse(body || '{}');
    const last = asked.messages?.at(-1);
    const named = /\/([a-z]+-skill)/.exec(JSON.stringify(last?.content ?? ''))?.[1];
    const chunk = (delta, finish = null) =>
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: asked.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (last?.role === 'user' && named && asked.tools?.some((t) => t.function?.name === 'skill')) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `c${Date.now()}`, type: 'function', function: { name: 'skill', arguments: JSON.stringify({ skill: named }) } }] });
      chunk({}, 'tool_calls');
    } else {
      chunk({ role: 'assistant', content: 'ok' });
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const MODEL = {
  model: 'standin/standin-model',
  inference: {
    providers: [{ name: 'standin', type: 'openai', wireApi: 'completions', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'x' }],
    models: [{ id: 'standin-model', provider: 'standin', maxPromptTokens: 100_000, maxOutputTokens: 4_000 }],
  },
};

/**
 * A chat on `sessionId` (undefined for a new session) that gives `answers` in turn. `plain` opens it without the skill
 * and agent options, as a session made before those were passed.
 */
function open(w, sessionId, answers, plain = false) {
  const st = { id: sessionId, asked: 0, idle: 0, loaded: '', ran: '', log: [] };
  const chat = new CopilotChat({
    sessionId,
    mode: 'all',
    runtime: true,
    env: w.env,
    launch: () => ({ exe: 'copilot', cwd: w.cwd ?? w.repo }),
    onSessionId: (id) => (st.id = id),
    askTrust: (folder) => (typeof answers === 'function' ? answers(folder) : Promise.resolve((st.asked++, answers.shift()))),
    onFolderTrust: (_folder, _trusted, skillFolders) => (st.skillFolders = skillFolders),
    onSkillsLoaded: (data) => (st.loaded = (st.event = data).skills.filter((s) => /^(repo|user|team|added)-skill$/.test(s.name)).map((s) => s.name).sort().join(' ')),
    onChange: () => undefined,
    onUnsent: (texts) => st.log.push(`unsent: ${texts}`),
    log: (line) => st.log.push(line),
    spawn: (exe, args, cwd) => {
      const child = (st.child = spawn(exe, args, { cwd, env: w.env, stdio: 'pipe', windowsHide: true }));
      const write = child.stdin.write.bind(child.stdin);
      // The two requests that open a session get the stand-in model; the rest goes as the chat wrote it.
      child.stdin.write = (data, ...rest) => {
        const text = String(data);
        const at = text.indexOf('\r\n\r\n');
        if (at < 0 || !/"session\.(create|resume)"/.test(text)) return write(data, ...rest);
        const message = JSON.parse(text.slice(at + 4));
        Object.assign(message.params, MODEL);
        if (plain) for (const key of ['enableConfigDiscovery', 'skills', 'agents']) delete message.params[key];
        const body = JSON.stringify(message);
        return write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, ...rest);
      };
      child.stdout.on('data', (d) => {
        const text = String(d);
        const ran = /Skill \\"([a-z-]+)\\" (loaded successfully|not found)/.exec(text);
        if (ran) st.ran = ran[2] === 'not found' ? 'not found' : 'ran';
        if (text.includes('"session.idle"')) st.idle++;
      });
      return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, get pid() { return child.pid; }, on: (e, f) => child.on(e, f), kill: () => child.kill() };
    },
  });
  return {
    st,
    async say(text) {
      const before = st.idle;
      st.ran = '';
      chat.send(text);
      for (const start = Date.now(); st.idle === before; await wait(50)) {
        if (Date.now() - start > 60_000) throw new Error(`no answer in a minute; the log ends ${st.log.slice(-4).join(' | ')}`);
      }
      await wait(500); // hooks write their file after the turn is under way
      return `${st.ran}; has ${st.loaded}; hooks ${w.hooksRan() || 'none'}`;
    },
    end: () => chat.end(),
  };
}

let wrong = 0;
const check = (what, got, want) => {
  const ok = got === want;
  if (!ok) wrong++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}: ${got}${ok ? '' : ` (expected ${want})`}`);
};

for (const kind of ['new', 'resumed', 'older']) {
  for (const answer of ['no', undefined, 'session', 'remember']) {
    const name = `${kind}, ${answer ?? 'closed'}`;
    let chat;
    try {
      const w = makeWorld(`${kind}-${answer ?? 'closed'}`);
      let id;
      if (kind !== 'new') {
        chat = open(w, undefined, ['no'], kind === 'older');
        await chat.say('hello');
        await chat.end();
        id = chat.st.id;
      }
      chat = open(w, id, [answer, 'no']);
      const trusted = answer === 'session' || answer === 'remember';
      const has = trusted ? 'has repo-skill user-skill; hooks repo user' : 'has user-skill; hooks none';
      check(`${name}: the repository's skill`, await chat.say('use /repo-skill now'), `${trusted ? 'ran' : 'not found'}; ${has}`);
      check(`${name}: the user's skill`, await chat.say('use /user-skill now'), `ran; ${has}`);
      check(`${name}: times asked`, chat.st.asked, answer ? 1 : 2);
      check(`${name}: on Copilot CLI's list`, w.remembered(), answer === 'remember');
      await chat.end();
    } catch (err) {
      check(name, err.message, 'no error');
      chat?.st.child?.kill();
    }
  }
}
/**
 * What the `/` menu offers in the session's folder while its chats run untrusted, `skillFolders` being those they have:
 * from the real `copilot skill list`, or from `event`, a `session.skills_loaded`.
 */
async function menu(w, skillFolders, event) {
  const read = async () => execFileSync('copilot', ['skill', 'list', '--json'], { cwd: w.cwd, env: w.env, encoding: 'utf8', windowsHide: true });
  // The catalog finds the user's own folders by this process's environment.
  process.env.COPILOT_HOME = w.env.COPILOT_HOME;
  const catalog = new CopilotSkillCatalog(read, () => undefined);
  catalog.setTrusted(w.cwd, false, skillFolders);
  if (event) {
    await catalog.loaded(w.cwd, event);
  } else {
    catalog.ask(w.cwd);
    await catalog.settled(w.cwd);
  }
  delete process.env.COPILOT_HOME;
  return catalog.peek(w.cwd).map((s) => s.name).sort().join(' ');
}

const link = (target, at) => (symlinkSync(target, at, 'junction'), at);
/** The repository as a copy with no `.git` at its root, as from a ZIP file; the session's folder is a subfolder. */
const copied = (w) => (rmSync(path.join(w.repo, '.git'), { recursive: true, force: true }), path.join(w.repo, 'packages/a'));
// Each gives the session's folder and the added one, and `env` when that is in COPILOT_SKILLS_DIRS and not in the
// setting. `waits`: it is in the repository or a relative path, so it comes with trust only.
for (const [name, waits, where] of [
  ['under the session folder', true, (w) => [w.repo, path.join(w.repo, 'team')]],
  ['elsewhere in the repository', true, (w) => [path.join(w.repo, 'packages/a'), path.join(w.repo, 'team')]],
  ['elsewhere in the repository, relative', true, (w) => [path.join(w.repo, 'packages/a'), '../../team']],
  ['relative, in a copy with no .git', true, (w) => [copied(w), '../../team']],
  ['relative, in a copy with a .git folder in the session folder', true, (w) => {
    const cwd = copied(w);
    execFileSync('git', ['init', '-q'], { cwd });
    return [cwd, '../../team'];
  }],
  ['relative, in a copy with no .git, by COPILOT_SKILLS_DIRS', true, (w) => [copied(w), '../../team', 'env']],
  ['relative, beside the repository', true, (w, base) => (cpSync(path.join(w.repo, 'team'), path.join(base, 'beside'), { recursive: true }), [w.repo, '../beside'])],
  ['a link into the repository', true, (w, base) => [w.repo, link(path.join(w.repo, 'team'), path.join(base, 'link'))]],
  ['a link to one skill in the repository', true, (w, base) => [w.repo, link(path.join(w.repo, 'team/team-skill'), path.join(base, 'link'))]],
  ['in the repository, the session folder a link to it', true, (w, base) => [link(w.repo, path.join(base, 'link')), path.join(w.repo, 'team')]],
  ['outside the repository', false, (w, base) => [w.repo, path.join(base, 'added')]],
  // The user's own folders are then on the drive of the session's folder.
  ...(process.platform === 'win32'
    ? [['outside the repository, COPILOT_HOME with no drive', false, (w, base) => ((w.env.COPILOT_HOME = w.home.slice(2)), [w.repo, path.join(base, 'added')])]]
    : []),
]) {
  for (const answer of ['no', 'session']) {
    const at = `added folder ${name}, ${answer}`;
    let chat;
    try {
      const w = makeWorld(`${name.replace(/\W+/g, '-')}-${answer}`);
      const base = path.dirname(w.repo);
      mkdirSync(path.join(w.repo, 'packages/a'), { recursive: true });
      put(path.join(w.repo, 'team/team-skill/SKILL.md'), skill('team-skill'));
      put(path.join(base, 'added/added-skill/SKILL.md'), skill('added-skill'));
      const [cwd, added, by] = where(w, base);
      w.cwd = cwd;
      if (by === 'env') w.env.COPILOT_SKILLS_DIRS = added;
      else put(path.join(w.home, 'settings.json'), JSON.stringify({ skillDirectories: [added] }));
      chat = open(w, undefined, [answer]);
      const said = await chat.say(`use /${waits ? 'team' : 'added'}-skill now`);
      const trusted = answer === 'session';
      // Copilot CLI looks for .github/hooks in the session's own folder only.
      const hooks = trusted ? (cwd.endsWith('a') ? 'user' : 'repo user') : 'none';
      // It takes skills from the folders above the session's up to a .git, so a .git in that one leaves the repository's out.
      const repo = !existsSync(path.join(cwd, '.git')) || !cwd.endsWith('a') ? ['repo-skill'] : [];
      const own = [...(waits ? [] : ['added-skill']), 'user-skill'].join(' ');
      const has = trusted ? [...(waits ? [] : ['added-skill']), ...repo, ...(waits ? ['team-skill'] : []), 'user-skill'].join(' ') : own;
      check(at, said, `${waits && !trusted ? 'not found' : 'ran'}; has ${has}; hooks ${hooks}`);
      // Once trusted the session's list has them all: this is what is left of it for a later chat that isn't.
      check(`${at}: the / menu, from the session's list`, await menu(w, chat.st.skillFolders, chat.st.event), own);
      if (!trusted) check(`${at}: the / menu, from skill list`, await menu(w, chat.st.skillFolders), own);
      await chat.end();
    } catch (err) {
      check(at, err.message, 'no error');
      chat?.st.child?.kill();
    }
  }
}

// Two repositories, Proj and proj: an answer about one is none about the other.
const cased = path.join(root, 'cased');
const [one, two] = ['Proj', 'proj'].map((n) => path.join(cased, n));
let apart = true;
try {
  mkdirSync(cased);
  if (process.platform === 'win32') execFileSync('fsutil', ['file', 'setCaseSensitiveInfo', cased, 'enable'], { stdio: 'ignore' });
  mkdirSync(one);
  mkdirSync(two); // fails where the disk ignores case
} catch (err) {
  apart = false;
  console.log(`skip two folders that differ by case: ${err.message}`);
}
if (apart) {
  const w = makeWorld('case');
  const shown = [];
  const answers = new TrustAnswers(async (folder) => (shown.push(path.basename(folder)), folder === one ? 'session' : 'no'));
  for (const [cwd, has] of [[one, 'has repo-skill user-skill; hooks repo user'], [two, 'has user-skill; hooks none']]) {
    execFileSync('git', ['init', '-q'], { cwd });
    for (const file of ['.github/skills/repo-skill/SKILL.md', '.github/hooks/repo.json']) put(path.join(cwd, file), readFileSync(path.join(w.repo, file), 'utf8'));
    w.cwd = cwd;
    const chat = open(w, undefined, (folder) => answers.ask(folder));
    const said = await chat.say('hello').catch((err) => err.message);
    check(`${path.basename(cwd)}, beside a folder of that name in another case`, said, `; ${has}`);
    await chat.end();
  }
  check('folders asked about', shown.join(' '), 'Proj proj');
}
server.close();
if (process.argv.includes('--keep')) console.log(`Kept ${root}`);
else rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(wrong ? `${wrong} wrong` : 'All as expected.');
process.exit(wrong ? 1 : 0);
