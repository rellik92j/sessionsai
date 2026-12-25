// Tells the extension whether a side bar view's page has the keyboard. The extension can't ask VS Code, and it leaves the
// keyboard where the user took it (src/rowPickers.ts). The view's page loads this before its own script.
window.SessionsViewKeyboard = {
  report(vscode) {
    // `menu`: the page lost the keyboard to its own right-click menu, or to VS Code's palette or Go to File, so the user is
    // still here.
    let menu = false;
    const keyboard = (on) => {
      vscode.postMessage({ type: 'keyboard', on, menu });
      menu = false;
    };
    // Caught on the way down, so before the key press that opens the menu on a Mac (`openOnMac` in vaultRowMenu.js).
    window.addEventListener('keydown', (e) => (menu = e.key === 'F1' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p')), true);
    window.addEventListener('contextmenu', () => (menu = true));
    window.addEventListener('focus', () => keyboard(true));
    window.addEventListener('blur', () => keyboard(false));
    keyboard(document.hasFocus());
  },
};
