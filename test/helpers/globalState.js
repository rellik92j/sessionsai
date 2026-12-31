// VS Code's globalState as an extension sees it. All its values are kept as one, and each write sends the whole of it.
// It comes back to every window, the one that wrote it included, first right after the write and once more when it has been
// stored, and each time replaces what the window has. The default times are those of VS Code 1.151.1 on Windows.

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** The store of one profile. `window()` opens a window on it. `stored` is what a restart would find. */
function sharedGlobalState({ echoMs = 16, flushMs = 100, storeMs = 100, initial = {} } = {}) {
  const shared = { stored: initial };
  const windows = [];
  /** What is sent but not yet stored. */
  let open = 0;
  shared.window = () => {
    // `sent`: what the window's own store has, which is written later. `loads`: how often a stored value came back.
    const w = { value: shared.stored, loads: 0 };
    let sent;
    let sending = false;
    let again = false;
    const send = () => {
      sending = true;
      const whole = w.value;
      if (sent === undefined) {
        open++;
        setTimeout(() => {
          const flushed = sent;
          sent = undefined;
          setTimeout(() => {
            shared.stored = flushed;
            for (const each of windows) {
              each.value = flushed;
              each.loads++;
            }
            open--;
          }, storeMs);
        }, flushMs);
      }
      sent = whole;
      setTimeout(() => {
        w.value = whole;
        sending = false;
        if (again) {
          again = false;
          send();
        }
      }, echoMs);
    };
    w.get = (key) => w.value[key];
    w.update = async (key, value) => {
      w.value = { ...w.value, [key]: value };
      if (sending) {
        again = true;
      } else {
        send();
      }
    };
    windows.push(w);
    return w;
  };
  /** Waits until everything written is stored and has come back to every window. */
  shared.settled = async () => {
    await wait(echoMs * 3);
    while (open) await wait(5);
  };
  return shared;
}

module.exports = { sharedGlobalState, wait };
