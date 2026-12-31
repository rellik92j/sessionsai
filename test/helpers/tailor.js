// The Tailor Agents with Claude… command (out/vaultTailorCommand.js) with a fake vscode module, for vaultTailor.test.js and
// vaultChangeover.test.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('module');

const EXT = path.join(__dirname, '..', '..');

/**
 * `ui.picks` answers the pickers in turn, each a row's `value` or `label` or a function on the rows; `ui.inputs` the boxes to
 * type in, where a function gets the box; `ui.answers` the messages with buttons, where a function may do something first.
 * `ui.asked` is every step in order. `ui.starts` has each session started, and `ui.start` is what the start gives.
 */
function tailor(ui, { settings = {}, workspace = [], gh = async () => 'gh version', refusal = () => undefined, userAgents = path.join(__dirname, 'no-user', '.claude', 'agents') } = {}) {
  Object.assign(ui, { asked: [], starts: [], ran: [], logs: [], ...ui });
  const next = (list, ...args) => {
    const v = list?.shift();
    return typeof v === 'function' ? v(...args) : v;
  };
  const say = (kind) => async (text, options, ...buttons) => {
    ui.asked.push({ kind, text, detail: options?.detail, buttons });
    if (!buttons.length) return undefined;
    const answer = next(ui.answers);
    assert.ok(answer === undefined || buttons.includes(answer), `"${text}" has no ${answer}: ${buttons}`);
    return answer;
  };
  const vscode = {
    commands: { executeCommand: async (...args) => void ui.ran.push(args) },
    workspace: { getConfiguration: () => ({ get: (k, d) => settings[k] ?? d }) },
    window: {
      showQuickPick: async (rows, o) => {
        ui.asked.push({ pick: o.title, placeHolder: o.placeHolder, rows });
        const pick = ui.picks?.shift();
        return typeof pick === 'function' ? pick(rows) : rows.find((r) => pick !== undefined && (r.value === pick || r.label === pick));
      },
      showInputBox: async (o) => {
        ui.asked.push({ input: o.title, value: o.value, validate: o.validateInput });
        return next(ui.inputs, o);
      },
      showOpenDialog: async () => undefined,
      showInformationMessage: say('info'),
      showWarningMessage: say('warning'),
      showErrorMessage: say('error'),
    },
  };
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    for (const name of ['vaultAgentsCommand', 'vaultTailorCommand']) delete require.cache[require.resolve(`../../out/${name}`)];
    const { AgentTailor } = require('../../out/vaultTailorCommand');
    const probe = { isDirectory: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory(), isFile: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isFile() };
    return new AgentTailor({
      extensionRoot: EXT,
      probe,
      userAgents: () => userAgents,
      workspaceFolders: () => workspace,
      gh,
      refusal,
      start: async (s) => (ui.starts.push(s), typeof ui.start === 'function' ? ui.start() : (ui.start ?? true)),
      log: (l) => void ui.logs.push(l),
    });
  } finally {
    Module._load = originalLoad;
  }
}

module.exports = { tailor };
