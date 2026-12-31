import * as path from 'path';
import type {
  Item,
  LinkRow,
  LinkType,
  Priority,
  ProjectSummary,
  RelatedItems,
  Status,
  VaultService,
  VaultSnapshot,
} from '../vendor/vault/host.cjs';
import type {
  backlogOrder,
  boardColumns,
  boardLanes,
  classifyOpen,
  compareByManualRank,
  isClosed,
  isHandoff,
  ITEM_TYPES,
  PRIORITIES,
  STATUSES,
  TRANSITIONS,
  visibleBoardStatuses,
} from '../vendor/vault/rules.cjs';
import { ItemHistory, readItemHistory } from './vaultHistory';
import { FolderProbe, vaultFolderProblem, vaultFolderState, VaultFolderState } from './vaultServer';
import { buildLinkIndex, LinkIndex } from './vaultSessionLinks';

/**
 * The agent vault opened in the extension host (SA-433), for the native vault views (SA-434 on). It reads and writes
 * through the `VaultService` todo-vault ships in vendor/vault/host.cjs, so every rule (readiness, work order,
 * dependencies, the workflow) is core's own and fields SessionsAI does not know survive every write.
 *
 * No vscode import, so the tests run it as it is. The types come from the bundled `.d.cts` files and are erased; the
 * code itself is `require`d from the extension's folder on the first `acquire()`, never at activation, and never
 * bundled into dist/extension.js.
 */

/** Where the bundled host and rules are, relative to the extension's folder (synced by scripts/sync-vault.mjs). */
export const BUNDLED_HOST_PATH = 'vendor/vault/host.cjs';
export const BUNDLED_RULES_PATH = 'vendor/vault/rules.cjs';

/** What rules.cjs exports that the host and the vault views use. Every call into it runs in the extension host. */
export interface VaultRules {
  TRANSITIONS: typeof TRANSITIONS;
  STATUSES: typeof STATUSES;
  /** The priorities, highest first (the item panel's priority picker, SA-436). */
  PRIORITIES: typeof PRIORITIES;
  /** The item types, from epic to subtask (the vault tab's Type column, SA-496). */
  ITEM_TYPES: typeof ITEM_TYPES;
  /** Parents followed by their children, siblings in the order given (the vault tab's Parent grouping, SA-496). */
  backlogOrder: typeof backlogOrder;
  boardColumns: typeof boardColumns;
  /** The desktop app's board, in one lane or one per project, and its columns' order (the vault tab's cards, SA-497). */
  boardLanes: typeof boardLanes;
  visibleBoardStatuses: typeof visibleBoardStatuses;
  isClosed: typeof isClosed;
  /** The order of one project's items in a column, which ranking a card goes by (SA-527). */
  compareByManualRank: typeof compareByManualRank;
  /**
   * Whether a comment is a HANDOFF, by core's own rule (the item panel's pinned handoff, the transcript's vault chip).
   * Typed from rules.d.cts, so a pinned release whose rules.cjs lacks the export fails to compile.
   */
  isHandoff: typeof isHandoff;
  /** Whether a link's target may be opened (the item panel, SA-435, after SessionsAI's own path guard). */
  classifyOpen: typeof classifyOpen;
}

/** What the two bundled files export that the host uses. */
export interface VaultModules {
  host: { VaultService: typeof VaultService };
  rules: VaultRules;
}

/** Structurally a `vscode.Disposable`. */
export interface Disposable {
  dispose(): void;
}

/**
 * Where the host stands:
 * - `closed`: no view holds it, so nothing is open or watched;
 * - `refused`: the folder setting names no vault this host may open, and `reason` says why;
 * - `opening`: being opened;
 * - `open`: open and watched;
 * - `failed`: the bundle or the vault could not be opened.
 */
export type VaultHostState =
  | { kind: 'closed' }
  | { kind: 'refused'; folderState: VaultFolderState; reason: string }
  | { kind: 'opening'; root: string }
  | { kind: 'open'; root: string }
  | { kind: 'failed'; root: string; message: string };

/** The fields the item panel edits. Others are left as they are: core reloads, then writes only these. */
export interface ItemPatch {
  summary?: string;
  description?: string;
  priority?: Priority;
  /** null clears it. */
  assignee?: string | null;
  labels?: string[];
  addLabels?: string[];
  removeLabels?: string[];
}

