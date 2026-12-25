const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { parseAgentFrontmatter, listAgents, userAgentsDir, claudeOverrideArgs, claudeNewSessionArgs, claudeResumeArgs, claudeStartArgs } = require('../out/agents');

const fixtures = path.join(__dirname, 'fixtures', 'claude-agents');

/** A project folder and a user agents folder in a temp dir. `.claude/` is gitignored, so the fixtures can't sit in one. */
function agentFolders() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-agents-'));
  const project = path.join(root, 'repo');
  const userAgents = path.join(root, 'config', 'agents');
  fs.cpSync(path.join(fixtures, 'project'), path.join(project, '.claude', 'agents'), { recursive: true });
  fs.cpSync(path.join(fixtures, 'user'), userAgents, { recursive: true });
  return { root, project, userAgents };
}

test('parseAgentFrontmatter: name and description from plain, quoted and folded values', () => {
  assert.deepEqual(parseAgentFrontmatter('---\nname: planner\ndescription: Plans work.\n---\nbody'), { name: 'planner', description: 'Plans work.' });
  // CRLF and a byte order mark, as Windows editors save them.
  assert.deepEqual(parseAgentFrontmatter('﻿---\r\nname: win\r\n---\r\n'), { name: 'win', description: undefined });
  assert.deepEqual(parseAgentFrontmatter('---\nname: "ship-it"\ndescription: "Line one.\\nLine two."\n---\n'), {
    name: 'ship-it',
    description: 'Line one. Line two.',
  });
  assert.deepEqual(parseAgentFrontmatter("---\nname: 'it''s'\n---\n"), { name: "it's", description: undefined });
  assert.equal(parseAgentFrontmatter('---\nname: x\ndescription: |\n  Keeps\n  lines\n---\n').description, 'Keeps lines');
  assert.equal(parseAgentFrontmatter('---\nname: x\ndescription: starts here\n  and carries on\n---\n').description, 'starts here and carries on');
  assert.equal(parseAgentFrontmatter('---\nname: x # a comment\n---\n').name, 'x');
  // Other keys, lists and comments are passed over.
  assert.deepEqual(parseAgentFrontmatter('---\n# comment\ntools:\n  - Read\n  - Grep\nname: y\n---\n'), { name: 'y', description: undefined });
});

test('parseAgentFrontmatter: malformed input gives no name, never a throw', () => {
  assert.equal(parseAgentFrontmatter(''), undefined);
  assert.equal(parseAgentFrontmatter('name: x\n'), undefined, 'no frontmatter block');
  assert.equal(parseAgentFrontmatter('---\nname: x\nno closing line'), undefined);
  assert.equal(parseAgentFrontmatter('---\n---\n').name, undefined);
  assert.equal(parseAgentFrontmatter('---\nname:\n---\n').name, undefined);
  assert.equal(parseAgentFrontmatter('---\nname: [a, b]\n---\n').name, undefined);
  assert.equal(parseAgentFrontmatter('---\nname: {a: 1}\n---\n').name, undefined);
  assert.equal(parseAgentFrontmatter('---\nname: "unterminated\n---\n').name, undefined);
  for (let i = 0; i < 200; i++) {
    const junk = Array.from({ length: 40 }, () => '-:"\'|>#\n \t[]{}ab'[Math.floor(Math.random() * 18)]).join('');
    parseAgentFrontmatter(`---\n${junk}\n---\n`);
    parseAgentFrontmatter(junk);
  }
});

