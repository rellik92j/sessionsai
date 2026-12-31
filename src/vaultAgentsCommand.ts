import { statSync } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { listAgents } from './agents';
import { normalizePath } from './format';
import { baseProblem, Blanks, checkRepo, RepoDefaults, repoDefaults, RepoState, repoState, Role, ROLES, roleFiles, roleTexts, writeRoles } from './vaultAgents';
import { addRules, Refusal, RuleOffer, ruleOffer, rulesJson } from './vaultAgentRules';
import type { AgentVaultHost } from './vaultHost';
import { FolderProbe, GIVE_TO_SESSIONS_SETTING, VAULT_FOLDER_SETTING } from './vaultServer';
import { projectEntry, withProjectEntry, WORKER_PROJECTS_SETTING } from './vaultWorker';
import { pickRepoFolder } from './vaultWorkerStart';

/** Add Agents to a Repo… (SA-500): in the Command Palette and the Agent Vault view's … menu once a vault folder is set, and in the message after a vault is created. */
export const ADD_AGENTS_COMMAND = 'claudeSessions.vault.addAgents';

const TITLE = 'Add Agents to a Repo';
const ADD = 'Add';
const ANOTHER = 'Pick Another Folder';
const WORKER: Role = 'worker';
const ADD_RULES = 'Add Rules';
const COPY_RULES = 'Copy Rules';
/** What the rules are for, in every message about them. */
const RULES = 'The rules that ask before a merge, release or publish';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const config = () => vscode.workspace.getConfiguration('claudeSessions');
const vaultSetting = () => (config().get<string>(VAULT_FOLDER_SETTING, '') ?? '').trim();
/** "a", "a and b", "a, b and c". */
const list = (words: readonly string[]) => [words.slice(0, -1).join(', '), words.at(-1)].filter(Boolean).join(' and ');
const fileNames = (paths: readonly string[]) => list(paths.map((p) => path.basename(p)));

/** Everything the user should know before Add, in words. */
export function confirmation(o: {
  blanks: Blanks;
  state: RepoState;
  repo: string;
  remote: boolean;
  /** Whether the GitHub CLI answered. Only asked of a repo with a remote. */
  gh: boolean;
  /** Whether the vault has a PROTOCOL.md. */
  protocol: boolean;
  giveToSessions: boolean;
}): string {
  const { state, blanks } = o;
  const added = state.files.filter((f) => !f.exists).map((f) => f.role);
  const { roles: ignored, rule } = state.ignored;
  const by = rule ? ` (${rule})` : '';
  const allIgnored = ignored.length === added.length;
  const inRepo = (file: string) => path.relative(o.repo, file).replace(/\\/g, '/');
  const git = !ignored.length
    ? 'Git will show the new files. Commit them to share them: everyone who has the repo then gets them.'
    : allIgnored
      ? `Git ignores the new files${by}, so they stay on this computer.`
      : `Git ignores ${list(ignored.map((r) => `${r}.md`))}${by}, and will show the rest as new files.`;
  const notes = [
    ...(state.agentsInGit
      ? [`The repo has agents in Git already, and a worker then finds only the ones that are committed. Commit these before you start a worker${ignored.length ? ', with git add -f for the ignored ones' : ''}.`]
      : []),
    ...state.elsewhere.map((e) => `The repo already has an agent named ${e.role}, in ${inRepo(e.file)}. Claude Code uses only one of two agents with the same name, so rename one.`),
    ...state.otherName.filter((r) => !state.elsewhere.some((e) => e.role === r)).map((r) => `The ${r}.md that is there holds no agent named ${r}.`),
    ...(state.hides.length ? [`In this repo, ${state.hides.length > 1 ? 'these take' : 'this takes'} the place of your own ${list(state.hides)} agent${state.hides.length > 1 ? 's' : ''}.`] : []),
    ...(!o.remote
      ? ['The repo has no remote, so a worker stops at a commit on its own branch, and you merge it.']
      : o.gh
        ? []
        : ['The GitHub CLI (gh) did not answer, and without it a worker stops at a commit on its own branch, and you merge it.']),
    ...(o.protocol ? [] : ['The agent vault has no PROTOCOL.md, so the agents get no rules for how to work in it.']),
    ...(o.giveToSessions ? [] : ['Sessions SessionsAI starts are not given the agent vault yet, and the agents need it. Start a Worker offers to turn that on.']),
  ];
  return [
    ...state.files.map((f) => `• ${f.path} (${f.exists ? 'already there, stays as it is' : 'new'})`),
    '',
    `They work on the vault's project ${blanks.key}, start from the branch ${blanks.base}, and ${blanks.tests ? `test with ${blanks.tests}` : "look for the tests in the repo's own instructions"}.`,
    '',
    git,
    ...notes.flatMap((n) => ['', n]),
  ].join('\n');
}