export interface AgentVaultHostDeps {
  /** Loads host.cjs and rules.cjs. Called once, on the first `acquire()` that has a vault to open. */
  load: () => VaultModules;
  /** The agent vault folder setting as it is now (SA-430's `claudeSessions.agentVault.folder`). */
  folder: () => string;
  probe: FolderProbe;
  /** Whether the user chose Use It for this folder with no PROTOCOL.md (SA-430); one answer covers both. */
  personalOk: (folder: string) => boolean;
  log: (line: string) => void;
  /** For the OneDrive roots; process.env when left out. */
  env?: NodeJS.ProcessEnv;
}

/**
 * The OneDrive folders the environment names, absolute and once each, for `VaultService.useSyncedRoots`: a file in
 * one is linked rather than copied into the vault when an attach asks for that. Nothing else is read.
 */
export function syncedRootsFromEnv(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const name of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) {
    const v = env[name]?.trim();
    if (!v || !path.isAbsolute(v)) {
      continue;
    }
    const r = path.resolve(v);
    const key = process.platform === 'win32' ? r.toLowerCase() : r;
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(r);
    }
  }
  return roots;
}

/** What the host calls that older todo-vault releases lack (`refresh` came in v0.14.0, the others in v0.13.0). */
const NEEDED_METHODS = ['close', 'getDependencies', 'refresh'] as const;

/** The most items one `VaultService.listItems` call returns; core refuses a larger limit. */
const PAGE = 500;

/**
 * Every item `filter` matches, in work order, however many there are. One `listItems` call returns `PAGE` at most, so
 * this reads page after page. The pages are of one moment: core reads its index synchronously, and nothing is awaited
 * here, so no write or reload can land between two of them and drop or repeat an item.
 */
