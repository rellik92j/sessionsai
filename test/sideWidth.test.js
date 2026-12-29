// Session details can be dragged wider (SA-292). Dragging, the keys, the limits in a narrower tab and the setting
// reaching other tabs are covered by the e2e scenario `transcript-details-resize`; activationTranscript.test.js covers the
// setting's writes. This covers the width the setting can hold, and guards the handle's place in the sources.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const { readFileSync } = require('node:fs');
const path = require('path');

/** out/transcriptPanel.js, loaded against a stand-in for the vscode module that it only needs at load time. */
function loadPanel() {
  const stub = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? stub : originalLoad.call(this, request, ...rest);
  };
  try {
    return require(path.join(__dirname, '..', 'out', 'transcriptPanel.js'));
  } finally {
    Module._load = originalLoad;
  }
}

const { clampSideWidth, SIDE_WIDTH_MIN, SIDE_WIDTH_MAX } = loadPanel();
const css = readFileSync(path.join(__dirname, '..', 'media', 'transcript.css'), 'utf8');
const js = readFileSync(path.join(__dirname, '..', 'media', 'transcript.js'), 'utf8');
const pkg = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

test('the setting holds a width from 300 to 2000, rounded; anything else is the default', () => {
  assert.equal(SIDE_WIDTH_MIN, 300);
  assert.equal(SIDE_WIDTH_MAX, 2000);
  assert.equal(clampSideWidth(480), 480);
  assert.equal(clampSideWidth(480.6), 481);
  assert.equal(clampSideWidth(120), 300);
  assert.equal(clampSideWidth(-5), 300);
  assert.equal(clampSideWidth(9999), 2000);
  for (const odd of [undefined, null, '480', NaN, Infinity, {}]) assert.equal(clampSideWidth(odd), 300, String(odd));
});

test('package.json declares transcriptDetailsWidth with the same range', () => {
  const s = pkg.contributes.configuration.properties['claudeSessions.transcriptDetailsWidth'];
  assert.ok(s, 'the setting is declared');
  assert.equal(s.type, 'number');
  assert.equal(s.default, 300);
  assert.equal(s.minimum, 300);
  assert.equal(s.maximum, 2000);
});

test('the handle lies inside the docked panel\'s left edge, never over the conversation\'s scrollbar', () => {
  const at = css.indexOf('body.side-docked.side-open .side-sash {');
  assert.notEqual(at, -1, 'transcript.css has a rule for the docked handle');
  const rule = css.slice(at, css.indexOf('}', at));
  assert.match(rule, /right: calc\(var\(--side\) - 4px\);/);
  assert.match(rule, /width: 4px;/);
  assert.match(css, /\.side-sash \{ display: none; \}/, 'undocked or closed, there is no handle');
});

test('the docked panel is drawn no wider than the tab leaves room for: 600 for the conversation, and half the tab', () => {
  assert.match(js, /const SIDE_LEAVES = SIDE_DOCK_WIDTH - SIDE_MIN;/);
  assert.match(js, /Math\.min\(page - SIDE_LEAVES, page \/ 2\)/);
});
