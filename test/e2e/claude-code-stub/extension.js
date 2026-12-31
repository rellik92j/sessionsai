// Stands in for the Claude Code extension (anthropic.claude-code) in the end-to-end harness, so SessionsAI offers
// "Open in Claude Code Chat" there. Its one command, which SessionsAI runs to open a session in the Claude Code chat,
// only appends a `claude-code-open` line to the events file (SESSIONSAI_E2E_EVENTS). It opens nothing.
//
// It also reports the `claudeSessions.*` user settings as VS Code sees them: a `settings` line when it starts and
// another each time they change, with each setting's user (global) value. A scenario that edits settings.json waits
// for that line rather than for a fixed time, since the extensions read the same configuration. A change to
// `workbench.editorAssociations` is reported the same way, as an `editor-associations` line, and the terminal's
// environment setting (`terminal.integrated.env.<os>`), at the start and on each change, as a `terminal-env` line.

const { appendFileSync } = require('node:fs');
const vscode = require('vscode');

function record(event) {
  const file = process.env.SESSIONSAI_E2E_EVENTS;
  if (file) {
    appendFileSync(file, JSON.stringify({ t: Date.now(), ...event }) + '\n');
  }
}

/** Every `claudeSessions.*` setting's value in the user settings, by its name under the section; unset ones are left out. */
function userSettings() {
  const config = vscode.workspace.getConfiguration('claudeSessions');
  const values = {};
  const tree = JSON.parse(JSON.stringify(config));
  for (const key of Object.keys(tree)) {
    // A setting under a sub-section (`agentVault.folder`, `keepWarm.spendCapUsd`) comes as an object here: its
    // settings are reported by their dotted names, as a scenario names them.
    const names =
      tree[key] && typeof tree[key] === 'object' && !Array.isArray(tree[key]) ? [key, ...Object.keys(tree[key]).map((k) => `${key}.${k}`)] : [key];
    for (const name of names) {
      const value = config.inspect(name)?.globalValue;
      if (value !== undefined) {
        values[name] = value;
      }
    }
  }
  return values;
}

/** Each `terminal.integrated.env.<os>` the user settings set, by its whole name. */
function terminalEnv() {
  const values = {};
  for (const name of ['windows', 'osx', 'linux'].map((os) => `terminal.integrated.env.${os}`)) {
    const value = vscode.workspace.getConfiguration().inspect(name)?.globalValue;
    if (value !== undefined) {
      values[name] = value;
    }
  }
  return values;
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand('claude-vscode.editor.open', (sessionId, prompt) => {
      record({ event: 'claude-code-open', session: sessionId ?? null, prompt: prompt ?? null });
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeSessions')) {
        record({ event: 'settings', values: userSettings() });
      }
      // `withEditorAssociations` in harness.mjs waits for this, the same way, after it writes settings.json.
      if (e.affectsConfiguration('workbench.editorAssociations')) {
        record({ event: 'editor-associations', values: vscode.workspace.getConfiguration('workbench').inspect('editorAssociations')?.globalValue ?? {} });
      }
      if (e.affectsConfiguration('terminal.integrated.env')) {
        record({ event: 'terminal-env', values: terminalEnv() });
      }
    }),
  );
  record({ event: 'settings', values: userSettings() });
  record({ event: 'terminal-env', values: terminalEnv() });
}

module.exports = { activate };
