// The keys the formatted editor keeps for itself.
//
// VS Code's own script in a webview passes every key that reaches the window on to its key bindings, whether or not the
// page used it: Ctrl+B would toggle the side bar, and Ctrl+Z would undo a second time. So the page stops these keys at
// the editor. The list is fixed, and not "what the editor handled", because the editor handles bold, italic and code in
// a code block by doing nothing, and Ctrl+B must not close the side bar there either.

/** With Ctrl (Cmd on macOS): tiptap's keys for what the editor has, undo, select all, and this page's link and save. */
const KEYS = new Set([
  ...['b', 'i', 'e', 'k', 'a', 'z', 'y'],
  // Underline: the file has no spelling for it, and the browser would do it by itself.
  'u',
  ...['shift+b', 'shift+7', 'shift+8', 'shift+z'],
  ...['alt+c', 'alt+0', 'alt+1', 'alt+2', 'alt+3', 'alt+4', 'alt+5', 'alt+6'],
]);

type Key = Pick<KeyboardEvent, 'key' | 'keyCode' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'getModifierState'>;

const onMac = (): boolean => /Mac|iP(hone|[oa]d)/.test(navigator.platform);

/** Whether the key is one of the editor's own. Copy, cut and paste are not: VS Code does those, by way of the page. */
export function isEditorKey(e: Key, mac = onMac()): boolean {
  if (!(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return false;
  // AltGr is Ctrl and Alt to the browser on Windows, and types a character: @ or { on many keyboards.
  if (e.getModifierState('AltGraph')) return false;
  if (e.key === 'Enter') return true;
  // By keyCode, as ProseMirror's keymap does, so that a key is the same one on a keyboard that types other letters.
  const key = String.fromCharCode(e.keyCode).toLowerCase();
  return KEYS.has(`${e.altKey ? 'alt+' : ''}${e.shiftKey ? 'shift+' : ''}${key}`);
}
