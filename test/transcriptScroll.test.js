// The transcript's conversation scrolls in <body>, not the window, so a docked Session details panel ends <body> at
// its left edge and the two scrollbars never stand side by side (SA-291). The page's behaviour (keys, find, a jump to a
// prompt, the jump button, zoom) is covered by the e2e scenario `transcript-details-scrollbars` and the transcript
// area. This guards the sources: a change that scrolls the window again would scroll nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const js = readFileSync(path.join(__dirname, '..', 'media', 'transcript.js'), 'utf8');
const css = readFileSync(path.join(__dirname, '..', 'media', 'transcript.css'), 'utf8');
/** The rule for `selector`, as written in transcript.css. */
const rule = (selector) => {
  const at = css.search(new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{`));
  assert.notEqual(at, -1, `transcript.css has a rule for ${selector}`);
  return css.slice(at, css.indexOf('}', at) + 1);
};

test('transcript.js scrolls <body>, never the window', () => {
  for (const window of [/window\.scroll(To|By)\b/, /window\.scrollY\b/, /window\.pageYOffset\b/, /documentElement\.scroll(Height|Top)\b/, /window\.addEventListener\('scroll'/]) {
    assert.doesNotMatch(js, window);
  }
  assert.match(js, /const scroller = document\.body;/);
});

test('transcript.css keeps <html> still and lets <body> scroll at the window\'s height', () => {
  assert.match(rule('html'), /overflow: hidden;/);
  const body = rule('body');
  assert.match(body, /overflow-y: auto;/);
  assert.match(body, /height: calc\(100vh \/ var\(--zoom, 1\)\);/);
});

test('a docked, open panel ends <body> at its left edge rather than padding the conversation', () => {
  assert.match(rule('body.side-docked.side-open'), /margin-right: var\(--side\);/);
  assert.doesNotMatch(css, /body\.side-docked\.side-open \{[^}]*padding-right/);
});
