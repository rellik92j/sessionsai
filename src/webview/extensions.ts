import { Extension, type CommandProps } from '@tiptap/core';
import { Bold } from '@tiptap/extension-bold';
import { Italic } from '@tiptap/extension-italic';
import { Link } from '@tiptap/extension-link';
import { StarterKit } from '@tiptap/starter-kit';
import { FLAT_BLOCKS } from './flatBlocks';
import { isPastedLink, linkAddress } from './links';

// What the editor may hold: the desktop app's list (description-document.ts in todo-vault), limited to what the vault's
// grammar has a spelling for, with one difference. Bold, italic and link exclude each other here, because the grammar
// does not nest them: with two on, only one would be saved.

const ONE_OF = ['bold', 'italic', 'link'];
const excludes = ONE_OF.join(' ');

/** Turns the other two off, then runs `then`. tiptap's own commands refuse a mark that one already there excludes. */
const alone =
  (name: string, then: (chain: ReturnType<CommandProps['chain']>) => ReturnType<CommandProps['chain']>) =>
  ({ chain }: CommandProps): boolean =>
    then(ONE_OF.filter((other) => other !== name).reduce((c, other) => c.unsetMark(other), chain())).run();

const OneMarkAtATime = Extension.create({
  name: 'oneMarkAtATime',
  addCommands() {
    return {
      setBold: () => alone('bold', (c) => c.setMark('bold')),
      toggleBold: () => alone('bold', (c) => c.toggleMark('bold')),
      setItalic: () => alone('italic', (c) => c.setMark('italic')),
      toggleItalic: () => alone('italic', (c) => c.toggleMark('italic')),
      setLink: (attributes) => alone('link', (c) => c.setMark('link', attributes)),
      toggleLink: (attributes) => alone('link', (c) => c.toggleMark('link', attributes, { extendEmptyMarkRange: true })),
    };
  },
});

export const EXTENSIONS = [
  StarterKit.configure({
    // The grammar has no spelling for these. Off in the schema and not only in a toolbar: a paste, a key or a typed
    // shortcut would otherwise make something that is gone after a save.
    strike: false,
    underline: false,
    horizontalRule: false,
    // It adds an empty paragraph at the end, which the file never had.
    trailingNode: false,
    // Replaced below.
    listItem: false,
    blockquote: false,
    bold: false,
    italic: false,
    link: false,
  }),
  Bold.extend({ excludes }),
  Italic.extend({ excludes }),
  Link.extend({ excludes }).configure({
    // The page opens links itself, through the vault's own rule for what may be opened.
    openOnClick: false,
    autolink: false,
    // Which pasted links stay links; of the others only the text stays. One the file has already is not asked about: it
    // comes from the grammar's blocks and not from HTML, and keeps its address whatever that is.
    isAllowedUri: isPastedLink,
    // An address pasted over a selection makes a link of it, and tiptap asks only this then.
    shouldAutoLink: (address) => linkAddress(address) !== undefined,
  }),
  ...FLAT_BLOCKS,
  // After the marks, so these commands win.
  OneMarkAtATime,
];
