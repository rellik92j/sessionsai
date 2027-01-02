// The other-tools area: README's "GitHub Copilot CLI and VS Code Chat sessions too". A Copilot CLI session and a VS Code
// Chat session in the sidebar with their tool marked, read in the transcript view, found by search, and what Resume,
// Continue and Chat here offer for them (and do not); and a second Copilot CLI session whose log records its usage, for
// the estimated cost. The chat itself is the `chat` area's; here it is only checked to be offered. See docs/dev/e2e.md
// for how to add a scenario.
//
// The two sessions are synthetic, in the record shapes of test/fixtures/copilot-cli and test/fixtures/vscode-chat, and
// written by `seed` into the sandbox before VS Code starts. They show beside every other area's sessions, so the
// scenarios find theirs by id (and by the word "otools" in their titles) and ignore every other card. Each puts back
// what it changed (source chips, search box, tabs).

import { appendFileSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { assert, clickCardAction, copied, events, frameWith, isExtensionTrace, logPath, pickInMenu, selectText, waitFor, sidebar } from '../harness.mjs';
import { assertVaultEntry, assertVaultRules, CHAT_HERE_CONTINUE_TIP, setSetting, withAgentVault, withSetting } from './resume.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY = 24 * 3600 * 1000;

// ---------- the synthetic sessions ----------

const COPILOT = 'e2e0070a-0000-4000-8000-000000000001';
const VSCHAT = 'e2e0070a-0000-4000-8000-000000000002';
const COPILOT_TITLE = 'Otools Copilot router redirect';
const VSCHAT_TITLE = 'Otools VS Code login walkthrough';
/** Words only the sessions' replies contain, so a search that finds them found the conversation. */
const COPILOT_WORD = 'quokkapath';
const VSCHAT_WORD = 'narwhalmount';
const FIRST_PROMPT = 'Why does the router bounce the visitor twice?';
const SECOND_PROMPT = 'Change the guard to run once';

// Taken once, when the module loads, so the files' times and what the scenarios expect agree.
const NOW = Date.now();

/** A GitHub Copilot CLI session: session-state/<id>/workspace.yaml and events.jsonl, as Copilot CLI writes them. */
function writeCopilot(s, folder) {
  const dir = path.join(s.copilot, 'session-state', COPILOT);
  mkdirSync(dir, { recursive: true });
  const start = NOW - 2 * DAY;
  const at = (sec) => new Date(start + sec * 1000).toISOString();
  let n = 0;
  const rec = (sec, type, data) => ({ type, data, id: `ot${String(++n).padStart(4, '0')}`, timestamp: at(sec) });
  const records = [
    rec(0, 'session.start', { sessionId: COPILOT, version: 1, producer: 'copilot-agent', copilotVersion: '0.0.330', context: { cwd: folder, branch: 'feature/router' } }),
    rec(1, 'session.model_change', { newModel: 'claude-sonnet-4.5' }),
    // transformedContent is what the model saw, with context injected; the transcript shows what the person typed.
    rec(5, 'user.message', { content: FIRST_PROMPT, transformedContent: `<context>injected-context</context>\n${FIRST_PROMPT}`, attachments: [] }),
    rec(6, 'assistant.turn_start', { turnId: '0' }),
    rec(7, 'assistant.reasoning', { reasoningId: 'r1', content: 'hidden-reasoning-text' }),
    rec(8, 'assistant.message_delta', { messageId: 'm1', deltaContent: 'Let me' }),
    rec(9, 'assistant.message', { messageId: 'm1', content: 'Let me look at the router.', toolRequests: [{ toolCallId: 'call_1', name: 'view', arguments: { path: 'src/router.ts' }, type: 'function' }] }),
    rec(10, 'tool.execution_start', { toolCallId: 'call_1', toolName: 'view', arguments: { path: 'src/router.ts' } }),
    rec(11, 'tool.execution_complete', { toolCallId: 'call_1', success: true, result: { content: '1. export const home = "/home";', detailedContent: 'full' } }),
    rec(12, 'tool.execution_start', { toolCallId: 'call_2', toolName: 'bash', arguments: { command: 'npm test', description: 'Run tests' } }),
    rec(13, 'tool.execution_complete', { toolCallId: 'call_2', success: false, error: { message: 'exit code 1' } }),
    rec(60, 'assistant.message', { messageId: 'm2', content: `The guard runs twice because of ${COPILOT_WORD}.`, toolRequests: [] }),
    rec(61, 'assistant.turn_end', { turnId: '0' }),
    rec(90, 'user.message', { content: SECOND_PROMPT, attachments: [] }),
    rec(100, 'assistant.message', { messageId: 'm3', content: '', toolRequests: [{ toolCallId: 'call_3', name: 'edit', arguments: { path: 'src/router.ts', old_str: '/home', new_str: '/dashboard' }, type: 'function' }] }),
    rec(101, 'tool.execution_complete', { toolCallId: 'call_3', success: true, result: { content: 'File edited.' } }),
    rec(120, 'assistant.message', { messageId: 'm4', content: 'Done, the guard now runs once.', toolRequests: [] }),
    // A record type this version does not know: skipped, not a crash.
    rec(120, 'some.future_event', { x: 1 }),
  ];
  const file = path.join(dir, 'events.jsonl');
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(
    path.join(dir, 'workspace.yaml'),
    [`id: ${COPILOT}`, `cwd: ${folder}`, `branch: feature/router`, `summary: "${COPILOT_TITLE}"`, `created_at: ${at(0)}`, `updated_at: ${at(120)}`, ''].join('\n'),
  );
  utimesSync(file, new Date(start + 120_000), new Date(start + 120_000));
}

/** A VS Code Chat session: <user>/workspaceStorage/<hash>/chatSessions/<id>.jsonl, a log of patches to one object. */
function writeVsCodeChat(s, folder) {
  const storage = path.join(s.vscodeUser, 'workspaceStorage', 'otoolshash');
  const dir = path.join(storage, 'chatSessions');
  mkdirSync(dir, { recursive: true });
  // Which folder the chats in this workspace belong to.
  writeFileSync(path.join(storage, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(folder).href }));
  const start = NOW - 3 * DAY;
  const t = (sec) => start + sec * 1000;
  const lines = [
    { kind: 0, v: { version: 3, creationDate: t(0), initialLocation: 'panel', responderUsername: 'GitHub Copilot', sessionId: VSCHAT, hasPendingEdits: false, requests: [], pendingRequests: [], inputState: {} } },
    { kind: 2, k: ['requests'], v: [{ requestId: 'request_1', timestamp: t(10), modelId: 'copilot/gpt-5', message: { text: 'Explain the login flow in #file:auth.ts', parts: [] }, response: [], result: {} }] },
    { kind: 2, k: ['requests', 0, 'response'], v: [{ kind: 'thinking', value: 'Considering the file' }, { value: 'The login flow starts in ', supportThemeIcons: false }] },
    { kind: 2, k: ['requests', 0, 'response'], v: [{ kind: 'inlineReference', inlineReference: { scheme: 'file', path: '/c:/repo/src/auth.ts' } }, { kind: 'markdownContent', content: { value: ` and ${VSCHAT_WORD} sends the person on.` } }] },
    {
      kind: 2,
      k: ['requests', 0, 'response'],
      v: [
        {
          kind: 'toolInvocationSerialized',
          toolId: 'copilot_readFile',
          toolCallId: 'tc1',
          invocationMessage: { value: 'Reading auth.ts' },
          pastTenseMessage: { value: 'Read auth.ts' },
          isComplete: true,
          resultDetails: { input: '{"filePath":"/c:/repo/src/auth.ts"}', output: [{ type: 'embed', isText: true, value: 'export function login() {}' }], isError: false },
        },
      ],
    },
    { kind: 2, k: ['requests', 0, 'response'], v: [{ kind: 'markdownContent', content: { value: ' It ends at the router.' } }] },
    { kind: 1, k: ['requests', 0, 'result'], v: { timings: { totalElapsed: 5000 }, metadata: {} } },
    { kind: 1, k: ['customTitle'], v: VSCHAT_TITLE },
    { kind: 2, k: ['requests'], v: [{ requestId: 'request_2', timestamp: t(100), modelId: 'copilot/gpt-5', message: { text: 'Thanks, that covers it', parts: [] }, response: [{ kind: 'markdownContent', content: { value: 'You are welcome.' } }] }] },
    { kind: 7, k: ['whatever'], v: 1 }, // a patch kind this version does not know: skipped
    { kind: 1, k: ['lastMessageDate'], v: t(105) },
  ];
  const file = path.join(dir, `${VSCHAT}.jsonl`);
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  utimesSync(file, new Date(t(105)), new Date(t(105)));
}

// A Copilot CLI session whose log records what each request used and cost (SA-340), in the record shapes of
// test/fixtures/copilot-cli-usage. Its title and text avoid "otools", so the scenarios above that search for that word
// still find their two sessions alone.
const USAGE = 'e2e0070a-0000-4000-8000-000000000003';
const USAGE_TITLE = 'Ousage Copilot estimate check';
const USAGE_PROMPTS = ['Ousage first question about the parser', 'Ousage now split the reader in two'];
/** Copilot's logged rates for the model, in nano AI credits per million tokens: $3, $0.30, $3.75 and $15. */
const USAGE_RATES = { input: 3e11, cache_read: 3e10, cache_write: 3.75e11, output: 1.5e12 };
/** The requests: [second, initiator, prompt tokens, cache reads, cache writes, output, subagent]. */
const USAGE_CALLS = [
  [10, 'user', 120_000, 100_000, 0, 2_000, false],
  [70, 'user', 150_000, 140_000, 0, 4_000, false],
  [80, 'sub-agent', 50_005, 0, 50_000, 1_000, true],
  [95, 'agent', 160_000, 150_000, 0, 1_000, false],
];
const usageNano = ([, , input, read, write, output]) =>
  ((input - read - write) * USAGE_RATES.input + read * USAGE_RATES.cache_read + write * USAGE_RATES.cache_write + output * USAGE_RATES.output) / 1e6;
/** What the header should show: dollars are nano AI credits / 1e11. */
const USAGE_USD = USAGE_CALLS.reduce((n, c) => n + usageNano(c), 0) / 1e11;
const USAGE_SUB_USD = usageNano(USAGE_CALLS[2]) / 1e11;
/** Per prompt, the main agent's requests only: the first prompt's one, then the second's two (the subagent's left out). */
const USAGE_TURN_USD = [usageNano(USAGE_CALLS[0]) / 1e11, (usageNano(USAGE_CALLS[1]) + usageNano(USAGE_CALLS[3])) / 1e11];

