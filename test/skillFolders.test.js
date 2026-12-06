// The skills the `/` menu's probe finds by their folders (SA-191; docs/dev/claude-stream-json.md section 18): a
// folder's and the user's own, and the user's plugins', which Claude Code names `<plugin>:<skill>`.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pluginFolders, pluginSkills, skillFolders } = require('../out/skillFolders');
const { commandsFromInitialize, slashMenu } = require('../out/slashCommands');

const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const manifest = (name) => JSON.stringify({ name, description: 'A synthetic plugin.', version: '1.0.0', author: { name: 'Synthetic' } }, null, 2);
const skill = (dir, name) => write(path.join(dir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: A synthetic skill.\n---\nSay hello.\n`);

/**
 * A config folder laid out as Claude Code keeps plugins (checked against 2.1.337): `plugins/installed_plugins.json`
 * (version 2, each `<plugin>@<marketplace>` with its installs) pointing into `plugins/cache/<marketplace>/<plugin>/<version>`,
 * and claude.ai's synced plugins under `plugins/synced/<account>/<folder>`. Each plugin folder has its manifest in
 * `.claude-plugin/plugin.json`, its skills in `skills/<name>/SKILL.md` and its commands in `commands/<name>.md`.
 */
function layout() {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-plugins-'));
  const cache = (plugin, version) => path.join(config, 'plugins', 'cache', 'demo-market', plugin, version);
  const demo = cache('demo-plugin', '1.0.0');
  write(path.join(demo, '.claude-plugin', 'plugin.json'), manifest('demo-plugin'));
  skill(demo, 'lint');
  skill(demo, 'format');
  write(path.join(demo, 'commands', 'fix-all.md'), '---\ndescription: A synthetic plugin command.\n---\nFix it.\n');
  // A plugin with commands and no skills, and one with no manifest, named by its key.
  const cmdOnly = cache('cmd-only', '0.1.0');
  write(path.join(cmdOnly, '.claude-plugin', 'plugin.json'), manifest('cmd-only'));
  write(path.join(cmdOnly, 'commands', 'go.md'), 'Go.\n');
  const bare = cache('bare-plugin', 'abc123def456');
  skill(bare, 'tidy');
  // A project-scoped install of a plugin whose folder is gone.
  const gone = cache('gone-plugin', '2.0.0');
  write(
    path.join(config, 'plugins', 'installed_plugins.json'),
    JSON.stringify(
      {
        version: 2,
        plugins: {
          'demo-plugin@demo-market': [{ scope: 'user', installPath: demo, version: '1.0.0', installedAt: '2026-01-01T00:00:00.000Z', lastUpdated: '2026-01-02T00:00:00.000Z', gitCommitSha: '0'.repeat(40) }],
          'cmd-only@demo-market': [{ scope: 'user', installPath: cmdOnly, version: '0.1.0', installedAt: '2026-01-01T00:00:00.000Z', lastUpdated: '2026-01-01T00:00:00.000Z' }],
          'bare-plugin@demo-market': { scope: 'user', installPath: bare, version: 'abc123def456' },
          'gone-plugin@demo-market': [{ scope: 'project', projectPath: path.join(config, 'some-project'), installPath: gone, version: '2.0.0' }],
          'odd@demo-market': [{ scope: 'user', installPath: 42 }, null, 'text'],
        },
      },
      null,
      2,
    ),
  );
  // A synced plugin, in a folder named by an id: its manifest names it. A folder without one is skipped.
  const account = path.join(config, 'plugins', 'synced', '00000000-0000-4000-8000-000000000000_11111111-1111-4111-8111-111111111111');
  const synced = path.join(account, '22222222-2222-4222-8222-222222222222');
  write(path.join(synced, '.claude-plugin', 'plugin.json'), manifest('synced-design'));
  skill(synced, 'palette');
  write(path.join(account, 'manifest.json'), JSON.stringify({ lastUpdated: 1, plugins: [] }));
  skill(path.join(account, 'no-manifest'), 'hidden');
  return config;
}

test("the user's plugins' skills, as Claude Code names them; their commands are not skills", () => {
  const config = layout();
  try {
    assert.deepEqual(
      pluginFolders(config).map((p) => p.name),
      ['demo-plugin', 'cmd-only', 'bare-plugin', 'gone-plugin', 'synced-design'],
    );
    assert.deepEqual(pluginSkills(config).sort(), ['bare-plugin:tidy', 'demo-plugin:format', 'demo-plugin:lint', 'synced-design:palette']);
  } finally {
    fs.rmSync(config, { recursive: true, force: true });
  }
});

test('no plugins folder, or a plugins file that is not JSON, gives no plugin skills', () => {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-plugins-'));
  try {
    assert.deepEqual(pluginSkills(config), []);
    write(path.join(config, 'plugins', 'installed_plugins.json'), '{ not json');
    assert.deepEqual(pluginSkills(config), []);
    write(path.join(config, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: [] }));
    assert.deepEqual(pluginSkills(config), []);
  } finally {
    fs.rmSync(config, { recursive: true, force: true });
  }
});

test("a probe's list marks a plugin's skill as a skill before the first message, and its command as a command", () => {
  const config = layout();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-folder-'));
  try {
    fs.mkdirSync(path.join(cwd, '.claude', 'skills', 'probe-skill'), { recursive: true });
    fs.mkdirSync(path.join(config, 'skills', 'user-skill'), { recursive: true });
    const found = skillFolders(cwd, config);
    assert.deepEqual(found.slice(0, 2), ['probe-skill', 'user-skill']);
    assert.ok(found.includes('demo-plugin:lint'));
    // The `initialize` reply in Claude Code's shape: a plugin's skill and command both start their description with the
    // plugin's name, and only the folders tell them apart.
    const reply = {
      commands: [
        { name: 'probe-skill', description: 'A synthetic skill. (project)', argumentHint: '' },
        { name: 'demo-plugin:fix-all', description: '(demo-plugin) A synthetic plugin command.', argumentHint: '' },
        { name: 'demo-plugin:lint', description: '(demo-plugin) A synthetic skill.', argumentHint: '', aliases: ['lint'] },
        { name: 'compact', description: 'Free up context by summarizing the conversation so far', argumentHint: '', builtin: true },
      ],
    };
    const menu = slashMenu('claude', commandsFromInitialize(reply, found));
    const kind = (name) => menu.find((c) => c.name === name)?.kind;
    assert.equal(kind('demo-plugin:lint'), 'skill');
    assert.equal(kind('demo-plugin:fix-all'), 'command');
    assert.equal(kind('probe-skill'), 'skill');
    assert.equal(kind('compact'), 'command');
    // A plugin skill not in the reply (a disabled plugin) adds no row.
    assert.equal(kind('demo-plugin:format'), undefined);
  } finally {
    fs.rmSync(config, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