/** Everything the user should know before Add Rules, in words. */
export function ruleConfirmation(offer: RuleOffer): string {
  // One line a command, naming both of its rules, or the one that is missing.
  const lines = new Map<string, string[]>();
  for (const rule of offer.missing) {
    const command = rule.slice(rule.indexOf('('));
    lines.set(command, [...(lines.get(command) ?? []), rule]);
  }
  const { git } = offer;
  const inGit =
    git.kind === 'tracked'
      ? 'Git tracks this file. Once you commit the change, everyone who has the repo gets the rules.'
      : git.kind === 'untracked'
        ? 'Git will show it as a new file. If you commit it, everyone who has the repo gets the rules.'
        : `Git ignores this file${git.rule ? ` (${git.rule})` : ''}, so the rules stay on this computer.`;
  return [
    'The agents are told to leave these to you, but nothing enforces that. These rules would go under permissions.ask in',
    `${offer.file} (${offer.isNew ? 'new file' : 'only these lines are added'})`,
    '',
    ...[...lines.values()].map((rules) => `• ${rules.join(' and ')}`),
    '',
    ...(offer.publishes ? [] : ["Nothing at the repo's root says how it publishes, so there is no rule for that.", '']),
    'Claude Code then asks before it runs a command that starts like one of these in this repo, in every permission mode and in your own sessions too. Where it can\'t ask, it refuses.',
    '',
    inGit,
    '',
    `The same thing written another way gets past them: inside sh -c "…", by the full path of gh, through gh api, or in a script such as npm run release.${offer.publishes ? ' The list may not have every way this repo publishes.' : ''}`,
  ].join('\n');
}

export interface AgentAdderDeps {
  /** The extension's folder, for the templates. */
  extensionRoot: string;
  host: AgentVaultHost;
  probe: FolderProbe;
  /** The user's own agents folder. */
  userAgents: () => string;
  /** The workspace's folders, and those sessions worked on the project's items in. */
  folderCandidates: (project: string) => string[];
  /** Runs the GitHub CLI; rejects when it can't. */
  gh: (args: string[], cwd: string) => Promise<string>;
  log: (line: string) => void;
}

/** The questions, the confirmation and what comes after. Until Add is clicked, leaving any step changes nothing. */
export class AgentAdder {
  private running = false;

  constructor(private readonly deps: AgentAdderDeps) {}