test('listAgents: project agents first, then the user\'s; bad files skipped; a project agent hides a user one', async () => {
  const { root, project, userAgents } = agentFolders();
  try {
    const agents = await listAgents(project, userAgents);
    assert.deepEqual(
      agents.map((a) => [a.name, a.scope, path.basename(a.filePath)]),
      [
        ['planner', 'project', 'planner.md'],
        ['ship-it', 'project', 'release-checker.md'],
        ['reviewer', 'user', 'reviewer.md'],
      ],
    );
    assert.equal(agents[0].description, 'Breaks a goal into steps before any code is written. Use when a request spans several files.');
    assert.equal(agents[1].description, 'Checks a branch is ready to ship. Runs the tests, then reads the diff.');
    assert.equal(agents[2].description, 'Reviews a diff for correctness bugs. Use after a change is finished.');

    // Without a project folder, or with one that has no agents folder, only the user's.
    assert.deepEqual((await listAgents(undefined, userAgents)).map((a) => a.name), ['planner', 'reviewer']);
    assert.deepEqual((await listAgents(path.join(root, 'elsewhere'), userAgents)).map((a) => [a.name, a.scope]), [
      ['planner', 'user'],
      ['reviewer', 'user'],
    ]);
    // Neither folder exists: none, so the picker has no agent step.
    assert.deepEqual(await listAgents(path.join(root, 'nope'), path.join(root, 'none')), []);
    // A session in the folder that holds the user agents counts them once, as the user's.
    const config = path.dirname(userAgents);
    fs.mkdirSync(path.join(config, '.claude'));
    fs.cpSync(userAgents, path.join(config, '.claude', 'agents'), { recursive: true });
    const home = await listAgents(config, path.join(config, '.claude', 'agents'));
    assert.deepEqual(home.map((a) => [a.name, a.scope]), [
      ['planner', 'user'],
      ['reviewer', 'user'],
    ]);
    // A folder named like an agent file is skipped.
    fs.mkdirSync(path.join(userAgents, 'folder.md'));
    assert.deepEqual((await listAgents(undefined, userAgents)).map((a) => a.name), ['planner', 'reviewer']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('userAgentsDir: agents under CLAUDE_CONFIG_DIR, else ~/.claude/agents', () => {
  const home = path.join('C:', 'Users', 'me');
  assert.equal(userAgentsDir({}, home), path.join(home, '.claude', 'agents'));
  assert.equal(userAgentsDir({ CLAUDE_CONFIG_DIR: '' }, home), path.join(home, '.claude', 'agents'));
  assert.equal(userAgentsDir({ CLAUDE_CONFIG_DIR: path.join('D:', 'claude') }, home), path.join('D:', 'claude', 'agents'));
});

test('Claude Code arguments with and without an agent', () => {
  assert.deepEqual(claudeOverrideArgs({}), []);
  assert.deepEqual(claudeOverrideArgs({ model: 'opus', effort: 'high', agent: 'planner' }), ['--model', 'opus', '--effort', 'high', '--agent', 'planner']);
  assert.deepEqual(claudeNewSessionArgs({}, 'Continued: X', 'the handoff'), ['--name', 'Continued: X', 'the handoff']);
  assert.deepEqual(claudeNewSessionArgs({ agent: 'ship-it' }, 'Continued: X', 'the handoff'), ['--agent', 'ship-it', '--name', 'Continued: X', 'the handoff']);
  assert.deepEqual(claudeNewSessionArgs({ model: 'sonnet', agent: 'a b' }, 'N', 'a p'), ['--model', 'sonnet', '--agent', 'a b', '--name', 'N', 'a p']);
  // Resuming drops the agent: Claude Code ignores --agent with --resume.
  assert.deepEqual(claudeResumeArgs('id-1', {}, 'go on'), ['--resume', 'id-1', 'go on']);
  assert.deepEqual(claudeResumeArgs('id-1', { model: 'haiku', effort: 'low', agent: 'planner' }, 'go on'), ['--resume', 'id-1', '--model', 'haiku', '--effort', 'low', 'go on']);
  // No message (Continue in terminal, SA-218): the CLI opens at its prompt. An empty message is still one.
  assert.deepEqual(claudeResumeArgs('id-1', { model: 'haiku' }), ['--resume', 'id-1', '--model', 'haiku']);
  assert.deepEqual(claudeResumeArgs('id-1', {}, ''), ['--resume', 'id-1', '']);
});

test('a message that starts with a dash goes after "--", so Claude Code does not read it as an option (SA-553)', () => {
  const lead = ['--mcp-config', 'mcp.json', '--settings', 'set.json', '--add-dir', 'a dir'];
  const all = { model: 'opus', effort: 'high' };
  for (const text of ['- fix this', '- one\n- two', '--dangerously-skip-permissions', '--version', '-p', '-', '--']) {
    assert.deepEqual(claudeResumeArgs('id-1', {}, text), ['--resume', 'id-1', '--', text]);
    // Every option comes before it: Claude Code ignores one that comes after.
    assert.deepEqual(claudeResumeArgs('id-1', all, text, lead), [...lead, '--resume', 'id-1', '--model', 'opus', '--effort', 'high', '--', text]);
    assert.deepEqual(claudeNewSessionArgs({ ...all, agent: 'a' }, 'N', text, lead, 'id-2'), [...lead, '--session-id', 'id-2', '--model', 'opus', '--effort', 'high', '--agent', 'a', '--name', 'N', '--', text]);
  }
  // Any other message has none: a wrapper that adds options after ours keeps them.
  for (const text of ['fix this', 'fix - this', 'a\n- b', ' - fix this', '\n--version', '\u2013 fix this', '']) {
    assert.deepEqual(claudeResumeArgs('id-1', all, text, lead), [...lead, '--resume', 'id-1', '--model', 'opus', '--effort', 'high', text]);
    assert.deepEqual(claudeNewSessionArgs({}, 'N', text), ['--name', 'N', text]);
  }
  assert.ok(!claudeResumeArgs('id-1', all, undefined, lead).includes('--'), 'nor does a start with no message');
});

test("a message that could be a command's name gets a space after it, so Claude Code does not run that command (SA-586)", () => {
  const lead = ['--mcp-config', 'mcp.json'];
  const all = { model: 'opus', effort: 'high' };
  for (const word of ['update', 'stop', 'mcp', 'setup-token', 'Stop', 'continue', 'a_later-name2']) {
    assert.deepEqual(claudeResumeArgs('id-1', {}, word), ['--resume', 'id-1', `${word} `]);
    assert.deepEqual(claudeResumeArgs('id-1', all, word, lead), [...lead, '--resume', 'id-1', '--model', 'opus', '--effort', 'high', `${word} `]);
    assert.deepEqual(claudeNewSessionArgs({ ...all, agent: 'a' }, 'N', word, lead, 'id-2'), [...lead, '--session-id', 'id-2', '--model', 'opus', '--effort', 'high', '--agent', 'a', '--name', 'N', `${word} `]);
  }
  // Nothing else could be one, so it stays as it was typed.
  for (const text of ['/compact', '2', 'ok.', 'why?', 'caf\u00e9', '\u7d9a\u3051\u3066', 'go on', 'stop now', 'stop ', ' stop', 'update\n', '']) {
    assert.equal(claudeResumeArgs('id-1', {}, text).at(-1), text);
    assert.equal(claudeNewSessionArgs({}, 'N', text).at(-1), text);
  }
  // Only the message, not what comes before it.
  assert.deepEqual(claudeNewSessionArgs({ agent: 'stop' }, 'update', 'go on'), ['--agent', 'stop', '--name', 'update', 'go on']);
  assert.deepEqual(claudeResumeArgs('stop', { model: 'update' }), ['--resume', 'stop', '--model', 'update']);
  // One that starts with a dash has only the "--" (SA-553).
  assert.deepEqual(claudeResumeArgs('id-1', {}, '--update'), ['--resume', 'id-1', '--', '--update']);
});

test('a blank Claude Code session: only the chosen overrides, in model, effort, agent order, no name or prompt', () => {
  const cases = [
    [{}, []],
    [{ model: 'opus' }, ['--model', 'opus']],
    [{ effort: 'max' }, ['--effort', 'max']],
    [{ agent: 'planner' }, ['--agent', 'planner']],
    [{ model: 'sonnet', effort: 'low' }, ['--model', 'sonnet', '--effort', 'low']],
    [{ model: 'haiku', agent: 'plugin:helper' }, ['--model', 'haiku', '--agent', 'plugin:helper']],
    [{ effort: 'high', agent: 'a b' }, ['--effort', 'high', '--agent', 'a b']],
    [{ agent: 'x', effort: 'xhigh', model: 'claude-opus-5-5' }, ['--model', 'claude-opus-5-5', '--effort', 'xhigh', '--agent', 'x']],
    // Empty strings are "not chosen", like undefined.
    [{ model: '', effort: '', agent: '' }, []],
  ];
  for (const [overrides, expected] of cases) {
    assert.deepEqual(claudeStartArgs(overrides), expected, JSON.stringify(overrides));
  }
});
