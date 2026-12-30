// The bundled core's VaultService for a test that opens a vault, makes or reads something in it, and closes it again, as
// another program does. It is the same but for the folder watcher, which nobody listens to there: starting and stopping
// one each time was most of the watching in the vault tests (SA-699). A vault that is to notice changes needs the real one.
const path = require('node:path');
const { VaultService } = require(path.join(__dirname, '..', '..', 'vendor', 'vault', 'host.cjs'));

if (typeof VaultService.prototype.startWatching !== 'function') {
  throw new Error('the bundled VaultService starts its watcher under another name now');
}

class BriefVaultService extends VaultService {
  startWatching() {}
}

module.exports = { BriefVaultService };
