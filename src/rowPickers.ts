import * as vscode from 'vscode';
import type { Disposable } from './vaultHost';

/**
 * How long after a webview was given the keyboard a picker, question or terminal may open. VS Code hands the keyboard on to
 * the page about 50 ms after the command that asked for it is done, and would take it from what had opened by then.
 */
export const KEYBOARD_SETTLES_MS = 250;

/** The webview a menu command came from: its view's id or its panel's type, which VS Code puts in the argument. */
export const menuWebview = (arg: unknown): unknown => (arg as { webview?: unknown } | undefined | null)?.webview;

/** On while a picker or box opened from a row of the Agent Vault view shows. package.json's Escape key binding goes by it. */
export const ROW_PICKER_CONTEXT = 'claudeSessions.vaultRowPicker';
/** The same for the pickers and boxes opened from a session's card in the Sessions view: its right-click menu (SA-528) or its own buttons (SA-542). */
export const SESSION_PICKER_CONTEXT = 'claudeSessions.sessionRowPicker';
/** The same for one opened from an item's panel (SA-525), whose Escape key binding gives the panel the keyboard. */
export const ITEM_PICKER_CONTEXT = 'claudeSessions.vaultItemPicker';

/**
 * Keeps `ROW_PICKER_CONTEXT` (SA-513), or another such context. An extension is not told why a picker closed, so Escape
 * has a key binding that closes it and gives the view the keyboard; a picker closed by a click elsewhere leaves the
 * keyboard there. Left on, it would change what Escape does in every picker of VS Code, so it goes off however a picker
 * ends, when the extension stops, and when it starts: VS Code keeps a context of an extension host that is gone.
 */
export class RowPickers implements Disposable {
  /** How many show or are about to: one can open just before the one it replaces is known to have closed. */
  private showing = 0;
  private disposed = false;

  constructor(private readonly context: string = ROW_PICKER_CONTEXT) {
    void this.set(false);
  }

  /** Whether one shows, or is about to. */
  get open(): boolean {
    return this.showing > 0;
  }

  async while<T>(show: () => PromiseLike<T>): Promise<T> {
    this.showing++;
    try {
      await this.set(true);
      return await show();
    } finally {
      if (--this.showing === 0) {
        await this.set(false);
      }
    }
  }

  /** Off for good. */
  dispose(): Promise<void> {
    this.disposed = true;
    return this.set(false);
  }

  private async set(on: boolean): Promise<void> {
    if (on && this.disposed) {
      return;
    }
    try {
      await vscode.commands.executeCommand('setContext', this.context, on);
    } catch {
      // Without it the picker still works, and Escape leaves the keyboard where VS Code puts it.
    }
  }
}

/**
 * Gives a side bar view the keyboard back after what was opened from its right-click menu. VS Code closes the menu before
 * it opens a picker, box or question, so that has nothing to give the keyboard back to when it closes.
 */
export class ViewKeyboard {
  /**
   * Where the page last said the keyboard is: in it, in its right-click menu ('menu', which the Command Palette and Go to
   * File opened from it with their keys count as too), or elsewhere, which can be a picker opened from a row. A user who
   * goes elsewhere from a menu still counts as in it, since VS Code tells neither the page nor the extension: a late
   * question then gives the view the keyboard, rather than leave it nowhere.
   */
  private at: 'page' | 'menu' | 'elsewhere' = 'page';

  constructor(
    private readonly view: { id: string; visible: () => boolean; pickers: RowPickers; log: (line: string) => void },
  ) {}

  /** What media/viewKeyboard.js says when the page gets or loses the keyboard. */
  onMessage(msg: { on?: unknown; menu?: unknown }): void {
    this.at = msg.on === true ? 'page' : msg.menu === true ? 'menu' : 'elsewhere';
  }

  /** What was chosen in the page's menu has taken the keyboard from it, and the page, without it already, will not say so. */
  menuClosed(): void {
    if (this.at === 'menu') {
      this.at = 'elsewhere';
    }
  }

  /**
   * Whether the user has taken the keyboard elsewhere. A page also loses it to the pickers of its rows, which a question
   * closes, and when the user goes to another program. Then the view should have it back.
   */
  left(): boolean {
    return this.at === 'elsewhere' && !this.view.pickers.open && vscode.window.state.focused;
  }

  /**
   * Gives the view the keyboard between two questions, and waits until the page has it. Unlike `focus`, this does not take
   * it as given: only the page's own word counts, so that a user who goes elsewhere before the second question, or a page
   * that never got it, is not pulled back after it (SA-542).
   */
  async between(): Promise<void> {
    if (!this.view.visible()) {
      return;
    }
    this.menuClosed();
    await this.show();
    await new Promise((resolve) => setTimeout(resolve, KEYBOARD_SETTLES_MS));
  }

  /** Shows a picker or box opened from the page. */
  while<T>(show: () => PromiseLike<T>): Promise<T> {
    return this.view.pickers.while(() => {
      this.menuClosed();
      return show();
    });
  }

  /** Gives the view the keyboard. Not while it is hidden, which would show it again. */
  async focus(): Promise<void> {
    if (!this.view.visible()) {
      return;
    }
    this.at = 'page';
    await this.show();
  }

  private async show(): Promise<void> {
    try {
      await vscode.commands.executeCommand(`${this.view.id}.focus`);
    } catch (err) {
      this.view.log(err instanceof Error ? err.message : String(err));
    }
  }
}

/**
 * The view whose right-click menu, or row's own button or key, a command came from, passed down to what the command opens
 * (SA-528, SA-542). An argument and not a shared flag: a command from the palette can run while a menu's still waits. Left
 * out, nothing here is done.
 */
export type MenuView = Pick<ViewKeyboard, 'while' | 'focus' | 'left' | 'between'>;

/** Shows a picker or box. */
export const showFrom = <T>(view: MenuView | undefined, show: () => PromiseLike<T>): PromiseLike<T> => (view ? view.while(show) : show());

/**
 * Asks a modal question. The view gets the keyboard back after an answer that `stays` in it, as nothing opens then,
 * unless the user had left the view before the question showed: VS Code gives the keyboard back there by itself (SA-539).
 *
 * VS Code gives a modal's first button the keyboard, so a Space or Enter on its way presses it. Where the answer can't be
 * undone or gives access, that button does nothing, as Cancel, which VS Code always puts last (SA-639, SA-647).
 *
 * `another`: a second question can follow an answer that goes ahead, so the view has the keyboard until then.
 */
export async function askFrom<T>(view: MenuView | undefined, ask: () => PromiseLike<T>, stays: (answer: T) => boolean, another = false): Promise<T> {
  const left = view?.left();
  const answer = await ask();
  if (view && !left) {
    if (stays(answer)) {
      await view.focus();
    } else if (another) {
      await view.between();
    }
  }
  return answer;
}
