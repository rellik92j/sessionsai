// Settings for `npm run coverage`, read by monocart-coverage-reports (`mcr`). It runs the same test command as
// `npm test` with V8 coverage on, then maps what ran back to the sources through the source maps:
//   - out/*.js (tsc output) and dist/extension.js (the esbuild bundle, one map for every src file) both map to
//     src/*.ts, and the two are merged into one figure per file;
//   - media/mentions.js is the one webview script the unit tests load; the rest of media/ runs only in webviews;
//   - every src/*.ts no test loads is listed too, at 0%.
// It writes a table to the terminal and coverage/lcov.info and coverage/index.html. Nothing fails on a low figure.
// If the `test` script in package.json changes how it runs the tests, change the `coverage` script to match.

const path = require('path');
const { fileURLToPath } = require('url');

const root = path.resolve(__dirname, '..');

/** `url` (a file: URL or a path) relative to the repo root, with forward slashes; null when it is outside the repo. */
function repoPath(url) {
  let file = url;
  if (file.startsWith('file:')) file = fileURLToPath(file);
  const rel = path.relative(root, path.resolve(root, file)).split(path.sep).join('/');
  return rel.startsWith('../') || path.isAbsolute(rel) ? null : rel;
}

module.exports = {
  name: 'SessionsAI unit test coverage',
  outputDir: './coverage',
  reports: ['console-details', 'lcovonly', 'html'],
  entryFilter: (entry) => {
    const rel = repoPath(entry.url);
    return rel !== null && (/^out\/[^/]+\.js$/.test(rel) || rel === 'dist/extension.js' || rel === 'media/mentions.js');
  },
  sourceFilter: (sourcePath) => /^src\/[^/]+\.ts$/.test(sourcePath) || sourcePath === 'media/mentions.js',
  all: {
    dir: ['./src'],
    filter: (filePath) => filePath.endsWith('.ts'),
  },
};
