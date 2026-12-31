import { randomBytes } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { forkLabel, ForkOrigin, forkOrigin } from './forks';
import { hueFor } from './format';
import { GroupBy, projectName, projectPath, SessionModel } from './model';
import { parseQuery } from './query';
import { SessionInfo } from './sessionParser';
import { sortTime } from './sessionStore';
import { oneClickContinueTitle, sessionKey, SessionSource, SOURCE_IDS, SOURCES, sourceOf, toSources } from './sources';
import { hoverDelayAttr } from './tooltips';
import { reduceMotionClass, reduceMotionSetting } from './motion';
import { RowPickers, ViewKeyboard } from './rowPickers';
import type { KeepWarmCard } from './transcriptPanel';
import { CardVault, cardVault, SessionChip, vaultRoleOf } from './vaultSessionLinks';

/** The sessions sidebar's part of the agent vault (SA-437): the rows' items, and when it wants the vault held. */
export interface SidebarVault {
  chip(s: SessionInfo): SessionChip | undefined;
  /** True once the view is shown with its sessions drawn; false when it is hidden or gone. */
  want(on: boolean): void;
}

/** What a session card needs; kept small because the whole list is posted to the webview on every change. */
export interface CardData {
  /** The session key (unique across sources). */
  id: string;
  source: SessionSource;
  title: string;
  agent?: string;
  excerpt?: string;
  project: string;
  projectPath: string;
  hue: number;
  branch?: string;
  lastTime: number;
  startTime?: number;
  prompts: number;
  peers: number;
  model?: string;
  prNumber?: number;
  prRepository?: string;
  /** Cost at Claude API prices (USD); for Copilot CLI, the estimate from its logged AI credits. */
  cost?: number;
  /** Context window fill at the last request, 0–1. */
  context?: number;
  /** When the prompt cache expires (ms since epoch): from keep-warm's last refresh too, when that is later. */
  cacheExpires?: number;
  /** Kept warm in this window now: until when and the spend this run ("until 14:30 · $0.02 of $1.00 this run"). */
  keptWarm?: KeepWarmCard['keptWarm'];
  /** The right-click menu offers Keep Prompt Cache Warm… (a Claude Code session, warm enough or kept warm already). */
  canKeepWarm?: boolean;
  /** Not kept warm: when the offer ends, as the cache gets too close to its expiry for keep-warm to start. */
  keepWarmOfferUntil?: number;
  /** Open in another Claude Code process right now: "Live in a terminal · idle", and whether a turn runs. */
  live?: LiveCard;
  /**
   * The agent vault item the session's own thread worked on (SA-437), with how many other items it or its runs did:
   * shown as a tag that opens the item. Only while the vault is open.
   */
  vault?: CardVault;
  /** With no `vault`: how many items its subagent runs worked on, shown as an "N items" tag that opens a picker. */
  vaultRuns?: number;
  /** A fork's label (SA-733): "Forked from <title>" and its tooltip, and whether the original is here to open. */
  fork?: ReturnType<typeof forkLabel>;
}

export interface LiveCard {
  label: string;
  busy: boolean;
}

