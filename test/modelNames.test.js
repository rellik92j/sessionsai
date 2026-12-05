const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// Each test file runs in its own process, so require.cache holds only what these requires pulled in.
const loaded = (name) => Object.keys(require.cache).some((k) => path.basename(k, '.js') === name && k.includes(`${path.sep}out${path.sep}`));

test('requiring subagentProgress loads neither chatView nor claudeChat', () => {
  require('../out/subagentProgress');
  assert.ok(loaded('subagentProgress'));
  assert.ok(loaded('modelNames'));
  assert.ok(!loaded('chatView'), 'chatView was loaded');
  assert.ok(!loaded('claudeChat'), 'claudeChat was loaded');
});

test('modelNames is still reachable from chatView and claudeChat', () => {
  const names = require('../out/modelNames');
  assert.equal(require('../out/chatView').shortModelName, names.shortModelName);
  assert.equal(require('../out/claudeChat').CHAT_MODELS, names.CHAT_MODELS);
});