function writeCopilotUsage(s, folder) {
  const dir = path.join(s.copilot, 'session-state', USAGE);
  mkdirSync(dir, { recursive: true });
  const start = NOW - DAY;
  const at = (sec) => new Date(start + sec * 1000).toISOString();
  let n = 0;
  const rec = (sec, type, data, extra = {}) => ({ type, data, id: `ou${String(++n).padStart(4, '0')}`, timestamp: at(sec), ...extra });
  let seq = 0;
  const call = ([sec, initiator, input, read, write, output, sub]) => {
    const counts = { input: input - read - write, cache_read: read, cache_write: write, output };
    const tokenDetails = Object.entries(counts).map(([tokenType, tokenCount]) => ({ batchSize: 1_000_000, costPerBatch: USAGE_RATES[tokenType], tokenCount, tokenType, model: 'claude-sonnet-4.5' }));
    const usage = {
      accounting: { sourceSessionId: sub ? 'ousage-sub' : USAGE, sequence: sub ? 1 : ++seq, usageId: `ousage-${sec}` },
      model: 'claude-sonnet-4.5',
      initiator,
      aiCreditsStatus: 'complete',
      copilotUsage: { tokenDetails, totalNanoAiu: usageNano([sec, initiator, input, read, write, output]) },
      cost: 1,
      duration: 3000,
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: read,
      cacheWriteTokens: write,
      interactionType: sub ? 'conversation-subagent' : 'conversation-agent',
      maxPromptTokens: 168_000,
      ...(sub ? {} : { cacheExpiresAt: at(sec + 1800), reasoningEffort: 'medium' }),
    };
    return rec(sec, 'session.usage_record', { apiCallIdFromUsageId: true, usage }, sub ? { agentId: 'ousage-agent' } : {});
  };
  const total = USAGE_CALLS.reduce((t, c) => t + usageNano(c), 0);
  const records = [
    rec(0, 'session.start', { sessionId: USAGE, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.122', selectedModel: 'claude-sonnet-4.5', context: { cwd: folder } }),
    rec(5, 'user.message', { content: USAGE_PROMPTS[0] }),
    rec(10, 'assistant.message', { messageId: 'm1', content: 'The parser reads one line at a time.', toolRequests: [] }),
    call(USAGE_CALLS[0]),
    rec(20, 'assistant.turn_end', { turnId: '0' }),
    rec(60, 'user.message', { content: USAGE_PROMPTS[1] }),
    rec(70, 'assistant.message', { messageId: 'm2', content: '', toolRequests: [{ toolCallId: 'call_t', name: 'task', arguments: { prompt: 'Read the reader' }, type: 'function' }] }),
    call(USAGE_CALLS[1]),
    rec(75, 'user.message', { content: 'Read the reader', source: 'agent-ousage-agent' }, { agentId: 'ousage-agent' }),
    rec(80, 'assistant.message', { messageId: 's1', content: 'Read it.', toolRequests: [] }, { agentId: 'ousage-agent' }),
    call(USAGE_CALLS[2]),
    rec(90, 'tool.execution_complete', { toolCallId: 'call_t', success: true, result: { content: 'Read it.' } }),
    rec(95, 'assistant.message', { messageId: 'm3', content: 'Split into a reader and a writer.', toolRequests: [] }),
    call(USAGE_CALLS[3]),
    rec(101, 'assistant.turn_end', { turnId: '1' }),
    rec(102, 'session.usage_checkpoint', { totalNanoAiu: total, totalPremiumRequests: 2, modelCacheState: [{ modelId: 'claude-sonnet-4.5', cacheExpiresAt: at(1895), cacheTtlSeconds: 1800 }] }),
  ];
  const file = path.join(dir, 'events.jsonl');
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(path.join(dir, 'workspace.yaml'), [`id: ${USAGE}`, `cwd: ${folder}`, `summary: "${USAGE_TITLE}"`, `created_at: ${at(0)}`, `updated_at: ${at(102)}`, ''].join('\n'));
  utimesSync(file, new Date(start + 102_000), new Date(start + 102_000));
}

// A Copilot CLI session to rename (SA-342), apart from the one above so the other scenarios keep its title. Its title
// and the names it is given avoid "otools", so searches for that word still find their two sessions alone.
const RENAME = 'e2e0070a-0000-4000-8000-000000000004';
const RENAME_TITLE = 'Orename Copilot session to rename';
const renameYaml = (s) => path.join(s.copilot, 'session-state', RENAME, 'workspace.yaml');

function writeCopilotRename(s, folder) {
  const dir = path.join(s.copilot, 'session-state', RENAME);
  mkdirSync(dir, { recursive: true });
  const start = NOW - 4 * DAY;
  const at = (sec) => new Date(start + sec * 1000).toISOString();
  const records = [
    { type: 'session.start', data: { sessionId: RENAME, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.123', context: { cwd: folder } }, id: 'or0001', timestamp: at(0) },
    { type: 'user.message', data: { content: 'Orename list the open issues', attachments: [] }, id: 'or0002', timestamp: at(5) },
    { type: 'assistant.message', data: { messageId: 'm1', content: 'There are two open issues.', toolRequests: [] }, id: 'or0003', timestamp: at(9) },
  ];
  const file = path.join(dir, 'events.jsonl');
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  // As Copilot CLI writes it for a session it named itself: a generated name, user_named false.
  writeFileSync(
    renameYaml(s),
    [`id: ${RENAME}`, `cwd: ${folder}`, 'client_name: github/cli', `name: ${RENAME_TITLE}`, 'user_named: false', 'summary_count: 0', `created_at: ${at(0)}`, `updated_at: ${at(9)}`, ''].join('\n'),
  );
  utimesSync(file, new Date(start + 9_000), new Date(start + 9_000));
}

// A Copilot CLI session whose prompts carry images (SA-341), in the record shapes of test/fixtures/copilot-cli-images:
// one whose bytes the log holds as a session.binary_asset, one only its file holds (in the session's folder), and one
// whose file is gone. Its title and text avoid "otools" and "ousage", so the searches above still find theirs alone.
const IMAGES = 'e2e0070a-0000-4000-8000-000000000005';
const IMAGES_TITLE = 'Oimages Copilot picture check';
const IMAGES_PROMPTS = ['Oimages what is in this picture?', 'Oimages compare these two'];
/** A 2x2 PNG. */
const IMAGES_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNgYPj//w4DA4QCACVmBbUcEHyUAAAAAElFTkSuQmCC';

function writeCopilotImages(s, folder) {
  const dir = path.join(s.copilot, 'session-state', IMAGES);
  mkdirSync(dir, { recursive: true });
  const start = NOW - DAY - 3600 * 1000;
  const at = (sec) => new Date(start + sec * 1000).toISOString();
  let n = 0;
  const rec = (sec, type, data) => ({ type, data, id: `oi${String(++n).padStart(4, '0')}`, timestamp: at(sec) });
  const bytes = Buffer.from(IMAGES_PNG, 'base64').length;
  const assetId = 'sha256:e2e0000000000000000000000000000000000000000000000000000000000001';
  writeFileSync(path.join(folder, 'leaf.png'), Buffer.from(IMAGES_PNG, 'base64'));
  const records = [
    rec(0, 'session.start', { sessionId: IMAGES, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.123', selectedModel: 'claude-sonnet-4.5', context: { cwd: folder } }),
    rec(4, 'session.binary_asset', { assetId, type: 'image', mimeType: 'image/png', byteLength: bytes, data: IMAGES_PNG }),
    rec(5, 'user.message', { content: IMAGES_PROMPTS[0], attachments: [{ type: 'file', path: path.join(folder, 'sky.png'), displayName: 'sky.png', assetId, mimeType: 'image/png', byteLength: bytes }] }),
    rec(10, 'assistant.message', { messageId: 'm1', content: 'A small square.', toolRequests: [] }),
    rec(60, 'user.message', {
      content: IMAGES_PROMPTS[1],
      attachments: [
        { type: 'file', path: path.join(folder, 'leaf.png'), displayName: 'leaf.png' },
        { type: 'file', path: path.join(folder, 'gone.png'), displayName: 'gone.png' },
      ],
    }),
    rec(70, 'assistant.message', { messageId: 'm2', content: 'Only one of them is there.', toolRequests: [] }),
  ];
  const file = path.join(dir, 'events.jsonl');
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(path.join(dir, 'workspace.yaml'), [`id: ${IMAGES}`, `cwd: ${folder}`, `summary: "${IMAGES_TITLE}"`, `created_at: ${at(0)}`, `updated_at: ${at(70)}`, ''].join('\n'));
  utimesSync(file, new Date(start + 70_000), new Date(start + 70_000));
}

// A Copilot CLI session whose agent ran subagents (SA-343), in the record shapes of test/fixtures/copilot-cli-subagents:
// one that searched and replied, and one whose log has no end yet. The runs' records carry their `agentId` and sit in
// the session's own log. Its title and text avoid the other sessions' search words.
const SUBAGENTS = 'e2e0070a-0000-4000-8000-000000000006';
const SUBAGENTS_TITLE = 'Osubagents Copilot run check';
const SUBAGENTS_PROMPTS = ['Osubagents where does the parser read lines?', 'Osubagents watch the build for me'];
const SUB_DONE = 'e2e0070a-a9e0-4000-8000-000000000001';
const SUB_OPEN = 'e2e0070a-a9e0-4000-8000-000000000002';
const SUB_REPLY = 'Osubagents found readLine in src/reader.ts.';
const SUB_PROMPT = 'Find the function that reads the log one line at a time.';
const SUB_OPEN_PROMPT = 'Watch the build until it ends.';
const subagentsLog = (s) => path.join(s.copilot, 'session-state', SUBAGENTS, 'events.jsonl');

function writeCopilotSubagents(s, folder) {
  const dir = path.join(s.copilot, 'session-state', SUBAGENTS);
  mkdirSync(dir, { recursive: true });
  const start = NOW - DAY - 2 * 3600 * 1000;
  const at = (sec) => new Date(start + sec * 1000).toISOString();
  let n = 0;
  const rec = (sec, type, data, agentId) => ({ type, data, ...(agentId ? { agentId } : {}), id: `os${String(++n).padStart(4, '0')}`, timestamp: at(sec) });
  const task = (id, description, prompt, type) => ({ toolCallId: id, name: 'task', arguments: { description, prompt, agent_type: type, name: 'helper', mode: 'sync' }, type: 'function' });
  const done = task('call_find', 'Find the line reader', SUB_PROMPT, 'explore');
  const open = task('call_watch', 'Watch the build', SUB_OPEN_PROMPT, 'general-purpose');
  const source = `agent-${SUBAGENTS}`;
  const usage = (sec, agentId) =>
    rec(sec, 'session.usage_record', { usage: { accounting: { usageId: `osub-${sec}` }, model: 'claude-haiku-4.5', initiator: 'sub-agent', inputTokens: 2000, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningEffort: 'high', interactionType: 'conversation-subagent' } }, agentId);
  const records = [
    rec(0, 'session.start', { sessionId: SUBAGENTS, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.123', context: { cwd: folder } }),
    rec(5, 'user.message', { content: SUBAGENTS_PROMPTS[0], attachments: [] }),
    rec(6, 'assistant.message', { messageId: 'm1', model: 'claude-sonnet-4.5', content: '', toolRequests: [done] }),
    rec(6, 'tool.execution_start', { toolCallId: done.toolCallId, toolName: 'task', arguments: done.arguments }),
    rec(7, 'subagent.started', { toolCallId: done.toolCallId, agentName: 'explore', agentDisplayName: 'helper', agentDescription: done.arguments.description, agentType: 'explore', executionMode: 'sync', resumable: false }, SUB_DONE),
    rec(7, 'subagent.configured', { model: 'claude-haiku-4.5', multiTurn: true, reasoningEffort: 'high' }, SUB_DONE),
    rec(7, 'user.message', { content: SUB_PROMPT, source }, SUB_DONE),
    usage(8, SUB_DONE),
    rec(8, 'assistant.message', { messageId: 's1', model: 'claude-haiku-4.5', content: 'Osubagents searching now.', toolRequests: [{ toolCallId: 'call_grep', name: 'grep', arguments: { pattern: 'readLine' }, type: 'function' }] }, SUB_DONE),
    rec(9, 'tool.execution_complete', { toolCallId: 'call_grep', success: true, result: { content: 'src/reader.ts:12: function readLine()' } }, SUB_DONE),
    usage(10, SUB_DONE),
    rec(10, 'assistant.message', { messageId: 's2', model: 'claude-haiku-4.5', content: SUB_REPLY, toolRequests: [], phase: 'final_answer' }, SUB_DONE),
    rec(11, 'subagent.completed', { toolCallId: done.toolCallId, agentName: 'explore', agentDisplayName: 'helper', totalToolCalls: 1, totalTokens: 4060, durationMs: 4000 }, SUB_DONE),
    rec(11, 'tool.execution_complete', { toolCallId: done.toolCallId, success: true, result: { content: SUB_REPLY }, toolTelemetry: { restrictedProperties: { agent_id: SUB_DONE } } }),
    rec(12, 'assistant.message', { messageId: 'm2', model: 'claude-sonnet-4.5', content: 'The parser reads lines in readLine.', toolRequests: [] }),
    rec(60, 'user.message', { content: SUBAGENTS_PROMPTS[1], attachments: [] }),
    rec(61, 'assistant.message', { messageId: 'm3', model: 'claude-sonnet-4.5', content: '', toolRequests: [open] }),
    rec(62, 'subagent.started', { toolCallId: open.toolCallId, agentName: 'general-purpose', agentDisplayName: 'helper', agentDescription: open.arguments.description, agentType: 'general-purpose', executionMode: 'sync', resumable: false }, SUB_OPEN),
    rec(62, 'user.message', { content: SUB_OPEN_PROMPT, source }, SUB_OPEN),
    rec(63, 'assistant.message', { messageId: 's3', model: 'claude-haiku-4.5', content: '', toolRequests: [{ toolCallId: 'call_build', name: 'bash', arguments: { command: 'npm run build', description: 'Build' }, type: 'function' }] }, SUB_OPEN),
  ];
  const file = path.join(dir, 'events.jsonl');
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(path.join(dir, 'workspace.yaml'), [`id: ${SUBAGENTS}`, `cwd: ${folder}`, `summary: "${SUBAGENTS_TITLE}"`, `created_at: ${at(0)}`, `updated_at: ${at(63)}`, ''].join('\n'));
  utimesSync(file, new Date(start + 63_000), new Date(start + 63_000));
}

// A Copilot CLI session whose to-dos are in its session.db (SA-389), the table as Copilot CLI 1.0.123 makes it
// (test/fixtures/copilot-cli-todos), written through the sql tool. Its title and text avoid the other sessions' words.
const TODOS = 'e2e0070a-0000-4000-8000-000000000389';
const TODOS_TITLE = 'Otodos Copilot poem plan';
const TODOS_PROMPT = 'Otodos plan a short poem with to-dos';
const todosDb = (s) => path.join(s.copilot, 'session-state', TODOS, 'session.db');
const todosLog = (s) => path.join(s.copilot, 'session-state', TODOS, 'events.jsonl');
const TODOS_SQL = readFileSync(new URL('../../fixtures/copilot-cli-todos/schema.sql', import.meta.url), 'utf8');

/** Writes the session's to-do database from scratch: `rows` as [id, title, status]. */
function writeTodosDb(s, rows) {
  rmSync(todosDb(s), { force: true });
  const db = new DatabaseSync(todosDb(s));
  try {
    db.exec(TODOS_SQL);
    const add = db.prepare("INSERT INTO todos (id, title, status, created_at) VALUES (?, ?, ?, '2026-12-01 10:00:00')");
    for (const r of rows) add.run(...r);
  } finally {
    db.close();
  }
}

const TODO_ROWS = [
  ['pick-topic', 'Otodos pick a topic', 'done'],
  ['draft-lines', 'Otodos draft the lines', 'in_progress'],
  ['polish', 'Otodos polish the wording', 'blocked'],
  ['read-aloud', 'Otodos read it aloud', 'pending'],
];

function writeCopilotTodos(s, folder) {
  const dir = path.join(s.copilot, 'session-state', TODOS);
  mkdirSync(dir, { recursive: true });
  const start = NOW - DAY - 3 * 3600 * 1000;
  const at = (sec) => new Date(start + sec * 1000).toISOString();
  let n = 0;
  const rec = (sec, type, data) => ({ type, data, id: `od${String(++n).padStart(4, '0')}`, timestamp: at(sec) });
  const query = "INSERT INTO todos (id, title, status) VALUES ('pick-topic', 'Otodos pick a topic', 'done'), ('draft-lines', 'Otodos draft the lines', 'in_progress');";
  const sql = { toolCallId: 'call_sql_1', name: 'sql', arguments: { description: 'Plan the poem', query }, type: 'function' };
  const records = [
    rec(0, 'session.start', { sessionId: TODOS, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.123', context: { cwd: folder } }),
    rec(5, 'user.message', { content: TODOS_PROMPT, attachments: [] }),
    rec(6, 'assistant.message', { messageId: 'm1', model: 'claude-sonnet-4.5', content: '', toolRequests: [sql] }),
    rec(6, 'tool.execution_start', { toolCallId: sql.toolCallId, toolName: 'sql', arguments: sql.arguments }),
    rec(7, 'tool.execution_complete', { toolCallId: sql.toolCallId, success: true, result: { content: '2 row(s) inserted. Last inserted row ID: 2.' }, toolTelemetry: { properties: { queryType: 'INSERT' } } }),
    rec(8, 'assistant.message', { messageId: 'm2', model: 'claude-sonnet-4.5', content: 'Otodos the plan is in place.', toolRequests: [] }),
  ];
  const file = path.join(dir, 'events.jsonl');
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(path.join(dir, 'workspace.yaml'), [`id: ${TODOS}`, `cwd: ${folder}`, `summary: "${TODOS_TITLE}"`, `created_at: ${at(0)}`, `updated_at: ${at(8)}`, ''].join('\n'));
  writeTodosDb(s, TODO_ROWS);
  utimesSync(file, new Date(start + 8_000), new Date(start + 8_000));
}

// A Copilot CLI session another agent wrote into (SA-386), in the record shapes of
// test/fixtures/copilot-cli-agent-message: a background run's brief (its `agentId`, on its card), a message from that
// run into the main conversation, and one from an agent the log never started. The top-level shape is from the
// 1.0.122 schema only. Its title and text avoid the other sessions' search words.
const AGENTMSG = 'e2e0070a-0000-4000-8000-000000000007';
const AGENTMSG_TITLE = 'Oagentmsg Copilot relay check';
const AGENTMSG_PROMPTS = ['Oagentmsg count the trees in each row', 'Oagentmsg how many in total?'];
const AGENTMSG_RUN = 'e2e0070a-a9e0-4000-8000-000000000007';
const AGENTMSG_FROM_RUN = 'Oagentmsg row two is fenced off, should I skip it?';
const AGENTMSG_FROM_OTHER = 'Oagentmsg hello from an agent this log never started.';

function writeCopilotAgentMessages(s, folder) {
  const dir = path.join(s.copilot, 'session-state', AGENTMSG);
  mkdirSync(dir, { recursive: true });
  const start = NOW - DAY - 3 * 3600 * 1000;
  const at = (sec) => new Date(start + sec * 1000).toISOString();
  let n = 0;
  const rec = (sec, type, data, agentId) => ({ type, data, ...(agentId ? { agentId } : {}), id: `oa${String(++n).padStart(4, '0')}`, timestamp: at(sec) });
  const task = { toolCallId: 'call_scout', name: 'task', arguments: { description: 'Walk the rows', prompt: 'Walk each row and count the trees.', agent_type: 'explore', name: 'scout', mode: 'background' }, type: 'function' };
  const records = [
    rec(0, 'session.start', { sessionId: AGENTMSG, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.122', context: { cwd: folder } }),
    rec(5, 'user.message', { content: AGENTMSG_PROMPTS[0], attachments: [] }),
    rec(6, 'assistant.message', { messageId: 'm1', model: 'claude-sonnet-4.5', content: '', toolRequests: [task] }),
    rec(6, 'tool.execution_start', { toolCallId: task.toolCallId, toolName: 'task', arguments: task.arguments }),
    rec(7, 'subagent.started', { toolCallId: task.toolCallId, agentName: 'explore', agentDisplayName: 'scout', agentDescription: 'Walk the rows', agentType: 'explore', executionMode: 'background', resumable: false }, AGENTMSG_RUN),
    rec(7, 'user.message', { content: task.arguments.prompt, source: `agent-${AGENTMSG}`, parentAgentTaskId: 't1', delivery: 'idle' }, AGENTMSG_RUN),
    rec(8, 'tool.execution_complete', { toolCallId: task.toolCallId, success: true, result: { content: 'Started scout in the background.' } }),
    rec(9, 'assistant.message', { messageId: 'm2', model: 'claude-sonnet-4.5', content: 'Scout is walking the rows.', toolRequests: [] }),
    rec(20, 'user.message', { content: AGENTMSG_FROM_RUN, source: `agent-${AGENTMSG_RUN}`, parentAgentTaskId: 't1', delivery: 'idle' }),
    rec(21, 'assistant.message', { messageId: 'm3', model: 'claude-sonnet-4.5', content: 'Skip row two.', toolRequests: [] }),
    rec(30, 'user.message', { content: AGENTMSG_FROM_OTHER, source: 'agent-e2e0070a-dead-4000-8000-000000000009' }),
    rec(31, 'subagent.completed', { toolCallId: task.toolCallId, agentName: 'explore', agentDisplayName: 'scout', totalToolCalls: 0 }, AGENTMSG_RUN),
    rec(40, 'user.message', { content: AGENTMSG_PROMPTS[1], attachments: [] }),
    rec(41, 'assistant.message', { messageId: 'm4', model: 'claude-sonnet-4.5', content: 'Twelve so far.', toolRequests: [] }),
  ];
  const file = path.join(dir, 'events.jsonl');
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(path.join(dir, 'workspace.yaml'), [`id: ${AGENTMSG}`, `cwd: ${folder}`, `summary: "${AGENTMSG_TITLE}"`, `created_at: ${at(0)}`, `updated_at: ${at(41)}`, ''].join('\n'));
  utimesSync(file, new Date(start + 41_000), new Date(start + 41_000));
}

// A Copilot CLI session that called tools of two MCP servers (SA-741), in the record shapes of
// test/fixtures/copilot-cli-mcp. Its title and text avoid the other sessions' search words.
const MCP = 'e2e0070a-0000-4000-8000-000000000741';
const MCP_TITLE = 'Omcp Copilot notes from two servers';

function writeCopilotMcp(s, folder) {
  const dir = path.join(s.copilot, 'session-state', MCP);
  mkdirSync(dir, { recursive: true });
  const start = NOW - DAY - 3 * 3600 * 1000;
  const at = (sec) => new Date(start + sec * 1000).toISOString();
  let n = 0;
  const rec = (sec, type, data) => ({ type, data, id: `om${String(++n).padStart(4, '0')}`, timestamp: at(sec) });
  const call = (sec, id, name, mcpServerName, mcpToolName) => [
    rec(sec, 'assistant.message', { messageId: `m-${id}`, model: 'claude-sonnet-4.5', content: '', toolRequests: [{ toolCallId: id, name, arguments: {}, type: 'function', toolTitle: mcpToolName, mcpServerName, mcpToolName }] }),
    rec(sec, 'tool.execution_start', { toolCallId: id, toolName: name, arguments: {}, turnId: '0', toolTitle: mcpToolName, readOnly: true, mcpServerName, mcpConfigServerName: mcpServerName, mcpTransport: 'stdio', mcpConfigSource: 'user', mcpToolName }),
    rec(sec + 1, 'tool.execution_complete', { toolCallId: id, success: true, result: { content: 'One note found.' } }),
  ];
  const records = [
    rec(0, 'session.start', { sessionId: MCP, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.123', context: { cwd: folder } }),
    rec(5, 'user.message', { content: 'Omcp collect the notes', attachments: [] }),
    ...call(6, 'call_mcp_1', 'my_wiki-search', 'my_wiki', 'search'),
    ...call(8, 'call_mcp_2', 'team-docs-server-read-note', 'team-docs-server', 'read-note'),
    ...call(10, 'call_mcp_3', 'team-docs-server-read-note', 'team-docs-server', 'read-note'),
    rec(12, 'assistant.message', { messageId: 'm-end', model: 'claude-sonnet-4.5', content: 'Omcp the notes are collected.', toolRequests: [] }),
  ];
  const file = path.join(dir, 'events.jsonl');
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(path.join(dir, 'workspace.yaml'), [`id: ${MCP}`, `cwd: ${folder}`, `summary: "${MCP_TITLE}"`, `created_at: ${at(0)}`, `updated_at: ${at(12)}`, ''].join('\n'));
  utimesSync(file, new Date(start + 12_000), new Date(start + 12_000));
}

/** Writes the sessions into the sandbox. Run by the runner once, before VS Code starts. */
function seed(s) {
  const cli = path.join(s.dir, 'work', 'otools-cli');
  const chat = path.join(s.dir, 'work', 'otools-chat');
  const usage = path.join(s.dir, 'work', 'ousage-cli');
  const rename = path.join(s.dir, 'work', 'orename-cli');
  const images = path.join(s.dir, 'work', 'oimages-cli');
  const subagents = path.join(s.dir, 'work', 'osubagents-cli');
  const todos = path.join(s.dir, 'work', 'otodos-cli');
  const agentmsg = path.join(s.dir, 'work', 'oagentmsg-cli');
  const mcp = path.join(s.dir, 'work', 'omcp-cli');
  mkdirSync(mcp, { recursive: true });
  mkdirSync(subagents, { recursive: true });
  mkdirSync(todos, { recursive: true });
  mkdirSync(agentmsg, { recursive: true });
  mkdirSync(cli, { recursive: true });
  mkdirSync(chat, { recursive: true });
  mkdirSync(usage, { recursive: true });
  mkdirSync(rename, { recursive: true });
  mkdirSync(images, { recursive: true });
  writeCopilot(s, cli);
  writeVsCodeChat(s, chat);
  writeCopilotUsage(s, usage);
  writeCopilotRename(s, rename);
  writeCopilotImages(s, images);
  writeCopilotSubagents(s, subagents);
  writeCopilotTodos(s, todos);
  writeCopilotAgentMessages(s, agentmsg);
  writeCopilotMcp(s, mcp);
}

// ---------- steps ----------

const cardSel = (id) => `.card[data-id$=":${id}"]`;
const chipSel = (source) => `#sources .chip[data-source="${source}"]`;
const chipPressed = async (frame, source) => (await frame.getAttribute(chipSel(source), 'aria-pressed')) === 'true';

/** The titles of the cards the sidebar lists, for a failure message. */
const shownTitles = async (frame) => (await frame.$$eval('.card:not(.skeleton) .title', (els) => els.map((e) => e.textContent.trim()))).join(' | ') || 'none';

/** The ids of every session the sidebar lists, sorted. */
const shownIds = async (frame) => (await frame.$$eval('.card:not(.skeleton)', (els) => els.map((e) => e.dataset.id.split(':').pop()))).sort();

/** Waits until the list shows exactly these sessions (of any tool), and keeps showing them. */
async function expectCards(frame, expected, what) {
  const want = [...expected].sort();
  const same = async () => {
    const got = await shownIds(frame);
    return got.length === want.length && got.every((id, i) => id === want[i]);
  };
  try {
    await waitFor(`${what} to show ${want.join(', ')}`, same, 10_000);
  } catch (err) {
    throw new Error(`${err.message}. Showing: ${await shownTitles(frame)}`);
  }
  await sleep(400);
  assert(await same(), `${what}: the list changed after it settled, now showing ${await shownTitles(frame)}`);
}

/** Types a search and checks which sessions it leaves. */
async function searchShows(frame, query, expected) {
  await frame.fill('#q', query);
  await expectCards(frame, expected, `searching ${query}`);
}

async function clearSearch(frame) {
  await frame.fill('#q', '');
  await frame.press('#q', 'Escape');
  await waitFor('the search box to be empty', async () => (await frame.$eval('#q', (el) => el.value)) === '');
}

/**
 * Switches every tool's sessions on and returns what puts the source chips back as they were: the window starts on
 * Claude Code (or, when another area's Copilot session is around, on that too), and the next scenario expects it so.
 */
async function showEveryTool(frame) {
  await frame.waitForSelector('#sources:not([hidden])');
  const wasAll = await chipPressed(frame, '*');
  const before = await frame.$$eval('#sources .chip[aria-pressed="true"]', (els) => els.map((e) => e.dataset.source).filter((id) => id !== '*'));
  if (!wasAll) await frame.click(chipSel('*'));
  await waitFor('every source to show', () => chipPressed(frame, '*'));
  return async () => {
    if (!(await chipPressed(frame, '*'))) await frame.click(chipSel('*'));
    if (wasAll) return;
    // From everything on, the first click picks one source, and each next one adds it.
    for (const id of before) await frame.click(chipSel(id));
    await waitFor('the sources to be as they were', async () => !(await chipPressed(frame, '*')));
  };
}

/** Runs `fn` with every tool's sessions showing, then puts the chips and the search box back. */
async function withEveryTool(ctx, fn) {
  const side = await sidebar(ctx);
  const restore = await showEveryTool(side);
  try {
    return await fn(side);
  } finally {
    await clearSearch(side).catch(() => undefined);
    await restore().catch(() => undefined);
  }
}

/** Shows only the "otools" sessions: a search expands every group, so their cards can be clicked. */
async function onlyMine(side) {
  await searchShows(side, 'otools', [COPILOT, VSCHAT]);
}

/** The webview frame of an open transcript of `id`. */
const transcriptOf = (ctx, id, title) => frameWith(ctx.page, `body[data-session*="${id}"] #composer`, `the transcript of ${title}`);

/** Opens the session by clicking its card (the list must be showing it), and returns the transcript's frame. */
async function open(ctx, side, id, title) {
  await side.click(cardSel(id));
  return transcriptOf(ctx, id, title);
}

const tabsWith = (page, text) => page.locator('.tabs-container .tab', { hasText: text });

async function closeTab(page, title) {
  for (let i = 0; i < 5 && (await tabsWith(page, title).count()); i++) {
    const t = tabsWith(page, title).first();
    await t.hover();
    await t.locator('.tab-actions .action-label').first().click();
    await sleep(200);
  }
  await waitFor(`the ${title} tab to close`, async () => (await tabsWith(page, title).count()) === 0, 5_000);
}

/** Right-clicks the session's card and returns the context menu's item titles. */
async function menuTitles(ctx, side, id) {
  await side.click(cardSel(id), { button: 'right' });
  const items = ctx.page.locator('.monaco-menu .action-item .action-label');
  await items.first().waitFor({ state: 'visible', timeout: 10_000 });
  return (await items.allTextContents()).map((t) => t.trim()).filter(Boolean);
}

/** Right-clicks the session's card and picks `label` (exactly) from the context menu (see pickInMenu). */
async function cardMenu(ctx, side, id, label) {
  const item = ctx.page.locator('.monaco-menu .action-item', { hasText: new RegExp(`^\\s*${label}\\s*$`) }).first();
  await pickInMenu(() => side.click(cardSel(id), { button: 'right' }), item, `"${label}" in the card's menu`);
}

const text = async (frame, selector) => frame.$$eval(selector, (els) => els.map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim()));
const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();
const toastText = (ctx) => ctx.page.locator('.notifications-toasts .notification-toast').allTextContents().then((t) => t.join('\n'));
const has = async (frame, selector) => (await frame.$(selector)) !== null;

const CHAT_BOX = '.interactive-session .interactive-input-editor';

/**
 * Runs `fn` with VS Code's own chat on, which the sandbox turns off, then puts that back. Nobody is signed in to it.
 *
 * The chat shows in the secondary side bar, which closes when the chat goes. It was open and empty before, so it is opened
 * again: left closed, every scenario after this one had a wider editor area than when run alone, and four failed (SA-854).
 */
async function withVsCodeChat(ctx, fn) {
  const file = path.join(ctx.s.userData, 'User', 'settings.json');
  const set = (off) => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), 'chat.disableAIFeatures': off }, null, 2));
  const bar = ctx.page.locator('.part.auxiliarybar');
  const barWasOpen = await bar.isVisible();
  set(false);
  try {
    return await fn();
  } catch (err) {
    await ctx.failed?.(err);
    throw err;
  } finally {
    set(true);
    await waitFor('the VS Code chat to go', async () => !(await ctx.page.locator(CHAT_BOX).isVisible()), 10_000);
    if (barWasOpen) {
      // It closes a moment after the chat has gone.
      await bar.waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => undefined);
      if (!(await bar.isVisible())) await ctx.page.locator('.part.titlebar .action-label[aria-label*="Secondary Side Bar"]').first().click();
      await bar.waitFor({ state: 'visible', timeout: 5_000 });
    }
  }
}

/** Waits until VS Code Chat's box holds text `is` accepts, and checks that it stays there: the chat has no request. */
async function heldInChat(ctx, is) {
  const box = ctx.page.locator(CHAT_BOX).first();
  await box.waitFor({ state: 'visible', timeout: 20_000 });
  let held = '';
  const read = async () => {
    await box.click();
    held = await copied(ctx, async () => {
      await ctx.page.keyboard.press('ControlOrMeta+A');
      await ctx.page.keyboard.press('ControlOrMeta+C');
    }, "the chat box's text");
    return is(held);
  };
  await waitFor("VS Code Chat's box to hold the text", read, 20_000).catch((err) => {
    throw new Error(`${err.message}. It holds: ${held.slice(0, 80)} … ${held.slice(-80)}`);
  });
  await sleep(1_500);
  assert(await read(), `the text left VS Code Chat's box, which now holds: ${held.slice(-80)}`);
  const sent = await ctx.page.locator('.interactive-session .interactive-request').count();
  assert(sent === 0, `VS Code Chat was sent ${sent} requests`);
}

// ---------- the scenarios ----------

const scenarios = [
  {
    name: 'other-tools-sidebar-marking',
    prompt: 'E2E other tools sidebar',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        await onlyMine(side);
        // Each card names its tool, in a tag of its own tool's kind.
        const cli = side.locator(cardSel(COPILOT));
        const chat = side.locator(cardSel(VSCHAT));
        assert((await cli.locator('.tag.source.copilot-cli').textContent()).includes('Copilot CLI'), 'the Copilot CLI card has no tag naming its tool');
        assert((await chat.locator('.tag.source.vscode-chat').textContent()).includes('VS Code Chat'), 'the VS Code Chat card has no tag naming its tool');
        assert((await cli.locator('.title').textContent()).trim() === COPILOT_TITLE, 'the Copilot CLI card does not show its summary as the title');
        assert((await chat.locator('.title').textContent()).trim() === VSCHAT_TITLE, 'the VS Code Chat card does not show its title');
        // What a card knows about each: Copilot CLI has a branch and two prompts; a chat has two prompts and no branch.
        assert((await cli.locator('.tag[data-tip="Git branch"]').textContent()).trim() === 'feature/router', 'the Copilot CLI card does not show its branch');
        assert((await cli.locator('.tag[data-tip$="prompts"]').textContent()).trim() === '2', 'the Copilot CLI card does not count its 2 prompts');
        assert((await chat.locator('.tag[data-tip$="prompts"]').textContent()).trim() === '2', 'the VS Code Chat card does not count its 2 prompts');
        assert((await chat.locator('.tag[data-tip="Git branch"]').count()) === 0, 'the VS Code Chat card shows a branch');
        // The source chips list both tools; a click on one shows just that tool's sessions.
        for (const id of ['copilot-cli', 'vscode-chat']) assert(await has(side, chipSel(id)), `there is no ${id} source chip`);
        await clearSearch(side);
        await side.click(chipSel('vscode-chat'));
        await waitFor('the VS Code Chat chip to show only chats', async () => (await chipPressed(side, 'vscode-chat')) && !(await chipPressed(side, '*')));
        const onlyChats = await side.$$eval('.card .tag.source', (els) => [...new Set(els.map((e) => e.textContent.trim()))]);
        assert(onlyChats.length === 1 && onlyChats[0].includes('VS Code Chat'), `the VS Code Chat chip shows ${onlyChats.join(', ')}`);
        assert((await shownIds(side)).includes(VSCHAT) && !(await shownIds(side)).includes(COPILOT), 'the VS Code Chat chip does not show just chats');
        await side.click(chipSel('*'));
        await waitFor('All to light again', () => chipPressed(side, '*'));
        // Hovering shows the actions each tool has: Resume worded for the tool, and no Claude Code chat.
        await onlyMine(side);
        await cli.hover();
        assert((await cli.locator('[data-action="resume"]').getAttribute('data-tip')).startsWith('Resume this session with the GitHub Copilot CLI'), 'the Copilot CLI card does not offer Resume');
        assert(await cli.locator('[data-action="continueInNewSession"]').isVisible(), 'the Copilot CLI card does not offer Continue');
        // Continue goes to a new Chat here tab by default (continueInNewSessionTarget), from either tool, and says so.
        const cliTip = await cli.locator('[data-action="continueInNewSession"]').getAttribute('data-tip');
        assert(cliTip === CHAT_HERE_CONTINUE_TIP, `the Copilot CLI card's Continue reads "${cliTip}"`);
        await chat.hover();
        assert((await chat.locator('[data-action="resume"]').getAttribute('data-tip')).startsWith('Open this conversation in VS Code Chat'), 'the VS Code Chat card does not offer Open in Chat');
        const chatTip = await chat.locator('[data-action="continueInNewSession"]').getAttribute('data-tip');
        assert(chatTip === CHAT_HERE_CONTINUE_TIP, `the VS Code Chat card's Continue reads "${chatTip}"`);
        for (const card of [cli, chat]) assert((await card.locator('[data-action="openInClaudeCode"]').count()) === 0, 'a card that is not a Claude Code session offers Open in Claude Code chat');
      });
    },
  },
  {
    name: 'other-tools-menu-offers',
    prompt: 'E2E other tools menu',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        await onlyMine(side);
        const cli = await menuTitles(ctx, side, COPILOT);
        await ctx.page.keyboard.press('Escape');
        const chat = await menuTitles(ctx, side, VSCHAT);
        await ctx.page.keyboard.press('Escape');
        const common = ['Resume Session', 'Continue in New Session', 'Open Transcript', 'Open Raw Log', 'Copy Session ID'];
        for (const want of common) {
          assert(cli.includes(want), `the Copilot CLI menu does not offer ${want} (${cli.join(' | ')})`);
          assert(chat.includes(want), `the VS Code Chat menu does not offer ${want} (${chat.join(' | ')})`);
        }
        // Copilot CLI has a command to resume with and a name to change; a chat has neither. Neither opens in Claude Code.
        assert(cli.includes('Copy Resume Command'), `the Copilot CLI menu does not offer Copy Resume Command (${cli.join(' | ')})`);
        assert(!chat.includes('Copy Resume Command'), 'the VS Code Chat menu offers Copy Resume Command, though a chat has no command');
        assert(cli.includes('Rename Session…'), `the Copilot CLI menu does not offer Rename Session… (${cli.join(' | ')})`);
        assert(!chat.includes('Rename Session…'), 'the VS Code Chat menu offers Rename Session…');
        for (const [name, menu] of [['Copilot CLI', cli], ['VS Code Chat', chat]]) {
          assert(!menu.includes('Open in Claude Code Chat'), `the ${name} menu offers Open in Claude Code Chat`);
        }
      });
    },
  },
  {
    name: 'other-tools-copilot-transcript',
    prompt: 'E2E other tools copilot transcript',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:copilot otools', [COPILOT]);
        const frame = await open(ctx, side, COPILOT, COPILOT_TITLE);
        try {
          // What the person typed and what Copilot replied, in order.
          await waitFor('the conversation to show', async () => (await frame.$$('.msg')).length >= 4);
          const users = await text(frame, '.msg.user .bubble');
          assert(users.join('|') === [FIRST_PROMPT, SECOND_PROMPT].join('|'), `the prompts read ${JSON.stringify(users)}`);
          const replies = await text(frame, '.msg.assistant .md, .msg.assistant .bubble');
          const all = replies.join(' ');
          for (const want of ['Let me look at the router.', `The guard runs twice because of ${COPILOT_WORD}.`, 'Done, the guard now runs once.']) {
            assert(all.includes(want), `Copilot's replies do not include "${want}": ${JSON.stringify(replies)}`);
          }
          const page = await frame.evaluate(() => document.body.textContent || '');
          for (const hidden of ['injected-context', 'hidden-reasoning-text']) assert(!page.includes(hidden), `the page shows ${hidden}, which is not part of the conversation`);
          assert((await text(frame, '.msg.assistant .msg-meta strong')).every((n) => n === 'Copilot'), 'the replies are not from Copilot');
          // The tool calls: a view, a failing command and an edit, with the failure marked.
          const tools = await text(frame, 'details.tool .tool-name');
          assert(tools.join(',') === 'view,bash,edit', `the tool calls read ${tools.join(',')}`);
          assert((await frame.$$eval('details.tool.failed', (els) => els.length)) === 1, 'the failing command is not the one failed call');
          assert((await text(frame, 'details.tool.failed .tool-name'))[0] === 'bash', 'the failed call is not the command');
          await frame.click('details.tool.failed summary');
          await waitFor('the failed call to open', () => frame.$eval('details.tool.failed', (d) => d.open));
          assert((await text(frame, 'details.tool.failed .tool-body'))[0].includes('exit code 1'), 'the failed call does not show its error');
          // The page is a Copilot CLI session's: its own Resume, Rename, and no Claude Code chat button.
          assert((await frame.getAttribute('[data-cmd="resume"]', 'data-tip')).includes('GitHub Copilot CLI'), 'Resume is not for the GitHub Copilot CLI');
          assert(await has(frame, '[data-cmd="rename"]'), 'the page does not offer rename');
          assert(!(await has(frame, '[data-cmd="openInClaudeCode"]')), 'the page offers openInClaudeCode');
        } finally {
          await closeTab(ctx.page, COPILOT_TITLE);
        }
      });
    },
  },
  {
    // SA-342: Rename Session for a Copilot CLI session, from the transcript's pencil and from the card's menu. The name
    // goes into its workspace.yaml, the sidebar and the tab show it, and it is still there after a refresh. While
    // Copilot CLI has the session open (a live inuse.<pid>.lock), the rename is refused and nothing is written.
    name: 'other-tools-copilot-rename',
    prompt: 'E2E other tools copilot rename',
    async run(ctx) {
      const yaml = renameYaml(ctx.s);
      const lock = path.join(path.dirname(yaml), `inuse.${process.pid}.lock`);
      const byPencil = 'Orename by pencil: part #2';
      const byMenu = 'Orename from the menu';
      const cardTitle = (side) => side.locator(`${cardSel(RENAME)} .title`).textContent().then(clean);
      const box = ctx.page.locator('.quick-input-widget');
      /** Types `name` into the Rename Session box and presses Enter. */
      const renameTo = async (name) => {
        await waitFor('the Rename Session box', async () => (await box.isVisible()) && ((await box.locator('.quick-input-title').first().innerText()) || '').includes('Rename Session'), 10_000);
        assert((await box.innerText()).includes('New name for this GitHub Copilot CLI session'), `the box reads ${await box.innerText()}`);
        await box.locator('.quick-input-box input').fill(name);
        await ctx.page.keyboard.press('Enter');
        await waitFor('the Rename Session box to close', async () => !(await box.isVisible()), 10_000);
      };
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:copilot orename', [RENAME]);
        assert((await cardTitle(side)) === RENAME_TITLE, `the card reads ${await cardTitle(side)}`);
        // From the transcript's pencil: the card and the tab take the new name.
        const frame = await open(ctx, side, RENAME, RENAME_TITLE);
        try {
          await frame.click('.topbar [data-cmd="rename"]');
          await renameTo(byPencil);
          await waitFor('the card to show the new name', async () => (await cardTitle(side)) === byPencil, 10_000);
          await waitFor('the tab to show the new name', async () => (await tabsWith(ctx.page, byPencil).count()) > 0, 10_000);
        } finally {
          await closeTab(ctx.page, byPencil).catch(() => closeTab(ctx.page, RENAME_TITLE));
        }
        let written = readFileSync(yaml, 'utf8');
        assert(/^name: "Orename by pencil: part #2"$/m.test(written) && /^user_named: true$/m.test(written), `workspace.yaml reads ${written}`);
        // From the card's menu, then a refresh: the name is read back from the file.
        await cardMenu(ctx, side, RENAME, 'Rename Session…');
        await renameTo(byMenu);
        await waitFor('the card to show the menu name', async () => (await cardTitle(side)) === byMenu, 10_000);
        await side.click('#refresh');
        await sleep(1_000);
        await expectCards(side, [RENAME], 'after a refresh');
        assert((await cardTitle(side)) === byMenu, `after a refresh the card reads ${await cardTitle(side)}`);
        // Open in Copilot CLI (this runner's process stands in for it): refused, with a reason, and the file untouched.
        written = readFileSync(yaml, 'utf8');
        writeFileSync(lock, '');
        try {
          await cardMenu(ctx, side, RENAME, 'Rename Session…');
          await renameTo('Orename never written');
          await waitFor('the refusal to show', async () => (await toastText(ctx)).includes('Copilot CLI has this session open'), 10_000);
          assert((await toastText(ctx)).includes('/rename'), `the refusal reads ${await toastText(ctx)}`);
          assert(readFileSync(yaml, 'utf8') === written, 'workspace.yaml changed while the session was open');
          assert((await cardTitle(side)) === byMenu, `the card reads ${await cardTitle(side)} after the refusal`);
        } finally {
          rmSync(lock, { force: true });
        }
      });
    },
  },
  {
    // SA-341: a Copilot CLI prompt's images as thumbnails, from the log's asset or the attachment's file, and the
    // placeholder for one whose file is gone.
    name: 'other-tools-copilot-prompt-images',
    prompt: 'E2E other tools copilot prompt images',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:copilot oimages', [IMAGES]);
        const frame = await open(ctx, side, IMAGES, IMAGES_TITLE);
        try {
          await waitFor('the conversation to show', async () => (await frame.$$('.msg.user')).length === 2);
          // The text alone, with no "[image]" placeholder beside it: the thumbnails take its place.
          const users = await text(frame, '.msg.user .bubble > .md');
          assert(users.join('|') === IMAGES_PROMPTS.join('|'), `the prompts read ${JSON.stringify(users)}`);
          /** Each thumbnail as the page shows it: its src once loaded, "" while not, "[image]" once it fell back. */
          const shown = async () =>
            frame.$$eval('.msg.user .prompt-images', (rows) =>
              rows.map((row) => [...row.children].map((el) => (el.matches('.prompt-image-missing') ? el.textContent : el.querySelector('img')?.getAttribute('src') || ''))),
            );
          const src = `data:image/png;base64,${IMAGES_PNG}`;
          const want = JSON.stringify([[src], [src, '[image]']]);
          try {
            await waitFor('the thumbnails to load', async () => JSON.stringify(await shown()) === want, 10_000);
          } catch (err) {
            throw new Error(`${err.message}. Showing: ${JSON.stringify(await shown()).replaceAll(IMAGES_PNG, '<png>')}`);
          }
          // A click opens the one read from its file full size; Escape closes it.
          await frame.locator('.msg.user .prompt-images').nth(1).locator('.prompt-image.loaded').click();
          await waitFor('the image full size', async () => (await frame.evaluate(() => document.querySelector('.image-overlay img')?.getAttribute('src'))) === src, 5_000);
          await frame.press('.image-overlay', 'Escape');
          await waitFor('Escape to close it', async () => (await frame.$$('.image-overlay')).length === 0, 5_000);
        } finally {
          await closeTab(ctx.page, IMAGES_TITLE);
        }
      });
    },
  },
  {
    // SA-340: a Copilot CLI session's tokens and estimated cost, from the AI credits its log records.
    name: 'other-tools-copilot-usage-header',
    prompt: 'E2E other tools copilot usage header',
    async run(ctx) {
      const usd = (v) => `$${v.toFixed(2)}`;
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:copilot ousage', [USAGE]);
        // The card's cost tag says it is an estimate.
        const tag = side.locator(`${cardSel(USAGE)} .tag`, { has: side.locator('.codicon-credit-card') });
        assert(clean(await tag.textContent()) === usd(USAGE_USD), `the card's cost reads ${await tag.textContent()}`);
        assert((await tag.getAttribute('data-tip')).startsWith('Estimated cost, from the AI credits Copilot CLI logged'), `the card's cost tag says ${await tag.getAttribute('data-tip')}`);
        const frame = await open(ctx, side, USAGE, USAGE_TITLE);
        try {
          await waitFor('the usage tiles to show', async () => (await frame.$$('.hero .stat')).length >= 3);
          const tiles = await frame.$$eval('.hero .stat', (els) =>
            els.map((e) => ({
              label: (e.querySelector('.stat-label')?.textContent || '').replace(/\s+/g, ' ').trim(),
              value: (e.querySelector('.stat-value')?.textContent || '').replace(/\s+/g, ' ').trim(),
              sub: (e.querySelector('.stat-sub')?.textContent || '').replace(/\s+/g, ' ').trim(),
            })),
          );
          const byLabel = Object.fromEntries(tiles.map((t) => [t.label, t]));
          assert(!byLabel['Cost at API prices'], 'the cost is labelled at Claude API prices');
          const cost = byLabel['Estimated cost'];
          assert(cost, `no Estimated cost tile: ${JSON.stringify(tiles)}`);
          assert(cost.value === usd(USAGE_USD), `the estimate reads ${cost.value}, not ${usd(USAGE_USD)}`);
          const credits = (USAGE_USD * 100).toFixed(2);
          const sub = `${credits} AI credits · 4 requests · 2 premium requests · ${usd(USAGE_SUB_USD)} subagents`;
          assert(cost.sub === sub, `under the estimate: "${cost.sub}", not "${sub}"`);
          assert(byLabel.Tokens?.value === '480k in · 8k out', `the Tokens tile reads ${byLabel.Tokens?.value}`);
          assert(byLabel.Context?.value === '160k / 168k', `the Context tile reads ${byLabel.Context?.value}`);
          assert(/30-minute cache/.test(byLabel['Prompt cache']?.sub ?? ''), `the cache tile reads ${byLabel['Prompt cache']?.sub}`);
          // The breakdown: Copilot's token types, and the note that this is not a bill.
          await frame.click('details.cost-breakdown summary');
          await waitFor('the breakdown to open', () => frame.$eval('details.cost-breakdown', (d) => d.open));
          const rows = await text(frame, 'details.cost-breakdown tbody td:first-child');
          assert(rows.join('|') === 'Input|Cache writes|Cache reads|Output', `the breakdown's rows read ${rows.join('|')}`);
          assert(clean(await frame.textContent('details.cost-breakdown tfoot')).endsWith(usd(USAGE_USD)), 'the breakdown total is not the estimate');
          const note = clean(await frame.textContent('details.cost-breakdown .note'));
          assert(note.includes('1 AI credit = $0.01') && note.includes('this is not your bill'), `the note reads ${note}`);
          // Each prompt's cost and time: the main agent's requests only.
          const chips = await text(frame, '.msg.user .turn-chip');
          const want = [`${usd(USAGE_TURN_USD[0])} · 15s`, `${usd(USAGE_TURN_USD[1])} · 41s`];
          assert(chips.join('|') === want.join('|'), `the prompts' chips read ${chips.join('|')}, not ${want.join('|')}`);
          const tip = await frame.getAttribute('.msg.user .turn-chip', 'data-tip');
          assert(tip.includes('Subagents not included') && tip.includes('Estimated from the AI credits Copilot CLI logged'), `the chip's tooltip reads ${tip}`);
          // No keep-warm: that refreshes Claude Code's cache only.
          assert(!(await has(frame, '[data-keep-warm]')), 'the cache tile offers keep-warm');
        } finally {
          await closeTab(ctx.page, USAGE_TITLE);
        }
      });
    },
  },
  {
    // SA-343: a Copilot CLI session's subagent runs as cards, as Claude Code's are: the run's prompt and messages off
    // the main conversation, its reply on its card, and a run with no end shown running while Copilot CLI has the
    // session open (a live inuse.<pid>.lock, this runner's process standing in for it).
    name: 'other-tools-copilot-subagent-card',
    prompt: 'E2E other tools copilot subagent card',
    async run(ctx) {
      const log = subagentsLog(ctx.s);
      const original = readFileSync(log, 'utf8');
      const lock = path.join(path.dirname(log), `inuse.${process.pid}.lock`);
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:copilot osubagents', [SUBAGENTS]);
        // The card counts the session's own two prompts, not the subagents' briefs.
        assert(clean(await side.locator(`${cardSel(SUBAGENTS)} .tag[data-tip$="prompts"]`).textContent()) === '2', 'the card does not count 2 prompts');
        const frame = await open(ctx, side, SUBAGENTS, SUBAGENTS_TITLE);
        try {
          await waitFor('the two subagent cards', async () => (await frame.$$('.msg.subagent')).length === 2);
          const users = await text(frame, '.msg.user .bubble');
          assert(users.join('|') === SUBAGENTS_PROMPTS.join('|'), `the prompts read ${JSON.stringify(users)}`);
          // The subagents' own tool calls and messages are on their runs, not in the main conversation.
          const tools = await text(frame, '.msg.assistant details.tool .tool-name');
          assert(tools.join(',') === 'task,task', `the main conversation's tool calls read ${tools.join(',')}`);
          const replies = (await text(frame, '.msg.assistant')).join(' ');
          assert(!replies.includes('Osubagents searching now.'), "a subagent's message shows as the main agent's");
          const cards = await frame.$$eval('.msg.subagent', (els) =>
            els.map((el) => ({
              name: el.querySelector('.msg-meta strong')?.textContent?.trim(),
              pill: !!el.querySelector('.msg-meta .subagent-pill'),
              model: el.querySelector('.msg-meta .subagent-model')?.textContent?.trim() ?? '',
              open: el.querySelector('.subagent-open')?.textContent?.trim() ?? '',
              desc: el.querySelector('.subagent-desc')?.textContent?.trim(),
              prompt: el.querySelector('.subagent-prompt .md')?.textContent?.trim(),
              reply: (el.querySelector('.subagent-reply .md') ?? el.querySelector('.subagent-reply'))?.textContent?.replace(/\s+/g, ' ').trim(),
            })),
          );
          const [done, unfinished] = cards;
          assert(done.name === 'explore' && done.pill && done.desc === 'Find the line reader', `the first card: ${JSON.stringify(done)}`);
          assert(done.prompt === SUB_PROMPT && done.reply === SUB_REPLY, `the first card's prompt and reply: ${JSON.stringify(done)}`);
          assert(done.open === 'Open run', `the first card has no Open run: ${JSON.stringify(done)}`);
          assert(/Haiku/.test(done.model), `the first card's model chip reads "${done.model}"`);
          // A built-in agent is "Subagent", as in Claude Code's sessions; with no process it has no reply yet.
          assert(unfinished.name === 'Subagent' && unfinished.reply === 'No reply recorded.', `the second card: ${JSON.stringify(unfinished)}`);
          // Copilot CLI opens the session: the run with no end is running, at its latest step.
          writeFileSync(lock, '');
          appendFileSync(log, JSON.stringify({ type: 'e2e.touch', data: {}, id: 'os-touch-1', timestamp: new Date().toISOString() }) + '\n');
          await waitFor(
            'the second card to say it runs',
            async () => {
              const last = await frame.$$eval('.msg.subagent', (els) => els.at(-1)?.querySelector('.subagent-reply.running')?.textContent?.replace(/\s+/g, ' ').trim() ?? '');
              return last === 'Running · bash: npm run build';
            },
            10_000,
          );
          assert(await has(frame, '.msg.subagent .subagent-pill.running'), 'the running card has no running pill');
          // Nothing here can stop a Copilot CLI subagent: no Stop on the card.
          assert(!(await has(frame, '.msg.subagent .subagent-stop, .msg.subagent [data-cmd="stopSubagent"]')), 'the card offers a Stop');
        } finally {
          rmSync(lock, { force: true });
          writeFileSync(log, original);
          await closeTab(ctx.page, SUBAGENTS_TITLE);
        }
      });
    },
  },
  {
    // SA-386: a message another agent wrote into a Copilot CLI session is its own row, from that agent, marked "agent
    // message", and not a prompt: the card counts it apart, and the conversation's prompts leave it out.
    name: 'other-tools-copilot-agent-message',
    prompt: 'E2E other tools copilot agent message',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:copilot oagentmsg', [AGENTMSG]);
        const tag = side.locator(`${cardSel(AGENTMSG)} .tag`, { has: side.locator('.codicon-comment') });
        // tooltip.js moves a title to data-tip.
        const tip = (await tag.getAttribute('data-tip')) ?? (await tag.getAttribute('title'));
        assert(clean(await tag.textContent()) === '4', `the card's message count reads ${await tag.textContent()}`);
        assert(tip === '2 prompts, 2 messages from other agents', `the card's message count says ${tip}`);
        const frame = await open(ctx, side, AGENTMSG, AGENTMSG_TITLE);
        try {
          await waitFor('the two agent messages', async () => (await frame.$$('.msg.peer')).length === 2);
          const peers = await frame.$$eval('.msg.peer', (els) =>
            els.map((el) => ({
              from: el.querySelector('.msg-meta strong')?.textContent?.trim(),
              pill: el.querySelector('.msg-meta .pill')?.textContent?.trim(),
              text: el.querySelector('.peer-card')?.textContent?.replace(/\s+/g, ' ').trim(),
            })),
          );
          const want = [
            { from: 'scout', pill: 'agent message', text: AGENTMSG_FROM_RUN },
            { from: 'Another agent', pill: 'agent message', text: AGENTMSG_FROM_OTHER },
          ];
          assert(JSON.stringify(peers) === JSON.stringify(want), `the agent messages read ${JSON.stringify(peers)}`);
          // The prompts are the two typed ones: neither agent message, nor the run's brief, which is on its card.
          const users = await text(frame, '.msg.user .bubble');
          assert(users.join('|') === AGENTMSG_PROMPTS.join('|'), `the prompts read ${JSON.stringify(users)}`);
          const card = clean(await frame.textContent('.msg.subagent .subagent-prompt'));
          assert(card.includes('Walk each row and count the trees.'), `the run's card shows ${card}`);
        } finally {
          await closeTab(ctx.page, AGENTMSG_TITLE);
        }
      });
    },
  },
  {
    // SA-343: a Copilot CLI subagent's run opens in a tab of its own, from its card's Open run and from its row in
    // Session details: its prompt, its tool calls and its reply, read from the session's own log. Its message box is off,
    // with the reason, since nothing can reach a Copilot CLI subagent; Back to session returns.
    name: 'other-tools-copilot-subagent-open-run',
    prompt: 'E2E other tools copilot subagent open run',
    async run(ctx) {
      const runFrame = (id) => frameWith(ctx.page, `body.subagent-run[data-session$="#${id}"]`, `the run ${id}`);
      const reason = (frame) => frame.$eval('#run-message-reason', (el) => (el.hidden ? '' : el.textContent.replace(/\s+/g, ' ').trim()));
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:copilot osubagents', [SUBAGENTS]);
        let frame = await open(ctx, side, SUBAGENTS, SUBAGENTS_TITLE);
        try {
          await waitFor('the subagent cards', async () => (await frame.$$('.msg.subagent')).length === 2);
          await frame.click(`.msg.subagent .subagent-open[data-arg="${SUB_DONE}"]`);
          let run = await runFrame(SUB_DONE);
          const conversation = clean(await run.innerText('.conversation'));
          for (const want of [SUB_PROMPT, 'Osubagents searching now.', SUB_REPLY]) assert(conversation.includes(want), `the run does not show "${want}": ${conversation}`);
          assert((await text(run, 'details.tool .tool-name')).join(',') === 'grep', `the run's tool calls read ${(await text(run, 'details.tool .tool-name')).join(',')}`);
          assert(clean(await run.textContent('.hero .chips .chip.agent')) === 'explore', 'the run header does not name its agent type');
          assert(await run.$eval('#run-message-input', (el) => el.disabled), "the finished run's box takes a message");
          assert(/has finished/.test(await reason(run)), `the finished run's box says: ${await reason(run)}`);
          await run.click('.topbar [data-cmd="openParent"]');
          frame = await transcriptOf(ctx, SUBAGENTS, SUBAGENTS_TITLE);
          // Session details lists both runs; the second's row opens its run.
          if (!(await frame.$eval('body', (b) => b.classList.contains('side-open')))) await frame.click('#side-toggle');
          await waitFor('the details panel', async () => frame.isVisible('#side-body'));
          const rows = await text(frame, '#side-body details[data-section="agents"] .subagent-row .side-main');
          assert(rows.join('|') === 'Find the line reader|Watch the build', `the Subagents rows read ${rows.join('|')}`);
          const sub = await text(frame, '#side-body details[data-section="agents"] .subagent-row .side-sub');
          assert(sub[0].startsWith('explore · 1 tool use · ') && sub[0].endsWith(' out'), `the first row's counts read ${sub[0]}`);
          await frame.click(`#side-body details[data-section="agents"] [data-agent="${SUB_OPEN}"]`);
          run = await runFrame(SUB_OPEN);
          assert(clean(await run.innerText('.conversation')).includes(SUB_OPEN_PROMPT), "the second run does not show its prompt");
          assert((await text(run, 'details.tool .tool-name')).join(',') === 'bash', 'the second run does not show its command');
          assert(/can't be sent a message from here/.test(await reason(run)), `the unfinished run's box says: ${await reason(run)}`);
          const stop = await run.$eval('#run-stop', (el) => ({ off: el.getAttribute('aria-disabled'), why: el.dataset.blocked }));
          assert(stop.off === 'true' && /can't be stopped on its own/.test(stop.why), `the run's Stop: ${JSON.stringify(stop)}`);
        } finally {
          await closeTab(ctx.page, 'Subagent: Watch the build').catch(() => undefined);
          await closeTab(ctx.page, 'explore: Find the line reader').catch(() => undefined);
          await closeTab(ctx.page, SUBAGENTS_TITLE).catch(() => undefined);
        }
      });
    },
  },
  {
    // SA-389: a Copilot CLI session's to-dos, which Copilot CLI keeps in the session's session.db, show in Session
    // details' To-dos with their four states (Blocked as well), and follow the database when the log changes.
    name: 'other-tools-copilot-todos',
    prompt: 'E2E other tools copilot todos',
    async run(ctx) {
      const log = todosLog(ctx.s);
      const original = readFileSync(log, 'utf8');
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:copilot otodos', [TODOS]);
        const frame = await open(ctx, side, TODOS, TODOS_TITLE);
        try {
          if (!(await frame.$eval('body', (b) => b.classList.contains('side-open')))) await frame.click('#side-toggle');
          await waitFor('the details panel', async () => frame.isVisible('#side-body'));
          const section = '#side-body details[data-section="todos"]';
          const read = () =>
            frame.evaluate((sel) => {
              const s = document.querySelector(sel);
              if (!s) return undefined;
              return {
                head: (s.querySelector('summary')?.textContent || '').replace(/\s+/g, ' ').trim(),
                groups: [...s.querySelectorAll('.side-group-head')].map((h) => h.textContent),
                rows: [...s.querySelectorAll('.side-row.todo')].map((r) => {
                  const state = ['done', 'active', 'pending', 'blocked'].find((c) => r.classList.contains(c));
                  return `${state}:${r.querySelector('.codicon')?.getAttribute('title') || r.querySelector('.codicon')?.getAttribute('data-tip')}:${r.querySelector('.side-main')?.textContent}`;
                }),
              };
            }, section);
          let w;
          await waitFor('the To-dos section', async () => !!(w = await read()), 10_000).catch((e) => {
            throw new Error(`${e.message}: ${JSON.stringify(w)}`);
          });
          assert(/1 of 4 done/.test(w.head), `the To-dos head reads "${w.head}"`);
          // The one in progress first, under In progress; the rest, Blocked among them, under Others.
          const want = [
            'active:In progress:Otodos draft the lines',
            'done:Done:Otodos pick a topic',
            'blocked:Blocked:Otodos polish the wording',
            'pending:Not started:Otodos read it aloud',
          ];
          assert(JSON.stringify(w.rows) === JSON.stringify(want), `the to-do rows read ${JSON.stringify(w.rows)}`);
          assert(JSON.stringify(w.groups) === '["In progress1","Others3"]', `the groups read ${JSON.stringify(w.groups)}`);
          const blockedIcon = await frame.$eval(`${section} .side-row.todo.blocked .codicon`, (el) => [...el.classList].includes('codicon-circle-slash'));
          assert(blockedIcon, 'the blocked to-do has no circle-slash icon');
          // Copilot CLI marks two done and logs its sql call: the list follows the database.
          writeTodosDb(ctx.s, TODO_ROWS.map(([id, title, status]) => [id, title, id === 'draft-lines' || id === 'polish' ? 'done' : status]));
          appendFileSync(log, JSON.stringify({ type: 'tool.execution_complete', data: { toolCallId: 'call_sql_2', success: true, result: { content: '2 row(s) updated.' } }, id: 'od-touch-1', timestamp: new Date().toISOString() }) + '\n');
          await waitFor('the list to follow the database', async () => /3 of 4 done/.test((w = await read())?.head ?? ''), 10_000).catch((e) => {
            throw new Error(`${e.message}: ${JSON.stringify(w)}`);
          });
          assert(!w.rows.some((r) => r.startsWith('blocked:')), `a to-do is still blocked: ${JSON.stringify(w.rows)}`);
        } finally {
          writeFileSync(log, original);
          writeTodosDb(ctx.s, TODO_ROWS);
          await closeTab(ctx.page, TODOS_TITLE).catch(() => undefined);
        }
      });
    },
  },
  {
    name: 'other-tools-copilot-mcp-servers',
    prompt: 'E2E other tools copilot mcp servers',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:copilot omcp', [MCP]);
        const frame = await open(ctx, side, MCP, MCP_TITLE);
        try {
          if (!(await frame.$eval('body', (b) => b.classList.contains('side-open')))) await frame.click('#side-toggle');
          await waitFor('the details panel', async () => frame.isVisible('#side-body'));
          const read = () =>
            frame.evaluate(() => {
              const s = document.querySelector('#side-body details[data-section="mcp"]');
              return s && [...s.querySelectorAll('.side-row')].map((r) => (r.textContent || '').replace(/\s+/g, ' ').trim());
            });
          let rows;
          await waitFor('the MCP servers section', async () => !!(rows = await read()), 10_000);
          // The most called first, each by its own name: neither split at a hyphen nor with its underscore made a space.
          assert(JSON.stringify(rows) === '["team-docs-server×2","my_wiki"]', `the MCP server rows read ${JSON.stringify(rows)}`);
          assert(await frame.isVisible('#side-body details[data-section="mcp"] .side-row'), 'the MCP servers section is there but its rows are not shown');
        } finally {
          await closeTab(ctx.page, MCP_TITLE).catch(() => undefined);
        }
      });
    },
  },
  {
    name: 'other-tools-vscode-chat-transcript',
    prompt: 'E2E other tools chat transcript',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:chat otools', [VSCHAT]);
        const frame = await open(ctx, side, VSCHAT, VSCHAT_TITLE);
        try {
          await waitFor('the conversation to show', async () => (await frame.$$('.msg')).length >= 4);
          const users = await text(frame, '.msg.user .bubble');
          assert(users.join('|').includes('Explain the login flow in') && users.some((u) => u.includes('auth.ts')) && users.some((u) => u.includes('Thanks, that covers it')), `the prompts read ${JSON.stringify(users)}`);
          const replies = (await text(frame, '.msg.assistant .md, .msg.assistant .bubble')).join(' ');
          for (const want of ['The login flow starts in', `${VSCHAT_WORD} sends the person on.`, 'It ends at the router.', 'You are welcome.']) {
            assert(replies.includes(want), `the replies do not include "${want}": ${replies}`);
          }
          // The file the reply points at reads as code, in the middle of the sentence.
          assert((await text(frame, '.msg.assistant code')).includes('auth.ts'), 'the file reference is not shown as code');
          const tools = await text(frame, 'details.tool .tool-name');
          assert(tools.length === 1 && /readFile/.test(tools[0]), `the tool calls read ${tools.join(',')}`);
          assert((await text(frame, 'details.tool .tool-hint'))[0].includes('Read auth.ts'), 'the tool call does not show what it read');
          await frame.click('details.tool summary');
          await waitFor('the tool call to open', () => frame.$eval('details.tool', (d) => d.open));
          assert((await text(frame, 'details.tool .tool-body'))[0].includes('export function login() {}'), 'the tool call does not show its output');
          // Open in Chat is this tool's Resume.
          assert((await frame.textContent('[data-cmd="resume"] span')).trim() === 'Open in Chat', 'Resume is not worded Open in Chat');
          const continueTip = await frame.getAttribute('[data-cmd="continueInNewSession"]', 'data-tip');
          assert(continueTip === CHAT_HERE_CONTINUE_TIP, `Continue does not say it opens a Chat here tab: "${continueTip}"`);
          for (const cmd of ['rename', 'openInClaudeCode']) assert(!(await has(frame, `[data-cmd="${cmd}"]`)), `the page offers ${cmd}`);
        } finally {
          await closeTab(ctx.page, VSCHAT_TITLE);
        }
      });
    },
  },
  {
    name: 'other-tools-search',
    prompt: 'E2E other tools search',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        // A word only in a reply finds the conversation, and the card shows where it matched.
        await searchShows(side, COPILOT_WORD, [COPILOT]);
        const found = side.locator(`${cardSel(COPILOT)} .excerpt.transcript-match`);
        await found.waitFor({ timeout: 10_000 });
        assert((await found.locator('mark').textContent()).toLowerCase() === COPILOT_WORD, 'the matching word is not highlighted in the Copilot CLI card');
        await searchShows(side, VSCHAT_WORD, [VSCHAT]);
        const chatFound = side.locator(`${cardSel(VSCHAT)} .excerpt.transcript-match`);
        await chatFound.waitFor({ timeout: 10_000 });
        assert((await chatFound.locator('mark').textContent()).toLowerCase() === VSCHAT_WORD, 'the matching word is not highlighted in the VS Code Chat card');
        // A word in a prompt, the way both tools' prompts are searched, and the source: filter for each tool.
        await searchShows(side, '"bounce the visitor"', [COPILOT]);
        await searchShows(side, 'otools', [COPILOT, VSCHAT]);
        await searchShows(side, 'source:copilot otools', [COPILOT]);
        await searchShows(side, 'source:chat otools', [VSCHAT]);
        await searchShows(side, '-source:chat otools', [COPILOT]);
        // Searched from the transcript's side too: the word is marked in the open conversation.
        await searchShows(side, VSCHAT_WORD, [VSCHAT]);
        const frame = await open(ctx, side, VSCHAT, VSCHAT_TITLE);
        try {
          await waitFor('the match to be marked in the chat', async () => (await text(frame, 'mark.hit')).some((m) => m.toLowerCase() === VSCHAT_WORD), 15_000);
        } finally {
          await closeTab(ctx.page, VSCHAT_TITLE);
        }
      });
    },
  },
  {
    name: 'other-tools-copilot-resume',
    prompt: 'E2E other tools copilot resume',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:copilot otools', [COPILOT]);
        await cardMenu(ctx, side, COPILOT, 'Resume Session');
        // The terminal runs the Copilot command with this session's id and nothing that starts a new session.
        const call = await waitEvent_(ctx, COPILOT, 'terminal-resume');
        assert(JSON.stringify(call.argv) === JSON.stringify(['--resume', COPILOT]), `the terminal ran ${JSON.stringify(call.argv)}, not --resume ${COPILOT}`);
        assert(events(ctx.s, COPILOT).filter((e) => e.event === 'terminal-resume').length === 1, 'Resume ran the command more than once');
      });
    },
  },
  {
    name: 'other-tools-copilot-continue',
    prompt: 'E2E other tools copilot continue',
    async run(ctx) {
      // With continueInNewSessionTarget sameTool, the one-click continues a Copilot CLI session in the Copilot CLI (by
      // default it goes to Chat here, which the resume area covers).
      await withSetting(ctx, 'continueInNewSessionTarget', 'sameTool', () => withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:copilot otools', [COPILOT]);
        const before = events(ctx.s).filter((e) => e.event === 'terminal-resume').length;
        await cardMenu(ctx, side, COPILOT, 'Continue in New Session');
        const call = await waitFor(
          'the terminal to start a new Copilot session',
          () => events(ctx.s).filter((e) => e.event === 'terminal-resume').slice(before).find((e) => e.argv.includes(`Continued: ${COPILOT_TITLE}`)),
          20_000,
        );
        // A new session (no --resume) named after this one, whose first prompt points at a handoff file.
        const shown = JSON.stringify(call.argv);
        assert(!call.argv.includes('--resume'), `Continue resumed the session instead of starting a new one: ${shown}`);
        const at = call.argv.indexOf('--name');
        assert(at >= 0 && call.argv[at + 1] === `Continued: ${COPILOT_TITLE}`, `the new session is not named after this one: ${shown}`);
        const file = call.argv.map((a) => /handoff in (\S+\.md):/.exec(a)?.[1]).find(Boolean);
        assert(file, `the prompt does not point at a handoff file: ${shown}`);
        const handoff = readFileSync(file, 'utf8');
        for (const want of [FIRST_PROMPT, SECOND_PROMPT]) assert(handoff.includes(want), `the handoff does not carry the prompt "${want}"`);
        assert(call.argv.includes('--add-dir'), 'the new session is not given access to the handoff folder');
      }));
    },
  },
  {
    // SA-431: with the agent vault server on, the new Copilot CLI session gets it first, and the id it will have
    // (`--session-id`), so Session details can name the server.
    name: 'vault-server-copilot-continue',
    prompt: 'E2E other tools copilot continue with the vault server',
    async run(ctx) {
      await withAgentVault(ctx, (dir) =>
        withSetting(ctx, 'continueInNewSessionTarget', 'sameTool', () => withEveryTool(ctx, async (side) => {
          await searchShows(side, 'source:copilot otools', [COPILOT]);
          const before = events(ctx.s).filter((e) => e.event === 'terminal-resume').length;
          await cardMenu(ctx, side, COPILOT, 'Continue in New Session');
          const call = await waitFor(
            'the terminal to start a new Copilot session',
            () => events(ctx.s).filter((e) => e.event === 'terminal-resume').slice(before).find((e) => e.argv.includes(`Continued: ${COPILOT_TITLE}`)),
            20_000,
          );
          const shown = JSON.stringify(call.argv);
          assert(call.argv[0] === '--additional-mcp-config' && /^@.*agent-vault-[0-9a-f]{12}\.json$/.test(call.argv[1] ?? ''), `the terminal ran ${shown}`);
          assert(call.argv[2] === '--session-id' && /^[0-9a-f-]{36}$/.test(call.argv[3] ?? ''), `the new session was not given its id: ${shown}`);
          assert(!call.argv.includes('--resume'), `Continue resumed the session instead of starting a new one: ${shown}`);
          assertVaultEntry(call.mcpConfig, dir, 'Continue in New Session in Copilot CLI');
          assertVaultRules(ctx, call.instructionsDirs, 'Continue in New Session in Copilot CLI');
        })),
      );
    },
  },
  {
    name: 'other-tools-vscode-chat-open',
    prompt: 'E2E other tools chat open',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'source:chat otools', [VSCHAT]);
        // The hover button: VS Code opens a chat only in the window of its own folder, and this window is not it, so the
        // extension says so and offers the folder and the transcript.
        await clickCardAction(side, cardSel(VSCHAT), 'resume');
        const buttons = ctx.page.locator('.notification-toast .monaco-button');
        await waitFor('the notice that the chat belongs to another folder', async () => /belongs to .*otools-chat/s.test(await toastText(ctx)), 10_000);
        const labels = (await buttons.allTextContents()).map((t) => t.trim());
        assert(labels.includes('Open Folder in New Window') && labels.includes('Read Transcript'), `the notice offers ${labels.join(', ')}`);
        // Read Transcript opens the conversation.
        await ctx.page.locator('.notification-toast .monaco-button', { hasText: 'Read Transcript' }).first().click();
        const frame = await transcriptOf(ctx, VSCHAT, VSCHAT_TITLE);
        try {
          // The transcript's own Open in Chat does the same.
          await frame.click('[data-cmd="resume"]');
          await waitFor('the notice again, from the transcript', async () => /belongs to .*otools-chat/s.test(await toastText(ctx)), 10_000);
          await ctx.page.locator('.notification-toast .monaco-button', { hasText: 'Read Transcript' }).first().click();
          // No terminal was started for it: a chat has no command line.
          await sleep(1_000);
          assert(!events(ctx.s, VSCHAT).some((e) => !isExtensionTrace(e)), 'a terminal was started for a VS Code chat');
        } finally {
          await closeTab(ctx.page, VSCHAT_TITLE);
        }
      });
    },
  },
  {
    // SA-719: a chat works in this window's folder, so a message for a session of another folder waits in its box, and
    // the transcript stays open with it too, though closeTranscriptOnResume is on (off in the sandbox).
    name: 'other-tools-vscode-chat-other-folder',
    prompt: 'E2E other tools send to VS Code Chat from another folder',
    async run(ctx) {
      await withVsCodeChat(ctx, () =>
        withEveryTool(ctx, async (side) => {
          await searchShows(side, 'source:chat otools', [VSCHAT]);
          // Send, from the transcript's message box: VS Code Chat is where it goes unless another tool is picked.
          const frame = await open(ctx, side, VSCHAT, VSCHAT_TITLE);
          const message = 'Ofolder now rename the guard.';
          await setSetting(ctx, 'claudeSessions.closeTranscriptOnResume', true);
          try {
            assert((await frame.textContent('#composer-status')).includes("unless the session's folder isn't open in this window"), 'the line under the box does not say when a message stays unsent');
            await frame.fill('#composer-input', message);
            await frame.press('#composer-input', 'Enter');
            await waitFor('the notice that the message was not sent', async () => /Your message was not sent\. It is in a new chat's message box, and still in the transcript's too\. .*otools-chat, which isn't open in this window/s.test(await toastText(ctx)), 20_000);
            await heldInChat(ctx, (box) => box.trimEnd().endsWith(message) && /That session ran in .*otools-chat/.test(box));
            assert((await tabsWith(ctx.page, VSCHAT_TITLE).count()) === 1, 'the transcript tab closed with a message left unsent');
            const kept = await frame.inputValue('#composer-input');
            assert(kept === message, `the transcript's box does not hold the message left unsent, but: ${kept}`);
          } finally {
            await setSetting(ctx, 'claudeSessions.closeTranscriptOnResume', false);
            await closeTab(ctx.page, VSCHAT_TITLE);
          }
          // Continue in New Session, from the card's menu, which never sends: the same box, with its own notice.
          await withSetting(ctx, 'continueInNewSessionTarget', 'sameTool', async () => {
            await cardMenu(ctx, side, VSCHAT, 'Continue in New Session');
            await waitFor('the notice that the handoff is in a new chat', async () => /The handoff is in a new chat's message box\. .*otools-chat, which isn't open/s.test(await toastText(ctx)), 20_000);
            await heldInChat(ctx, (box) => box.trimEnd().endsWith('then wait for my instruction.') && !box.includes(message));
          });
        }),
      );
    },
  },
  {
    name: 'other-tools-chat-here-offered',
    prompt: 'E2E other tools chat here',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        await searchShows(side, 'otools', [COPILOT, VSCHAT]);
        const targets = async (frame) => {
          await frame.click('#composer-more');
          await frame.waitForSelector('#composer-menu:not([hidden])');
          const ids = await frame.$$eval('#composer-menu [data-target]', (els) => els.map((e) => e.dataset.target));
          const same = await frame.$eval('#composer-menu [data-mode="same"]', (e) => !e.disabled);
          const checked = await frame.$eval('#composer-menu [data-target][aria-checked="true"]', (e) => e.dataset.target);
          await frame.click('#composer-more');
          return { ids, same, checked };
        };
        // A Copilot CLI session offers Chat here, first and chosen, beside the tools it can be continued in, including a new Chat here session.
        let frame = await open(ctx, side, COPILOT, COPILOT_TITLE);
        try {
          const cli = await targets(frame);
          assert(cli.ids.join() === 'here,copilot-cli,claude,claude-chat,chat-here,vscode-chat', `a Copilot CLI session offers ${cli.ids.join()}`);
          assert(cli.checked === 'here' && cli.same, 'Chat here is not the default for a Copilot CLI session');
          assert(await has(frame, '#chat-bar'), 'the Copilot CLI transcript has no chat bar to show');
        } finally {
          await closeTab(ctx.page, COPILOT_TITLE);
        }
        // A VS Code Chat session does not: it can reopen in Chat, but cannot take a message from here.
        frame = await open(ctx, side, VSCHAT, VSCHAT_TITLE);
        try {
          const chat = await targets(frame);
          assert(!chat.ids.includes('here'), 'a VS Code Chat session offers Chat here');
          assert(chat.ids[0] === 'vscode-chat' && chat.checked === 'vscode-chat', `a VS Code Chat session offers ${chat.ids.join()}, starting with ${chat.checked}`);
          assert(!chat.same, 'a VS Code Chat session offers to send to the same session, which Chat cannot take');
          assert(!(await has(frame, '#chat-bar')), 'the VS Code Chat transcript has a chat bar');
        } finally {
          await closeTab(ctx.page, VSCHAT_TITLE);
        }
      });
    },
  },
  {
    name: 'other-tools-copy-and-reveal-log',
    prompt: 'E2E other tools copy and reveal the log',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        await onlyMine(side);
        // Earlier scenarios resume this same session on purpose, so only look at what happens from here.
        const started = events(ctx.s, COPILOT).length;
        // A VS Code chat has a log but no command to resume it with.
        const chatMenu = await menuTitles(ctx, side, VSCHAT);
        await ctx.page.keyboard.press('Escape');
        assert(chatMenu.includes('Copy Log Path') && chatMenu.includes('Reveal Log in File Explorer'), `the VS Code Chat menu: ${chatMenu.join(' | ')}`);
        assert(!chatMenu.includes('Copy Resume Command'), 'the VS Code Chat menu offers Copy Resume Command');
        // A Copilot CLI session, from its card's menu: the resume command, its events.jsonl, and the reveal.
        const log = logPath(ctx.s, COPILOT, 'copilot-cli');
        const resume = await copied(ctx, () => cardMenu(ctx, side, COPILOT, 'Copy Resume Command'), 'the resume command');
        assert(resume.endsWith(` --resume ${COPILOT}`) && resume.startsWith('cd "'), `copied ${JSON.stringify(resume)}`);
        const file = await copied(ctx, () => cardMenu(ctx, side, COPILOT, 'Copy Log Path'), 'the log path');
        assert(file === log, `copied ${JSON.stringify(file)}, not the log ${log}`);
        let before = events(ctx.s).length;
        await cardMenu(ctx, side, COPILOT, 'Reveal Log in File Explorer');
        let shown = await waitFor('Reveal Log to show the log', () => events(ctx.s).slice(before).find((e) => e.event === 'reveal-log'), 10_000);
        assert(shown.file === log, `revealed ${shown.file}, not ${log}`);
        // The same three from its transcript's ⌄ menu.
        const frame = await open(ctx, side, COPILOT, COPILOT_TITLE);
        try {
          const TOOL = 'Continue in New Session: tool';
          const chevron = async (label) => {
            await frame.click('.topbar [data-cmd="continueInNewSessionWithModel"]');
            const row = ctx.page.locator('.quick-input-list .monaco-list-row').filter({ has: ctx.page.locator('.label-name', { hasText: new RegExp(`^\\s*${label}\\s*$`) }) }).first();
            await row.waitFor({ state: 'visible', timeout: 10_000 });
            assert(((await ctx.page.locator('.quick-input-title').first().innerText()) || '').includes(TOOL), 'the ⌄ menu is not the tool picker');
            await row.click();
            await waitFor('the ⌄ menu to close', async () => !(await ctx.page.locator('.quick-input-widget').isVisible()), 10_000);
          };
          assert((await copied(ctx, () => chevron('Copy resume command'), 'the resume command')).endsWith(` --resume ${COPILOT}`), 'the ⌄ menu copied another resume command');
          assert((await copied(ctx, () => chevron('Copy log path'), 'the log path')) === log, 'the ⌄ menu copied another log path');
          before = events(ctx.s).length;
          await chevron('Reveal log in file explorer');
          shown = await waitFor('Reveal log to show the log', () => events(ctx.s).slice(before).find((e) => e.event === 'reveal-log'), 10_000);
          assert(shown.file === log, `revealed ${shown.file}, not ${log}`);
        } finally {
          await closeTab(ctx.page, COPILOT_TITLE);
        }
        assert(!events(ctx.s, COPILOT).slice(started).some((e) => e.event === 'terminal-resume' || e.event === 'start'), 'something was started for the session');
      });
    },
  },
  {
    name: 'other-tools-quote-in-reply-offered',
    prompt: 'E2E other tools quote in reply',
    async run(ctx) {
      await withEveryTool(ctx, async (side) => {
        await onlyMine(side);
        // A Copilot CLI session has Chat here: a selected reply offers Quote in reply, which fills the box.
        let frame = await open(ctx, side, COPILOT, COPILOT_TITLE);
        try {
          await selectText(frame, '.conversation .msg.assistant .md', 'Done, the guard now runs once.');
          await waitFor('Quote in reply to show', () => frame.$eval('#quote-reply', (b) => !b.hidden), 5_000);
          // Hovered, the button stays opaque: the text behind it must not show through the label.
          await frame.hover('#quote-reply');
          const bg = await frame.$eval('#quote-reply', (b) => getComputedStyle(b).backgroundColor);
          // rgb(...) is opaque; a see-through colour is rgba(..., a) or color(srgb ... / a).
          assert(/^rgb\(/.test(bg) || /(,|\/)\s*(1|100%)\s*\)$/.test(bg), `Quote in reply is see-through on hover (${bg})`);
          await frame.click('#quote-reply');
          await waitFor('the quote to reach the box', async () => (await frame.inputValue('#composer-input')) === '> Done, the guard now runs once.\n\n', 5_000);
          await frame.fill('#composer-input', '');
        } finally {
          await closeTab(ctx.page, COPILOT_TITLE);
        }
        // A VS Code chat has no Chat here box, so nothing is offered.
        frame = await open(ctx, side, VSCHAT, VSCHAT_TITLE);
        try {
          await selectText(frame, '.conversation .msg.assistant .md', 'You are welcome.');
          await sleep(500);
          assert(!(await has(frame, '#quote-reply')), 'a VS Code Chat transcript offers Quote in reply');
        } finally {
          await closeTab(ctx.page, VSCHAT_TITLE);
        }
      });
    },
  },
];

function waitEvent_(ctx, id, name) {
  return waitFor(`the stub to record "${name}" for ${id}`, () => events(ctx.s, id).find((e) => e.event === name), 20_000);
}

export default { name: 'other-tools', seed, scenarios };
