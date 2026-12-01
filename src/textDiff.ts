// Every diff the extension shows opens through here (SA-172), so it is VS Code's text diff editor whatever the file
// type: a file type the user opens in a custom editor (`workbench.editorAssociations`, such as `*.md` to the markdown
// preview) would otherwise get that editor on both sides, and an editable side could no longer be typed in.

import * as vscode from 'vscode';

/**
 * The options `vscode.diff` takes: VS Code's TextDocumentShowOptions and `override`. `vscode.diff` converts its options
 * with the extension host's TextEditorOpenOptions, which declares `override?: boolean` and turns any boolean into the
 * default editor's id (`default`, the id `vscode.openWith` documents as VS Code's default text editor). The editor
 * resolver then opens that editor rather than the one an association names. VS Code 1.90, the oldest this extension
 * runs on, already does this. The public typings leave `override` out, hence this type.
 */
type DiffOptions = vscode.TextDocumentShowOptions & { override?: boolean };

/**
 * Opens `left` against `right` in VS Code's text diff editor, titled `title`, never in the editor a
 * `workbench.editorAssociations` entry names for the file type. Nothing else changes: inline or side by side still
 * follows the user's `diffEditor.renderSideBySide`, and a `file:` side stays editable.
 */
export function openTextDiff(left: vscode.Uri, right: vscode.Uri, title: string, options: vscode.TextDocumentShowOptions = {}): Thenable<unknown> {
  const withOverride: DiffOptions = { ...options, override: true };
  return vscode.commands.executeCommand('vscode.diff', left, right, title, withOverride);
}