export function toCard(s: SessionInfo, live?: LiveCard, cache?: KeepWarmCard, vault?: SessionChip, from?: ForkOrigin): CardData {
  const p = projectPath(s);
  // The title is shown whole: the agent chip is the `--agent` definition, not the session's name.
  const title = s.title;
  // Show the latest prompt under the title, unless the title already is that prompt.
  const flat = (t: string) => t.replace(/<\/?pasted_content\b[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  const titleStem = flat(title).replace(/…$/, '');
  const excerpt = [s.lastPrompt, s.firstPrompt].find((p) => p && !flat(p).startsWith(titleStem));
  return {
    id: sessionKey(s),
    source: sourceOf(s),
    title,
    agent: s.agent,
    excerpt: excerpt ? flat(excerpt).slice(0, 240) : undefined,
    project: projectName(p),
    projectPath: p,
    hue: hueFor(p),
    branch: s.gitBranch,
    lastTime: sortTime(s),
    startTime: s.startTime,
    prompts: s.promptCount,
    peers: s.peerMessageCount,
    model: s.model,
    prNumber: s.prUrl ? s.prNumber : undefined,
    prRepository: s.prRepository,
    cost: s.usage?.cost,
    context: s.usage?.context && s.usage.context.tokens / s.usage.context.limit,
    cacheExpires: cache?.cacheExpires ?? (s.usage?.cache && s.usage.cache.lastRequest + s.usage.cache.ttlMs),
    ...(live ? { live } : {}),
    ...(cache?.keptWarm ? { keptWarm: cache.keptWarm } : {}),
    ...(cache?.canKeepWarm ? { canKeepWarm: true } : {}),
    ...(cache?.offerUntil !== undefined ? { keepWarmOfferUntil: cache.offerUntil } : {}),
    ...cardVault(vault),
    ...(from ? { fork: forkLabel(from) } : {}),
  };
}

/** The card text a search matches against (besides the transcript). */
function cardText(c: CardData): string {
  return (
    [c.title, c.excerpt, c.project, c.branch, c.agent, c.model, c.prNumber && `#${c.prNumber}`]
      .filter(Boolean)
      // NUL between fields so a phrase can't match across two of them.
      .join('\0')
  );
}

/** Opens a session's vault item: its own (`'primary'`), or one picked from every item it and its runs worked on. */
export const SESSION_VAULT_ITEM_COMMAND = 'claudeSessions.openSessionVaultItem';

const PAGE_COMMANDS: Record<string, string> = {
  resume: 'claudeSessions.resume',
  continueInNewSession: 'claudeSessions.continueInNewSession',
  openTranscript: 'claudeSessions.openTranscript',
  openInClaudeCode: 'claudeSessions.openInClaudeCode',
  openPr: 'claudeSessions.openPr',
  copyId: 'claudeSessions.copyId',
};

export class SidebarView implements vscode.WebviewViewProvider {
  static readonly viewId = 'claudeSessions.list';
  private view: vscode.WebviewView | undefined;
  private ready = false;
  /** What the search box is to do once the page is there to be told. */
  private pendingSearch: { type: 'focusSearch' } | { type: 'setQuery'; query: string } | undefined;
  /** Gives the view the keyboard back after what was opened from a session's right-click menu (SA-528) or its card (SA-542). */
  readonly keyboard: ViewKeyboard;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly model: SessionModel,
    private readonly setOption: (key: 'groupBy' | 'currentWorkspaceOnly', value: unknown) => Thenable<void>,
    private readonly hasClaudeCode: () => boolean,
    /** Whether the session is open in another Claude Code process right now. */
    private readonly liveFor: (s: SessionInfo) => LiveCard | undefined = () => undefined,
    /** The session's prompt cache as keep-warm sees it: its expiry from the last refresh, and whether it is kept warm. */
    private readonly keepWarmFor: (s: SessionInfo) => KeepWarmCard | undefined = () => undefined,
    /** The reader clicked or pressed a key in the sidebar, so the keyboard is here now. */
    private readonly onInput: () => void = () => undefined,
    /** The agent vault items on the rows (SA-437); none without it. */
    private readonly vault: SidebarVault | undefined,
    /** What the Escape key binding of the pickers opened from a session's card or its menu goes by. */
    pickers: RowPickers,
    log: (line: string) => void,
  ) {
    this.keyboard = new ViewKeyboard({ id: SidebarView.viewId, visible: () => this.visible, pickers, log: (line) => log(`Sessions view: ${line}`) });
    model.onDidChange(() => this.postState());
  }

  get visible(): boolean {
    return !!this.view?.visible;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const codicons = vscode.Uri.joinPath(this.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist');
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [codicons, media] };
    view.webview.html = this.html(view.webview, codicons, media);
    view.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.model.reload();
      } else {
        // Hidden, the rows need no vault: let it go (it comes back with the next post).
        this.vault?.want(false);
      }
    });
    view.onDidDispose(() => {
      this.view = undefined;
      this.ready = false;
      this.vault?.want(false);
    });
  }

  /** Applies a changed `workbench.reduceMotion` (VS Code's Reduce Motion) to the page without reloading it. */
  applyReduceMotion(): void {
    this.view?.webview.postMessage({ type: 'reduceMotion', value: reduceMotionSetting() });
  }

  /** Shows the sidebar with the keyboard in its search box, also when the view was never opened before. */
  focusSearch(): Promise<void> {
    return this.showSearch({ type: 'focusSearch' });
  }

  /** Shows the sidebar with `query` in its search box; if the view is not loaded yet, it gets the query once ready. */
  searchFor(query: string): Promise<void> {
    return this.showSearch({ type: 'setQuery', query });
  }

  private async showSearch(search: NonNullable<SidebarView['pendingSearch']>): Promise<void> {
    // A search still waiting for the page stays: it gives the box the keyboard too.
    if (search.type === 'setQuery' || !this.pendingSearch) this.pendingSearch = search;
    await vscode.commands.executeCommand(`${SidebarView.viewId}.focus`);
    this.postPendingSearch();
  }

  private postPendingSearch(): void {
    if (this.view && this.ready && this.pendingSearch) {
      this.view.webview.postMessage(this.pendingSearch);
      this.pendingSearch = undefined;
    }
  }

  postState(): void {
    if (!this.view || !this.ready) {
      return;
    }
    const groups = this.model.groups().map((g) => ({
      key: g.key,
      kind: g.kind,
      label: g.label,
      path: g.path,
      hue: g.path ? hueFor(g.path) : 0,
      expanded: g.expanded,
      sessions: g.sessions.map((s) => toCard(s, this.liveFor(s), this.keepWarmFor(s), this.vault?.chip(s), forkOrigin(s, this.model.allSessions))),
    }));
    const total = groups.reduce((n, g) => n + g.sessions.length, 0);
    this.view.description = total ? String(total) : undefined;
    // A chip per source that has sessions at all; none while there is only one, as there is nothing to choose.
    const present = this.model.presentSources();
    const counts = this.model.sourceCounts();
    const sources =
      present.length > 1
        ? present.map((id) => ({ id, label: SOURCES[id].short, title: SOURCES[id].label, icon: SOURCES[id].icon, count: counts[id], on: this.model.sources.has(id) }))
        : [];
    const hiddenBySource = total === 0 && present.some((id) => !this.model.sources.has(id) && counts[id] > 0);
    this.view.webview.postMessage({
      type: 'state',
      loaded: this.model.isLoaded,
      groupBy: this.model.groupBy,
      workspaceOnly: this.model.workspaceOnly,
      hasClaudeCode: this.hasClaudeCode(),
      hiddenByFilter: !hiddenBySource && this.model.workspaceOnly && total === 0 && this.model.allSessions.length > 0,
      hiddenBySource,
      sources,
      sourceInfo: Object.fromEntries(SOURCE_IDS.map((id) => [id, SOURCES[id]])),
      // The card's Continue in new session tooltip, by source: where the one-click goes, as the setting says.
      continueTitles: Object.fromEntries(
        SOURCE_IDS.map((id) => [id, oneClickContinueTitle('card', id, vscode.workspace.getConfiguration('claudeSessions').get('continueInNewSessionTarget'))]),
      ),
      total,
      groups,
    });
    // Only once the sessions are drawn does the vault open, so the list never waits on it; its rows' tags follow.
    if (this.model.isLoaded && this.view.visible) {
      this.vault?.want(true);
    }
  }

  private onMessage(msg: any): void {
    switch (msg?.type) {
      case 'ready':
        this.ready = true;
        this.postState();
        this.postPendingSearch();
        break;
      case 'run': {
        const command = PAGE_COMMANDS[msg.command];
        const session = typeof msg.id === 'string' ? this.model.find(msg.id) : undefined;
        // Named as VS Code names it for the card's right-click menu, so that what these open gives the view the keyboard back.
        const fromCard = { sessionKey: msg.id, webview: SidebarView.viewId };
        if (session && (msg.command === 'openVaultItem' || msg.command === 'pickVaultItem')) {
          // The row's item tag opens its item; the "N items" tag, a picker of them. The key is the host's, not the page's.
          vscode.commands.executeCommand(SESSION_VAULT_ITEM_COMMAND, fromCard, msg.command === 'openVaultItem' ? 'primary' : 'pick');
        } else if (session && msg.command === 'openForkOrigin') {
          // A fork's label opens the original, which is looked up here: the page only names the card.
          const key = forkOrigin(session, this.model.allSessions)?.key;
          const original = key === undefined ? undefined : this.model.find(key);
          if (original) {
            vscode.commands.executeCommand('claudeSessions.openTranscript', original);
          }
        } else if (command && session) {
          // openTranscript also gets the current search words to highlight, and whether to keep it in its own tab.
          vscode.commands.executeCommand(
            command,
            fromCard,
            ...(msg.command === 'openTranscript' ? [msg.highlight, msg.keepOpen === true] : []),
          );
        }
        break;
      }
      case 'setGroupBy':
        if (msg.value === 'project' || msg.value === 'date') {
          this.setOption('groupBy', msg.value as GroupBy);
        }
        break;
      case 'setSources':
        // Session state only: the sources setting stays the default for the next window.
        this.model.sources = new Set(toSources(msg.value));
        this.model.refreshView();
        break;
      case 'setWorkspaceOnly':
        this.setOption('currentWorkspaceOnly', !!msg.value);
        break;
      case 'refresh':
        vscode.commands.executeCommand('claudeSessions.refresh');
        break;
      case 'input':
        this.onInput();
        break;
      case 'keyboard':
        this.keyboard.onMessage(msg);
        break;
      case 'search': {
        // Searching happens in the extension host (transcript text never goes to the webview); it gets back the
        // matching ids, snippets for transcript-only matches, and the words to highlight.
        const query = typeof msg.query === 'string' ? msg.query : '';
        const q = parseQuery(query);
        // vault:KEY terms are answered from the rows' vault links (SA-456), the same ones their item tags show.
        const snippets: Record<string, string> = {};
        const vault: Record<string, { key: string; role: string }[]> = {};
        const ids: string[] = [];
        for (const hit of this.model.search(q, (s) => cardText(toCard(s)), (s) => vaultRoleOf(this.vault?.chip(s)))) {
          const key = sessionKey(hit.session);
          ids.push(key);
          if (hit.snippet) {
            snippets[key] = hit.snippet;
          }
          if (hit.vault) {
            vault[key] = hit.vault;
          }
        }
        this.view?.webview.postMessage({ type: 'searchResults', query, ids, snippets, vault, highlight: q.highlight });
        break;
      }
    }
  }

  private html(webview: vscode.Webview, codicons: vscode.Uri, media: vscode.Uri): string {
    const nonce = randomBytes(16).toString('base64');
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `font-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    const uri = (base: vscode.Uri, file: string) => webview.asWebviewUri(vscode.Uri.joinPath(base, file));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri(codicons, 'codicon.css')}">
<link rel="stylesheet" href="${uri(media, 'sidebar.css')}">
<link rel="stylesheet" href="${uri(media, 'tooltip.css')}">
</head>
<body class="${reduceMotionClass()}"${hoverDelayAttr()}>
<div id="app"></div>
<script nonce="${nonce}" src="${uri(media, 'tooltip.js')}"></script>
<script nonce="${nonce}" src="${uri(media, 'viewKeyboard.js')}"></script>
<script nonce="${nonce}" src="${uri(media, 'sidebar.js')}"></script>
</body>
</html>`;
  }
}