function listEvery(service: VaultService, filter: { project?: string; ready?: boolean } = {}): Item[] {
  const out: Item[] = [];
  for (;;) {
    const { total, items } = service.listItems({ ...filter, sort: 'work', limit: PAGE, offset: out.length });
    out.push(...items);
    if (!items.length || out.length >= total) {
      return out;
    }
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * How long `dispose()` waits for the work it was asked to let finish: as long as core waits for the vault's write lock.
 * VS Code itself ends the extension host 5 s after it asked the extensions to stop (1.151.1), so this is for work that hangs.
 */
const FINISH_WAIT_MS = 30_000;

/**
 * Of the `errors` a snapshot or a refresh reports, the one that says `items/` itself could not be listed, if any. Core
 * then keeps the items it had, so none of them is known to be as it is on disk.
 */
export const itemsUnlisted = (errors: readonly string[]): string | undefined => errors.find((e) => e.startsWith('items:'));

/**
 * The keys of the items whose files could not be read, of the `errors` a snapshot reports. Such a file may not tell its
 * key, so it goes by the file's name, in any case, as core does.
 */
export const unreadKeys = (errors: readonly string[]): string[] => errors.flatMap((e) => /^items[\\/](.+?)\.md: /.exec(e)?.[1].toUpperCase() ?? []);

/**
 * One per window. A view holds it with `acquire()` while it needs the vault and disposes that when it stops; the
 * vault is opened, and watched, only while at least one holder has it. The last release, a change of the folder
 * setting, `dispose()` and the extension's deactivate each close the service, which is final: the next open makes a new
 * one.
 */
export class AgentVaultHost {
  private modules?: VaultModules;
  /** The service of the vault being opened or open now. Never a closed one: `stop()` lets go of it before closing it. */
  private service?: VaultService;
  private holders = 0;
  private disposed = false;
  private isClosing = false;
  /** What `dispose()` lets finish first (`finishFirst`), until it has. */
  private readonly unfinished = new Set<Promise<unknown>>();
  private current: VaultHostState = { kind: 'closed' };
  /** Open and close steps, one at a time, in the order they were asked for. */
  private steps: Promise<void> = Promise.resolve();
  private readonly stateListeners = new Set<(state: VaultHostState) => void>();
  private readonly changeListeners = new Set<(snapshot: VaultSnapshot) => void>();
  /** Branch -> items, for the sessions' links (SA-437): built when the vault opens and on every change, dropped when it closes. */
  private linkIdx: LinkIndex | undefined;
  private readonly linkListeners = new Set<() => void>();
  /** Reads of an item's history under way: each runs git in the vault's folder, so `stop()` waits for them. */
  private readonly historyReads = new Set<Promise<unknown>>();
  /** The projects of the snapshot last received, while the vault is open. */
  private projectList: readonly ProjectSummary[] = [];

  constructor(private readonly deps: AgentVaultHostDeps) {}

  get state(): VaultHostState {
    return this.current;
  }

  /** Whether the service's watcher is running. */
  get watching(): boolean {
    return this.current.kind === 'open' && this.service !== undefined;
  }

  /** Whether host.cjs has been loaded in this window. */
  get loaded(): boolean {
    return this.modules !== undefined;
  }

  /**
   * Holds the vault open until the returned value is disposed. The first holder opens it (after the folder check);
   * the last one to let go stops the watcher. `whenSettled()` says how the open went.
   */
  acquire(): Disposable {
    if (this.disposed) {
      throw new Error('The agent vault host has been disposed.');
    }
    let held = true;
    if (++this.holders === 1) {
      this.step();
    }
    return {
      dispose: () => {
        if (!held) {
          return;
        }
        held = false;
        if (--this.holders === 0) {
          this.step();
        }
      },
    };
  }

  /** The folder setting changed: the old vault stops, and the new one is checked and opened if anyone holds the host. */
  folderChanged(): void {
    if (!this.disposed) {
      this.step(true);
    }
  }

  /** The state once every open and close asked for so far has finished. */
  async whenSettled(): Promise<VaultHostState> {
    await this.steps;
    return this.current;
  }

  onDidChangeState(listener: (state: VaultHostState) => void): Disposable {
    this.stateListeners.add(listener);
    return { dispose: () => void this.stateListeners.delete(listener) };
  }

  /** A fresh snapshot after each change on disk, this window's own writes included, while the vault is open. */
  onChanged(listener: (snapshot: VaultSnapshot) => void): Disposable {
    this.changeListeners.add(listener);
    return { dispose: () => void this.changeListeners.delete(listener) };
  }

  /**
   * Which items each branch names (SA-437), from the vault as last read: undefined while it is not open. A new object
   * after every change, so a cache keyed on it knows to start again.
   */
  get links(): LinkIndex | undefined {
    return this.linkIdx;
  }

  /** The link index was built again, or dropped. */
  onDidChangeLinks(listener: () => void): Disposable {
    this.linkListeners.add(listener);
    return { dispose: () => void this.linkListeners.delete(listener) };
  }

  /** `dispose()` has been called: nothing new is to begin. What it lets finish still can. */
  get closing(): boolean {
    return this.isClosing;
  }

  /**
   * Has `dispose()` wait for `work` with the vault still open: writes asked for before the window closes that have not
   * begun, which a closed vault would refuse. One that has begun needs no such call: `stop()` waits for it.
   */
  finishFirst(work: Promise<unknown>): void {
    this.unfinished.add(work);
    const over = () => void this.unfinished.delete(work);
    work.then(over, over);
  }

  /** Stops the watcher and lets go of every holder and listener. For the extension's deactivate. */
  async dispose(finishWaitMs = FINISH_WAIT_MS): Promise<void> {
    this.isClosing = true;
    if (this.unfinished.size) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.allSettled([...this.unfinished]), new Promise((resolve) => (timer = setTimeout(resolve, finishWaitMs)))]);
      clearTimeout(timer);
    }
    this.disposed = true;
    this.holders = 0;
    this.step();
    await this.steps;
    this.stateListeners.clear();
    this.changeListeners.clear();
    this.linkListeners.clear();
  }

  // ------------------------------------------------------------------ reads

  /**
   * The whole vault, every item in it (todo-vault 0.13.1 on; before, core stopped at 500), as it is on disk, queued
   * behind any write in flight. Core reads again only the files that changed (0.14.0), and an unchanged item is the same
   * object in every snapshot, so nothing in one may be changed in place. Fails if the vault is let go of meanwhile, so
   * it never answers for one no longer open.
   */
  snapshot(): Promise<VaultSnapshot> {
    const service = this.open();
    return this.whileOpen(service, service.snapshot());
  }

  /** What `read`, a read of `service`, gives, unless that vault was let go of meanwhile. */
  private async whileOpen<T>(service: VaultService, read: Promise<T>): Promise<T> {
    const result = await read;
    if (this.service !== service) {
      // `open()` says why, if none is open.
      this.open();
      throw new Error('The agent vault was closed while it was being read.');
    }
    return result;
  }

  /**
   * The ready set: what `vault_ready` lists, by core's own `isReady` and in its work order (due date, priority, key).
   * The one place the views get the ready set from, so core's `VaultService.prime` can take its place here alone.
   */
  ready(project?: string): Item[] {
    return listEvery(this.open(), { ...(project ? { project } : {}), ready: true });
  }

  /**
   * Every item, in the order `snapshot()` has them, as core last had them in memory: this window's own writes included,
   * and nothing read from disk.
   */
  items(): Item[] {
    return listEvery(this.open());
  }

  /** Every project, archived ones (`hidden`) included, as of the last change to the vault; nothing is read from disk. */
  projects(): readonly ProjectSummary[] {
    this.open();
    return this.projectList;
  }

  /** The item, or undefined for a key that names nothing. */
  item(key: string): Item | undefined {
    return this.open().read((v) => (v.hasItem(key) ? v.getItem(key) : undefined));
  }

  /** Its children, its backlinks, and the status of each item its links name. */
  related(key: string): RelatedItems {
    return this.open().getRelated(key);
  }

  /**
   * Each key in its `dependsOn`, with the item it names, or undefined for a key that names nothing (unmet). Which keys
   * is `VaultService.getDependencies`'s answer; the whole item is looked up because its rows carry no type.
   */
  dependencies(key: string): Array<{ key: string; item: Item | undefined }> {
    return this.item(key) ? this.open().getDependencies(key).dependencies.map((d) => ({ key: d.key, item: this.item(d.key) })) : [];
  }

  /** The items whose `dependsOn` names this one, in work order (`VaultService.getDependencies`). */
  dependents(key: string): Item[] {
    if (!this.item(key)) {
      return [];
    }
    return this.open()
      .getDependencies(key)
      .dependents.map((k) => this.item(k))
      .filter((i): i is Item => i !== undefined);
  }

  /** Whether the item is ready, by core's rule. False for a key that names nothing. */
  isReady(key: string): boolean {
    return this.open().read((v) => v.hasItem(key) && v.isReady(v.getItem(key)));
  }

  /** The item's file in the open vault, for any key (whether or not an item has it). */
  itemPath(key: string): string {
    return this.open().read((v) => v.itemPath(key));
  }

  /**
   * The item as it is on disk now, for the check just before a write (SA-436). Brings the whole vault in memory up to
   * date with the disk, queued behind any write in flight, without the git status a snapshot asks for (SA-526). `item` is
   * undefined for a key that names nothing. Core reports most of what it could not read rather than failing: this fails
   * when `items/` could not be listed or `<key>.md` could not be read, so such an item is not taken for a deleted one, nor
   * an old copy for the one on disk. An item in a file of another name (`foo.md`) that can't be read does come back
   * undefined, as if deleted: its key is not known then. `others` are keys whose files must be readable too.
   */
  async fresh(key: string, others: readonly string[] = []): Promise<{ item: Item | undefined }> {
    const service = this.open();
    const { errors } = await this.whileOpen(service, service.refresh());
    const unlisted = itemsUnlisted(errors);
    if (unlisted) {
      throw new Error(`The agent vault could not be read. ${unlisted}`);
    }
    for (const k of [key, ...others]) {
      const own = `${path.join('items', `${k}.md`)}: `;
      const unread = errors.find((e) => e.startsWith(own));
      if (unread) {
        throw new Error(`${k} is in the agent vault, but its file could not be read. ${unread}`);
      }
    }
    return { item: this.item(key) };
  }

  /**
   * The item's latest `limit` changes from the vault's git history (SA-520), not queued behind writes. Undefined when
   * the vault was closed, or another one opened, before the answer came, or when the key names nothing.
   */
  async history(key: string, limit: number): Promise<ItemHistory | undefined> {
    const service = this.open();
    const item = this.item(key);
    if (this.current.kind !== 'open' || !item) {
      return undefined;
    }
    const read = readItemHistory(service, this.current.root, item, limit, () => this.service === service);
    this.historyReads.add(read);
    try {
      return await read;
    } finally {
      this.historyReads.delete(read);
    }
  }

  /** An attachment's stored path as an absolute path (core resolves one stored inside the vault against its folder). */
  resolveAttachment(stored: string): string {
    return this.open().resolveAttachment(stored);
  }

  /** rules.cjs as the host loaded it, for the views' ordering and grouping. Only while the vault is open. */
  rules(): VaultRules {
    this.open();
    if (!this.modules) {
      throw new Error('The agent vault is not open: the bundle is not loaded.');
    }
    return this.modules.rules;
  }

  /** The statuses the workflow lets an item move to from `status`. */
  allowedMoves(status: Status): readonly Status[] {
    this.open();
    return this.modules?.rules.TRANSITIONS[status] ?? [];
  }

  // ----------------------------------------------------------------- writes
  // Each goes through VaultService's queue and takes the vault's cross-process write lock (todo-vault 0.12.0), which
  // re-reads the item from disk under the lock before it writes. A write can wait up to 30 s for another process to
  // let go, then fails with a VaultError that names the lock folder. One whose item's file can't be read then is refused
  // with a VaultError that names the file and why (0.15.0).

  /**
   * Adds a project (SA-875) to the vault at `root`; refused when that isn't the open one by now. Core reads the projects
   * again under the write lock and refuses a key one has, archived or not. `projects()` has it only after the next
   * snapshot.
   */
  async createProject(root: string, project: { key: string; name: string }): Promise<void> {
    const service = this.open();
    if (this.current.kind !== 'open' || this.current.root !== root) {
      throw new Error('Another agent vault is open by now.');
    }
    await service.createProject(project);
  }

  transition(key: string, status: Status): Promise<Item> {
    return this.open().transition(key, status);
  }

  /**
   * Ranks the item between two of its project (SA-527); with neither named, last. Core also ranks the items before that
   * place that have no rank yet, and gives only the moved one a new `updated` (0.15.0).
   */
  moveItem(key: string, position: { after?: string; before?: string }): Promise<Item> {
    return this.open().moveItem(key, position);
  }

  updateItem(key: string, patch: ItemPatch): Promise<Item> {
    return this.open().updateItem(key, patch);
  }

  /**
   * Appends a comment signed `author` (SA-454). The author is required here, and passed as VaultService's third
   * argument, which only todo-vault 0.12.0's types have: against v0.11.0's, whose host signed every comment "me" (a
   * comment the protocol forbids), this does not compile.
   */
  addComment(key: string, body: string, author: string): Promise<Item> {
    return this.open().addComment(key, body, author);
  }

  addLink(key: string, link: { type: LinkType; target: string; label?: string }): Promise<Item> {
    return this.open().addLink(key, link);
  }

  removeLink(key: string, link: LinkRow): Promise<Item> {
    return this.open().removeLink(key, link);
  }

  relabelLink(key: string, link: LinkRow, newLabel: string): Promise<Item> {
    return this.open().relabelLink(key, link, newLabel);
  }

  // -------------------------------------------------------------- internals

  /** The service, when the vault is open; otherwise throws, saying why. */
  private open(): VaultService {
    const s = this.current;
    if (s.kind === 'open' && this.service) {
      return this.service;
    }
    switch (s.kind) {
      case 'refused':
        throw new Error(`The agent vault is not open. ${s.reason}`);
      case 'failed':
        throw new Error(`The agent vault ${s.root} could not be opened: ${s.message}`);
      case 'opening':
        throw new Error(`The agent vault ${s.root} is still opening.`);
      default:
        throw new Error('The agent vault is not open: no view holds it.');
    }
  }

  /** Builds the link index from a snapshot (or drops it), and says so. */
  private setLinks(snapshot: VaultSnapshot | undefined): void {
    try {
      this.linkIdx = snapshot === undefined ? undefined : buildLinkIndex(Array.isArray(snapshot?.items) ? snapshot.items : []);
    } catch (err) {
      this.linkIdx = undefined;
      this.deps.log(`Agent vault: could not link sessions to items: ${message(err)}`);
    }
    for (const l of [...this.linkListeners]) {
      try {
        l();
      } catch (err) {
        this.deps.log(`Agent vault: a link listener failed: ${message(err)}`);
      }
    }
  }

  private setState(next: VaultHostState): void {
    this.current = next;
    if (next.kind !== 'open') {
      this.projectList = [];
    }
    if (next.kind !== 'open' && this.linkIdx) {
      this.setLinks(undefined);
    }
    for (const l of [...this.stateListeners]) {
      try {
        l(next);
      } catch (err) {
        this.deps.log(`Agent vault: a state listener failed: ${message(err)}`);
      }
    }
  }

  /** Queues one step that brings the vault in line with the holders and the setting; `reopen` for a new folder. */
  private step(reopen = false): void {
    this.steps = this.steps.then(() => this.apply(reopen)).catch((err) => this.deps.log(`Agent vault: ${message(err)}`));
  }

  /**
   * Closes the service (SA-467): `close()` stops the watcher, then waits for the work already started, a reload's git
   * processes in the vault's folder included, so stop, dispose and deactivate return only once the folder is no longer
   * in use. A write waiting on the vault's write lock can hold that up for 30 s.
   *
   * A closed service refuses every call, and its synchronous readers throw. So callers set a state other than `open`
   * first, and the service is let go of before it closes: a late refresh gets this host's own "not open" instead.
   */
  private async stop(): Promise<void> {
    const service = this.service;
    this.service = undefined;
    await service?.close();
    await Promise.allSettled([...this.historyReads]);
  }

  private async apply(reopen: boolean): Promise<void> {
    if (this.holders === 0 || this.disposed) {
      if (this.disposed && this.current.kind === 'open') {
        // The window is closing, which no hold outlives. An edit may be re-reading its item just before it writes: stay
        // open until the reads already queued are done, so its write is accepted, and `stop()` then waits for it.
        await this.service?.listScratch().catch(() => undefined);
      }
      if (this.current.kind !== 'closed') {
        this.setState({ kind: 'closed' });
      }
      await this.stop();
      return;
    }
    const folder = this.deps.folder().trim();
    const folderState = vaultFolderState(folder, this.deps.probe);
    if (!(folderState === 'ok' || (folderState === 'no-protocol' && this.deps.personalOk(folder)))) {
      const reason = vaultFolderProblem(folderState, folder) ?? '';
      this.deps.log(`Agent vault: not opened. ${reason}`);
      this.setState({ kind: 'refused', folderState, reason });
      await this.stop();
      return;
    }
    const root = path.resolve(folder);
    if (!reopen && this.current.kind === 'open' && this.current.root === root) {
      return;
    }
    this.setState({ kind: 'opening', root });
    // The vault it had, if any, is finished with before the next one opens.
    await this.stop();
    try {
      this.service = this.createService();
      const snapshot = await this.service.open(root);
      this.deps.log(`Agent vault: opened ${root}.`);
      this.projectList = snapshot.projects;
      this.setState({ kind: 'open', root });
      this.setLinks(snapshot);
    } catch (err) {
      await this.stop();
      this.deps.log(`Agent vault: ${root} could not be opened: ${message(err)}`);
      this.setState({ kind: 'failed', root, message: message(err) });
    }
  }

  /** host.cjs and rules.cjs, loaded once per window; refuses a host.cjs older than the methods this class calls. */
  private loadModules(): VaultModules {
    if (!this.modules) {
      const modules = this.deps.load();
      const missing = NEEDED_METHODS.filter((m) => typeof modules.host.VaultService.prototype[m] !== 'function');
      if (missing.length) {
        throw new Error(`the bundled ${BUNDLED_HOST_PATH} has no VaultService.${missing.join(' or ')}; it is older than SessionsAI needs.`);
      }
      this.modules = modules;
    }
    return this.modules;
  }

  private createService(): VaultService {
    const service = new (this.loadModules().host.VaultService)({
      log: (msg, err) => this.deps.log(`Agent vault: ${msg} ${message(err)}`),
    });
    // Nothing here attaches files, so no copy can happen; this is the second guard for when something does.
    service.useSyncedRoots(syncedRootsFromEnv(this.deps.env ?? process.env));
    service.onChanged((snapshot) => {
      if (this.current.kind !== 'open') {
        return;
      }
      this.projectList = snapshot.projects;
      this.setLinks(snapshot);
      for (const l of [...this.changeListeners]) {
        try {
          l(snapshot);
        } catch (err) {
          this.deps.log(`Agent vault: a change listener failed: ${message(err)}`);
        }
      }
    });
    return service;
  }
}