  /** One at a time: the command run again while it asks something does nothing. */
  async run(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await this.ask();
    } catch (err) {
      this.deps.log(`Add agents: ${message(err)}`);
      void vscode.window.showErrorMessage(`The agents could not be added. ${message(err)}`);
    } finally {
      this.running = false;
    }
  }

  private async ask(): Promise<void> {
    const setting = vaultSetting();
    const vault = await this.vault();
    if (!vault) {
      return;
    }
    const { root, project } = vault;
    const place = await this.pickRepo(project, root);
    if (!place) {
      return;
    }
    const { repo, dir } = place;
    if (roleFiles(dir).every((f) => f.exists)) {
      const rules = await this.offerRules(repo, root, 'Nothing was added: the agents are there already.');
      void vscode.window.showInformationMessage(
        `${dir} already has ${list(ROLES.map((r) => `${r}.md`))}, so nothing was added. For a fresh copy of one, rename or delete it and run ${TITLE}… again.${rules ?? ` The repo's settings have the rules that ask before a merge, release or publish.`}`,
      );
      return;
    }
    const defaults = await repoDefaults(repo);
    const blanks = await askBlanks(project, defaults);
    if (!blanks) {
      return;
    }
    const texts = await roleTexts(this.deps.extensionRoot, blanks, { way: 'pull-requests' });
    const [state, gh] = await Promise.all([repoState(repo, dir, this.deps.userAgents()), defaults.remote ? this.deps.gh(['--version'], repo).then(() => true, () => false) : false]);
    const answer = await vscode.window.showInformationMessage(
      `Add agents for ${project} to ${repo}?`,
      {
        modal: true,
        detail: confirmation({
          blanks,
          state,
          repo,
          remote: defaults.remote,
          gh,
          protocol: this.deps.probe.isFile(path.join(root, 'PROTOCOL.md')),
          giveToSessions: config().get<boolean>(GIVE_TO_SESSIONS_SETTING, false) === true,
        }),
      },
      ADD,
    );
    if (answer !== ADD) {
      return;
    }
    // The boxes can stay open for as long as the user likes.
    const now = await this.check(repo, root);
    if (vaultSetting() !== setting || 'refused' in now || now.dir !== dir) {
      throw new Error('The repo or the agent vault folder setting changed in the meantime. Nothing was added.');
    }
    const roles = state.files.filter((f) => !f.exists).map((f) => f.role);
    const done = await writeRoles(dir, roles, texts);
    this.deps.log(`Add agents: ${dir}: added ${fileNames(done.added) || 'none'}${done.kept.length ? `; kept ${fileNames(done.kept)}` : ''}${done.failed ? `; failed on ${done.failed.file}: ${done.failed.reason}${done.failed.stuck ? `; its part is still there: ${done.failed.stuck}` : ''}` : ''}`);
    const kept = done.kept.length ? ` ${fileNames(done.kept)} ${done.kept.length > 1 ? 'were' : 'was'} there by then, and ${done.kept.length > 1 ? 'stay as they are' : 'stays as it is'}.` : '';
    const added = done.added.length ? `Added ${fileNames(done.added)} to ${dir}.` : `Nothing was added to ${dir}.`;
    if (done.failed) {
      const left = done.left.length ? ` ${fileNames(done.left)} ${done.left.length > 1 ? 'were' : 'was'} not tried.` : '';
      // Run again, the command would keep that part as a file that is already there.
      const again = done.failed.stuck
        ? `Part of ${path.basename(done.failed.file)} is still there and could not be removed: ${done.failed.stuck}. Delete ${done.failed.file} yourself, then run ${TITLE}… again to add the rest.`
        : `Run ${TITLE}… again to add the rest.`;
      void vscode.window.showErrorMessage(`${added}${kept} ${path.basename(done.failed.file)} could not be written: ${done.failed.reason}.${left} ${again}`);
      return;
    }
    const commit = done.added.length && state.agentsInGit ? ' Commit them before you start a worker.' : '';
    const rules = (await this.offerRules(repo, root, done.added.length ? 'The agents are added.' : 'Nothing was added: the agents were there by then.')) ?? '';
    void this.offerWorker(`${added}${kept}${commit}${rules}`, project, repo, setting).catch((err) => {
      this.deps.log(`Add agents: ${message(err)}`);
      void vscode.window.showErrorMessage(`The claudeSessions.${WORKER_PROJECTS_SETTING} setting could not be changed: ${message(err)}`);
    });
  }

  /**
   * Offers the rules that have Claude Code ask before a merge, release or publish (SA-600), if the repo's settings don't
   * have them all. `before` is what became of the agents, which the box says first. What came of it, for the command's
   * last message: '' after Not Now, undefined when there is nothing to add. Never fails: the agents are there by now.
   */
  private async offerRules(repo: string, vault: string, before: string): Promise<string | undefined> {
    try {
      const unsaved = (file: string) => vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.scheme === 'file' && normalizePath(d.uri.fsPath) === normalizePath(file));
      const offer = await ruleOffer(repo, unsaved);
      const { file, missing } = offer;
      if (!missing.length) {
        return undefined;
      }
      if (offer.refused) {
        return await this.rulesByHand(offer, offer.refused, before);
      }
      const answer = await vscode.window.showInformationMessage(
        `${before} Also have Claude Code ask before a merge, release or publish?`,
        { modal: true, detail: ruleConfirmation(offer) },
        { title: ADD_RULES },
        // In place of VS Code's own Cancel, which could read as undoing the agents.
        { title: 'Not Now', isCloseAffordance: true },
      );
      if (answer?.title !== ADD_RULES) {
        return '';
      }
      // The box can stay open for as long as the user likes.
      const now = await this.check(repo, vault);
      if ('refused' in now || normalizePath(now.repo) !== normalizePath(repo)) {
        throw new Error('The repo changed in the meantime.');
      }
      const done = await addRules(file, missing, unsaved);
      if ('why' in done) {
        return await this.rulesByHand(offer, done, before);
      }
      const n = done.added.length;
      this.deps.log(`Add agents: ${file}: added ${done.added.join(', ') || 'no rules, they were there by then'}`);
      return n ? ` Added ${n} rule${n > 1 ? 's' : ''} to ${file}.` : ` ${RULES} were in ${file} by then.`;
    } catch (err) {
      this.deps.log(`Add agents: the rules: ${message(err)}`);
      return ` ${RULES} were not added: ${message(err).replace(/\.$/, '')}.`;
    }
  }

  /** Says why the settings file is left as it is, and gives the rules to paste. */
  private async rulesByHand(offer: RuleOffer, refusal: Refusal, before: string): Promise<string> {
    this.deps.log(`Add agents: ${offer.file} ${refusal.why}, so no rules were added`);
    const json = rulesJson(offer.missing);
    const detail = [
      `${offer.file} ${refusal.why}.${refusal.broken ? ' Claude Code can\'t read it either, so no setting in it works now.' : ''} It was left as it is.`,
      'To have Claude Code ask first, add these under permissions.ask there yourself:',
      json,
    ].join('\n\n');
    if ((await vscode.window.showWarningMessage(`${before} ${RULES} can't be added.`, { modal: true, detail }, COPY_RULES)) === COPY_RULES) {
      await vscode.env.clipboard.writeText(json);
    }
    return ` ${RULES} were not added.`;
  }

  /** The vault's root and the project the agents are for: asked only when there are several. Undefined when there is none, which is said. */
  private async vault(): Promise<{ root: string; project: string } | undefined> {
    const { host } = this.deps;
    const hold = host.acquire();
    let root: string;
    let projects: Array<{ key: string; name: string }>;
    try {
      const state = await host.whenSettled();
      if (state.kind !== 'open') {
        const why = state.kind === 'refused' ? state.reason : state.kind === 'failed' ? state.message : 'It is still opening.';
        void vscode.window.showWarningMessage(`No agents were added: the agent vault is not open. ${why}`);
        return undefined;
      }
      root = state.root;
      projects = host.projects().filter((p) => !p.hidden);
    } finally {
      hold.dispose();
    }
    if (!projects.length) {
      void vscode.window.showWarningMessage('No agents were added: the agent vault has no project for them to work on. Ask an agent that has the vault to create one, then try again.');
      return undefined;
    }
    if (projects.length === 1) {
      return { root, project: projects[0].key };
    }
    const picked = await vscode.window.showQuickPick(
      projects.map((p) => ({ label: p.key, description: p.name })),
      { title: `${TITLE}: project`, placeHolder: 'The project of the agent vault these agents will work on', matchOnDescription: true, ignoreFocusOut: true },
    );
    return picked && { root, project: picked.label };
  }

  private check(folder: string, vault: string) {
    return checkRepo(folder, { probe: this.deps.probe, vault, userAgents: this.deps.userAgents() });
  }

  /** Start a Worker's folder picker, with the project's saved folder first, again after a folder that can't be used. */
  private async pickRepo(project: string, vault: string): Promise<{ repo: string; dir: string } | undefined> {
    const saved = projectEntry(config().get<unknown>(WORKER_PROJECTS_SETTING), project).folder;
    for (;;) {
      const picked = await pickRepoFolder(
        {
          folderCandidates: (p) => [...(saved ? [saved] : []), ...this.deps.folderCandidates(p)],
          isDirectory: (p) => !!statSync(p, { throwIfNoEntry: false })?.isDirectory(),
          pick: (rows, opts) => Promise.resolve(vscode.window.showQuickPick(rows, { ...opts, matchOnDescription: true, ignoreFocusOut: true })),
          chooseFolder: async (title) =>
            (await vscode.window.showOpenDialog({ title, canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Choose Folder' }))?.[0]?.fsPath,
        },
        project,
        TITLE,
      );
      if (!picked) {
        return undefined;
      }
      const found = await this.check(picked, vault);
      if (!('refused' in found)) {
        return found;
      }
      if ((await vscode.window.showWarningMessage(`${picked} can't be used.`, { modal: true, detail: `${found.refused} Nothing was changed.` }, ANOTHER)) !== ANOTHER) {
        return undefined;
      }
    }
  }

  /** Says `done`, and offers to start the project's workers as the new agent, unless they are already. Only the click saves that. */
  private async offerWorker(done: string, project: string, repo: string, setting: string): Promise<void> {
    const now = projectEntry(config().get<unknown>(WORKER_PROJECTS_SETTING), project);
    const saved = now.agent === WORKER && !!now.folder && normalizePath(now.folder) === normalizePath(repo);
    // A worker.md that was there may hold an agent of another name.
    const there = (await listAgents(repo, this.deps.userAgents())).some((a) => a.scope === 'project' && a.name === WORKER);
    if (saved || !there) {
      void vscode.window.showInformationMessage(done);
      return;
    }
    const USE = `Use for ${project}'s Workers`;
    const before = now.agent ? ` in place of ${now.agent}${now.folder && normalizePath(now.folder) !== normalizePath(repo) ? ` in ${now.folder}` : ''}` : now.folder && normalizePath(now.folder) !== normalizePath(repo) ? ` in place of ${now.folder}` : '';
    if ((await vscode.window.showInformationMessage(`${done} Start ${project}'s workers in this repo as ${WORKER} from now on${before}?`, USE)) !== USE) {
      return;
    }
    if (vaultSetting() !== setting) {
      // The message can stay up for a long time, and another vault may have a project with this key.
      void vscode.window.showWarningMessage('Nothing was saved: the agent vault folder setting has changed since.');
      return;
    }
    await config().update(WORKER_PROJECTS_SETTING, withProjectEntry(config().get<unknown>(WORKER_PROJECTS_SETTING), project, { folder: repo, agent: WORKER }), vscode.ConfigurationTarget.Global);
  }
}

/** The base branch and the test command. Undefined when either box is left. */
async function askBlanks(key: string, defaults: RepoDefaults): Promise<Blanks | undefined> {
  const base = await vscode.window.showInputBox({
    title: `${TITLE}: base branch`,
    prompt: 'The branch workers start from, and their pull requests go into.',
    value: defaults.base,
    ignoreFocusOut: true,
    validateInput: (v) => baseProblem(v, defaults.branches),
  });
  if (base === undefined) {
    return undefined;
  }
  const tests = await vscode.window.showInputBox({
    title: `${TITLE}: test command`,
    prompt: "The command that runs the repo's tests. Leave it empty to have the agents look in the repo's own instructions.",
    placeHolder: 'npm test',
    value: defaults.tests,
    ignoreFocusOut: true,
  });
  return tests === undefined ? undefined : { key, base: base.trim(), tests: tests.replace(/\s+/g, ' ').trim() };
}
