// The text of the largest session log that is still on disk. Another process can delete a log at any moment (a
// throwaway probe session, say), so a log that is gone when it is measured or read is passed over for the next one.
const realFs = require('fs');

function unlessGone(read) {
  try {
    return read();
  } catch (e) {
    if (e.code === 'ENOENT') {
      return undefined;
    }
    throw e;
  }
}

/** Undefined when every log is gone. Any error other than a missing file is thrown. */
function readLargestSession(sessions, fs = realFs) {
  const sized = sessions
    .map((s) => ({ filePath: s.filePath, size: unlessGone(() => fs.statSync(s.filePath).size) }))
    .filter((f) => f.size !== undefined)
    .sort((a, b) => b.size - a.size);
  for (const { filePath } of sized) {
    const text = unlessGone(() => fs.readFileSync(filePath, 'utf8'));
    if (text !== undefined) {
      return text;
    }
  }
  return undefined;
}

module.exports = { readLargestSession };
