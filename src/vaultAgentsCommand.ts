import { statSync } from 'fs';
import { readFile } from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { listAgents } from './agents';
import { lacksServer, parseCopilotAgent } from './copilotAgents';
import { normalizePath } from './format';
import { baseProblem, Blanks, checkRepo, HowWork, howWorkIn, keysNamed, list, Live, namedIn, Place, RepoDefaults, repoDefaults, repoOf, RepoState, repoState, Role, ROLES, roleFiles, roleTexts, RoleWork, sameFolder, Way, waysFor, workByRole, writeRoles } from './vaultAgents';
import { addRules, commandsProblem, InGit, namedRules, Refusal, RuleOffer, ruleOffer, rulesJson, typedCommands, Unsaved } from './vaultAgentRules';
import { HookOffer, hookOffer, writeHook } from './vaultCopilotHook';
import { aboutFolder, agentsFor, fileNames as roleFileNames, FolderRow, FolderUses, VaultProject } from './vaultFolderUse';
import type { AgentVaultHost } from './vaultHost';
import { AGENT_VAULT_SERVER, FolderProbe, GIVE_TO_SESSIONS_SETTING, VAULT_FOLDER_SETTING } from './vaultServer';
import { readAgents } from './vaultTailor';
import { mainCheckoutOf, projectEntry, withProjectEntry, WORKER_PROJECTS_SETTING } from './vaultWorker';
import { pickRepoFolder } from './vaultWorkerStart';

/** Add Agents to a Repo… (SA-500): in the Command Palette and the Agent Vault view's … menu once a vault folder is set, and in the message after a vault is created. */
export const ADD_AGENTS_COMMAND = 'claudeSessions.vault.addAgents';
/** Add a Project to the Agent Vault… (SA-875, vaultProjectCommand.ts), which the message for a vault with no project offers. */
export const ADD_PROJECT_COMMAND = 'claudeSessions.vault.addProject';

const TITLE = 'Add Agents to a Repo';
const ADD = 'Add';
const ANOTHER = 'Pick Another Folder';
const VAULT_CHANGED = 'The agent vault folder setting changed in the meantime. Nothing was added.';
const ANOTHER_WAY = 'Choose Another Way';
const TAILOR = 'Tailor with Claude…';
const WORKER: Role = 'worker';
const ADD_RULES = 'Add Rules';
const COPY_RULES = 'Copy Rules';
const ADD_BOTH = 'Add for Both';
const ONLY_CLAUDE = 'Only Claude Code';
const MOVE = 'Move Here';
const ADD_HOOK = 'Add Hook';
const COPY_HOOK = 'Copy Hook';
/** In place of VS Code's own Cancel, which could read as undoing the agents. */
const NOT_NOW: vscode.MessageItem = { title: 'Not Now', isCloseAffordance: true };
/** What the rules of `offer` ask before: only what can be done from `place`. */
function askedBefore({ merges, publishes, named }: RuleOffer, { git }: Pick<Place, 'git'>): string {
  const words = [...(merges ? ['merge'] : []), ...(git === 'none' ? [] : ['release']), ...(git === 'none' && !publishes ? [] : ['publish']), ...(named.length ? ['command you named'] : [])];
  return `a ${[words.slice(0, -1).join(', '), words.at(-1)].filter(Boolean).join(' or ')}`;
}

/** The ways of working as the question has them. */
const WAY_ROWS: Record<Way, { label: string; detail: string }> = {
  'pull-requests': { label: 'Pull requests', detail: 'Each item gets a branch and a worktree of its own, and ends in a pull request. It is merged after your yes.' },
  'local-branches': { label: 'Local branches', detail: 'Each item gets a branch and a worktree of its own on this computer. It is merged after your yes, and nothing is pushed.' },
  'in-the-folder': { label: 'In the folder', detail: 'Agents change the files in the folder itself, one worker at a time. No branch, no pull request, and Git is not needed.' },
};
/** What an agent may do to a live system, as the question has it: the first is the safer one. */
const LIVE_ROWS: ReadonlyArray<{ label: string; detail: string; live: Live }> = [
  { live: 'ask', label: 'Ask before each change', detail: 'The agent prepares the exact command, a check and a way back, and waits for your yes.' },
  { live: 'auto', label: "Leave it to Claude Code's permission mode", detail: 'The agent makes the changes its item asks for by itself. Claude Code may ask you nothing, as in Auto mode.' },
];

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const config = () => vscode.workspace.getConfiguration('claudeSessions');
const vaultSetting = () => (config().get<string>(VAULT_FOLDER_SETTING, '') ?? '').trim();
/** Whether the folder setting still names the vault at `root`, as `AgentVaultHost` has it. */
export const isVaultNow = (root: string): boolean => vaultSetting() !== '' && path.resolve(vaultSetting()) === root;
const fileNames = (paths: readonly string[]) => list(paths.map((p) => path.basename(p)));

/** What the chosen way means in this folder, in words. `gh` as in `confirmation`. */
export function wayMeans(how: HowWork, place: Place, base: string, gh: boolean): string {
  const chosen = `How work is done here: ${WAY_ROWS[how.way].label}.`;
  if (how.way === 'pull-requests') {
    const missing = !place.remote ? 'The repo has no remote' : gh ? '' : 'The GitHub CLI (gh) did not answer';
    return `${chosen} Each item gets a branch from ${base} and a pull request into it. ${missing ? `${missing}, and without it a worker stops at a commit on its own branch, and you merge it.` : 'It is merged after your yes.'}`;
  }
  const work =
    how.way === 'local-branches'
      ? `Each item gets a branch from ${base} on this computer, and is merged into ${base} after your yes. ${place.remote ? "Nothing is pushed to the repo's remote." : 'Nothing is pushed.'}`
      : `Agents change the files in ${place.repo} directly, one worker at a time. ${place.git === 'none' ? 'The folder has no Git, so no earlier version of a file is kept.' : 'They commit their own files on the branch that is checked out there.'}`;
  const live =
    how.live === 'ask'
      ? 'Before each change to anything outside the folder, such as a server or a database, they ask you.'
      : "They change things outside the folder, such as a server or a database, when an item says so. Claude Code's permission mode decides whether you are asked first, and you may not be. Only a change with no way back waits for your yes.";
  return `${chosen} ${work}\n\n${live}`;
}

/** The project the agents work on, and what they check with, in words. */
export function worksOn({ key, tests }: Blanks, inFolder: boolean): string {
  return `They work on the vault's project ${key}, and ${tests ? `${inFolder ? 'check' : 'test'} with ${tests}` : inFolder ? 'say in the item what they ran or compared' : "look for the tests in the repo's own instructions"}.`;
}

/** A project's entry in the setting. */
type Entry = ReturnType<typeof projectEntry>;

/** What saving the new agent in `repo` takes the place of, for after its name: '' when a project's `entry` has no other agent or folder. */
function inPlaceOf({ folder, agent }: Entry, repo: string): string {
  const elsewhere = !!folder && !sameFolder(folder, repo);
  return agent && (elsewhere || agent !== WORKER) ? ` in place of ${agent}${elsewhere ? ` in ${folder}` : ''}` : elsewhere ? ` in place of ${folder}` : '';
}

/**
 * What the files that stay say other than what was just chosen, a sentence for each thing that is so: nothing of one that
 * says the same. `rules`: rules for the commands the user named are offered next.
 */
function keptNotes(kept: readonly RoleWork[], how: HowWork, rules: boolean): string[] {
  const live = 'live' in how ? how.live : undefined;
  const says = (which: (f: RoleWork) => boolean, one: string, more: string, rest: string) => {
    const files = kept.filter(which);
    return files.length ? [`${roleFileNames(files)} ${files.length > 1 ? `stay as they are and ${more}` : `stays as it is and ${one}`} ${rest}`] : [];
  };
  const unread = (which: (f: RoleWork) => boolean, what: string) => {
    const files = kept.filter(which);
    const [stay, them, they] = files.length > 1 ? ['stay as they are', 'them', 'they fit'] : ['stays as it is', 'it', 'it fits'];
    return files.length ? [`${roleFileNames(files)} ${stay}. SessionsAI can't read from ${them} ${what}, so check that ${they}.`] : [];
  };
  return [
    ...(Object.keys(WAY_ROWS) as Way[]).filter((way) => way !== how.way).flatMap((way) => says((f) => f.way === way, 'says', 'say', `${WAY_ROWS[way].label}, not ${WAY_ROWS[how.way].label}.`)),
    ...(live === 'ask' ? says((f) => f.live === 'auto', 'leaves', 'leave', `changes outside the folder to Claude Code's permission mode.${rules ? ' The rules offered next for the commands you named would make Claude Code ask for them too.' : ''}`) : []),
    ...(live === 'auto' ? says((f) => f.live === 'ask', 'asks', 'ask', 'you before each change outside the folder.') : []),
    ...unread((f) => !f.way, 'how work is done'),
    ...(live ? unread((f) => !!f.way && f.way !== 'pull-requests' && !f.live, 'what agents may do outside the folder') : []),
  ];
}

/** Which agents in `dir` can't reach the vault in Copilot CLI, since their tools have Claude Code's names only (SA-881): '' for none. Those of 0.6.106 and before are like that. */
async function claudeOnly(dir: string): Promise<string> {
  const files = await Promise.all(
    roleFiles(dir).map(async (f) => {
      const agent = parseCopilotAgent(await readFile(f.path, 'utf8').catch(() => ''));
      return agent && lacksServer(agent, AGENT_VAULT_SERVER) ? [f] : [];
    }),
  );
  const names = roleFileNames(files.flat());
  return names && ` In GitHub Copilot CLI, ${names} can't use the agent vault: the tools there have Claude Code's names only. A fresh copy works in both.`;
}

/** Everything the user should know before Add, in words. */
export function confirmation(o: {
  blanks: Blanks;
  how: HowWork;
  place: Place;
  state: RepoState;
  /** Whether the GitHub CLI answered. Only asked for Pull requests in a repo with a remote. */
  gh: boolean;
  /** Whether the vault has a PROTOCOL.md. */
  protocol: boolean;
  giveToSessions: boolean;
  /** What the setting has for the project now, if Add saves the worker for it as well (SA-875). */
  savesWorkerOver?: Entry;
  /** How each file that stays says to work. */
  kept: RoleWork[];
  /** Whether the user named commands, whose rules are offered next. */
  named: boolean;
  /** The project's own folder, when it is another one that is there (SA-833). */
  elsewhere?: string;
  /** The other projects whose saved folder this is. */
  also?: string[];
}): string {
  const { state, blanks, how, place, savesWorkerOver: over } = o;
  const inFolder = how.way === 'in-the-folder';
  const where = place.git === 'none' ? 'folder' : 'repo';
  const added = state.files.filter((f) => !f.exists).map((f) => f.role);
  const { roles: ignored, rule } = state.ignored;
  const by = rule ? ` (${rule})` : '';
  const allIgnored = ignored.length === added.length;
  const inRepo = (file: string) => path.relative(place.repo, file).replace(/\\/g, '/');
  const git = !ignored.length
    ? 'Git will show the new files. Commit them to share them: everyone who has the repo then gets them.'
    : allIgnored
      ? `Git ignores the new files${by}, so they stay on this computer.`
      : `Git ignores ${list(ignored.map((r) => `${r}.md`))}${by}, and will show the rest as new files.`;
  const also = o.also ?? [];
  const notes = [
    ...(o.elsewhere ? [`${blanks.key}'s folder is ${o.elsewhere}. Its workers go on starting there.`] : []),
    ...(also.length ? [`This is the saved folder of ${list(also)} too, so ${list(also.map((k) => `${k}'s`))} workers start here as well.`] : []),
    ...(over
      ? [
          `Add also saves this for ${blanks.key}: Start a Worker starts its workers in this ${where} as ${WORKER}${inPlaceOf(over, place.repo)}${inFolder ? ', and makes no worktree' : ''}.${
            over.worktree === false && !inFolder ? ` Add takes out "worktree": false, which is saved for ${blanks.key} now and has them start in the folder itself.` : ''
          }`,
        ]
      : []),
    ...(place.git === 'none' ? [] : [git]),
    ...keptNotes(o.kept, how, o.named),
    // A worktree has only what is committed. In the folder, a worker reads the files as they are.
    ...(state.agentsInGit && !inFolder
      ? [`The repo has agents in Git already, and a worker then finds only the ones that are committed. Commit these before you start a worker${ignored.length ? ', with git add -f for the ignored ones' : ''}.`]
      : []),
    ...state.elsewhere.map((e) => `The ${where} already has an agent named ${e.role}, in ${inRepo(e.file)}. Claude Code uses only one of two agents with the same name, so rename one.`),
    ...state.otherName.filter((r) => !state.elsewhere.some((e) => e.role === r)).map((r) => `The ${r}.md that is there holds no agent named ${r}.`),
    ...(state.hides.length ? [`In this ${where}, ${state.hides.length > 1 ? 'these take' : 'this takes'} the place of your own ${list(state.hides)} agent${state.hides.length > 1 ? 's' : ''}.`] : []),
    ...(o.protocol ? [] : ['The agent vault has no PROTOCOL.md, so the agents get no rules for how to work in it.']),
    ...(o.giveToSessions ? [] : ['Sessions SessionsAI starts are not given the agent vault yet, and the agents need it. Start a Worker offers to turn that on.']),
  ];
  return [
    ...state.files.map((f) => `• ${f.path} (${f.exists ? 'already there, stays as it is' : 'new'})`),
    '',
    `${worksOn(blanks, inFolder)} The new files are for Claude Code and GitHub Copilot CLI.`,
    '',
    wayMeans(how, place, blanks.base, o.gh),
    ...notes.flatMap((n) => ['', n]),
  ].join('\n');
}

/** Everything the user should know before a project's workers move to `to`, in words (SA-878). `before` is its entry now, and `after` the one that is saved. `offersBack`: Add Agents in the old folder would offer the way back. */
export function moveConfirmation(project: string, before: Entry, after: Entry, to: string, offersBack: boolean): string {
  const other = before.agent && before.agent !== after.agent ? `, in place of ${before.agent}` : '';
  const worktree =
    after.worktree === before.worktree
      ? ''
      : after.worktree === false
        ? ' It also gets "worktree": false, so they start in the folder itself.'
        : ' "worktree": false, which has them start in the folder itself now, is taken out.';
  return [
    `The ${project} entry in the claudeSessions.${WORKER_PROJECTS_SETTING} setting gets the folder ${to} and the agent ${after.agent}${other}.${worktree} Start a Worker goes by it from then on.`,
    `Agents in ${before.folder} stay there as they are. To move the workers back, ${offersBack ? `run ${TITLE}… for that folder, which then offers it` : `change the ${project} entry in claudeSessions.${WORKER_PROJECTS_SETTING} back yourself`}.`,
  ].join('\n\n');
}

/** What Git does with a file of the offer: `what` is in it, and `kept` is said of a file that stays on this computer. */
function gitMeans(git: InGit, what: string, kept = ''): string {
  return git.kind === 'tracked'
    ? `Git tracks this file. Once you commit the change, everyone who has the repo gets the ${what}.`
    : git.kind === 'untracked'
      ? `Git will show it as a new file. If you commit it, everyone who has the repo gets the ${what}.`
      : git.kind === 'ignored'
        ? `Git ignores this file${git.rule ? ` (${git.rule})` : ''}, so the ${what} stay${what.endsWith('s') ? '' : 's'} on this computer.${kept}`
        : `The folder has no Git, so nobody else gets the ${what} from it.`;
}

/** Everything the user should know before the hook for Copilot CLI is added, in words (SA-888). `rules`: the offer that is before it in the same box. */
export function hookConfirmation({ file, isNew, commands, git, leftOut }: HookOffer, rules?: RuleOffer): string {
  const shared = git.kind === 'tracked' || git.kind === 'untracked';
  const noGit = git.kind === 'none';
  const means = shared && rules?.git.kind === git.kind ? 'If you commit this file too, everyone gets the hook.' : gitMeans(git, 'hook', " A worktree you start Copilot CLI in doesn't have it.");
  return [
    `GitHub Copilot CLI doesn't follow ${rules ? 'these' : "Claude Code's"} rules. It would get a hook, a small script that it runs before each shell command, in`,
    `${file} (${isNew ? 'new file' : 'SessionsAI wrote it, and writes it again'})`,
    '',
    `• ${[...commands.own, ...commands.named].join(', ')}`,
    '',
    `It then asks before these, also when all tools are allowed${rules ? '' : ' and in your own sessions'}. Where it can't ask, it refuses. On Windows, this adds about 0.4 seconds to each shell command.`,
    ...(leftOut.length ? [`Your settings also ask before other commands, such as ${leftOut[0].length > 80 ? `${leftOut[0].slice(0, 80)}…` : leftOut[0]}. The hook doesn't.`] : []),
    '',
    `${means}${shared ? " So does Copilot's cloud agent on GitHub, which then refuses these commands." : ''}`,
    '',
    `It asks nothing in a folder you haven't trusted in Copilot CLI${noGit ? '' : ', or in a worktree without the file'}. In Assisted mode in a terminal, a model may answer yes for you. A script file${noGit ? '' : ', gh api'} or npm run gets past it.`,
  ].join('\n');
}

/** Everything the user should know before Add Rules, in words. `hook`: whether Copilot CLI's hook is offered next to them, or there already. */
export function ruleConfirmation(offer: RuleOffer, place: Pick<Place, 'git' | 'remote'>, hook?: 'offered' | 'there'): string {
  const { missing } = offer;
  // One line a command, naming both of its rules, or the one that is missing.
  const lines = new Map<string, string[]>();
  for (const rule of missing) {
    const command = rule.slice(rule.indexOf('('));
    lines.set(command, [...(lines.get(command) ?? []), rule]);
  }
  const noGit = place.git === 'none';
  const where = noGit ? 'folder' : 'repo';
  // The rules for the commands the user named match anywhere in a command, the others only its start.
  const anywhere = missing.some((r) => r.includes('(*'));
  const starts = missing.some((r) => !r.includes('(*'));
  const alone = offer.named.filter((c) => !c.includes(' ') && namedRules(c).some((r) => missing.includes(r)));
  const ways = ['inside sh -c "…"', ...(missing.some((r) => r.includes('(git merge ')) ? ['as git -C <folder> merge'] : []), ...(noGit ? [] : ['by the full path of gh', 'through gh api'])];
  const gaps = [
    ...(starts ? [`The same thing written another way gets past ${anywhere ? 'the rules with no * in front' : 'them'}: ${ways.join(', ')}, or in a script such as npm run release.`] : []),
    ...(anywhere ? ["No rule sees what a command doesn't say: a change made by a script file, by npm run or by another program."] : []),
    ...(starts && offer.publishes ? [`The list may not have every way this ${where} publishes.`] : []),
  ];
  return [
    'The agents are told to leave these to you, but nothing enforces that. These rules would go under permissions.ask in',
    `${offer.file} (${offer.isNew ? 'new file' : 'only these lines are added'})`,
    '',
    ...[...lines.values()].map((rules) => `• ${rules.join(' and ')}`),
    '',
    ...(offer.publishes || noGit ? [] : ["Nothing at the repo's root says how it publishes, so there is no rule for that.", '']),
    `Claude Code then asks before it runs a command that ${anywhere ? 'one of these matches' : 'starts like one of these'} in this ${where}, in every permission mode and in your own sessions too. Where it can't ask, it refuses.${hook === 'offered' ? '' : ` GitHub Copilot CLI doesn't follow these rules${hook ? ', but has its hook for them already' : ''}.`}`,
    '',
    ...(anywhere
      ? [
          `A rule with * in front finds its words anywhere in a command, so it also asks where they are only mentioned, as in a commit message.${
            alone.length ? ` You named ${list(alone)} without the part that makes a change, so it asks before every command with ${alone.length > 1 ? 'one of those names' : 'that name'} in it: also one that only reads, or has it inside another word or a folder's path.` : ''
          }`,
          '',
        ]
      : []),
    gitMeans(offer.git, 'rules'),
    '',
    gaps.join(' '),
  ].join('\n');
}

export interface AgentAdderDeps {
  /** The extension's folder, for the templates. */
  extensionRoot: string;
  host: AgentVaultHost;
  probe: FolderProbe;
  /** The user's own agents folder. */
  userAgents: () => string;
  /** The workspace's folders. */
  workspaceFolders: () => string[];
  /** The folders where sessions worked on the items of `projects`, each with the project, newest first. */
  sessionFolders: (projects: string[]) => Array<{ folder: string; project: string }>;
  /** Asks for a new project for `place`, in the vault at `root`, and goes on to its agents (`ProjectAdder.forFolder`). It says itself what goes wrong. */
  newProject: (root: string, place: Place) => Promise<void>;
  /** Runs the GitHub CLI; rejects when it can't. */
  gh: (args: string[], cwd: string) => Promise<string>;
  /** Tailor Agents with Claude in `repo` (vaultTailorCommand.ts). It says itself what goes wrong. False while an earlier start of it still asks something: this one is not begun then. */
  tailor: (repo: string) => boolean;
  log: (line: string) => void;
}

/** Why a folder can't be used, and a button for what helps, if anything does. */
export interface Refused {
  refused: string;
  instead?: { label: string; run: () => void };
}

/** Says that `folder` can't be used, and why. Whether another one is to be picked, which is asked only if `again`. */
export async function sayRefused(folder: string, { refused, instead }: Refused, again: boolean): Promise<boolean> {
  const buttons = [...(again ? [ANOTHER] : []), ...(instead ? [instead.label] : [])];
  const answer = await vscode.window.showWarningMessage(`${folder} can't be used.`, { modal: true, detail: `${refused} Nothing was changed.` }, ...buttons);
  if (answer !== undefined && answer === instead?.label) {
    instead.run();
  }
  return answer === ANOTHER;
}

/** What Start a Worker's folder picker needs, for a command with `candidates`. */
export const folderPicker = (candidates: string[]): Parameters<typeof pickRepoFolder>[0] => ({
  folderCandidates: () => candidates,
  isDirectory: (p) => !!statSync(p, { throwIfNoEntry: false })?.isDirectory(),
  pick: (rows, opts) => Promise.resolve(vscode.window.showQuickPick(rows, { ...opts, matchOnDescription: true, ignoreFocusOut: true })),
  chooseFolder: async (dialog) =>
    (await vscode.window.showOpenDialog({ title: dialog, canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Choose Folder' }))?.[0]?.fsPath,
});

/** Start a Worker's folder picker, again after a folder that `check` refuses. Undefined when it is left. */
export async function pickChecked<T extends object>(title: string, candidates: string[], check: (folder: string) => Promise<T | Refused>): Promise<T | undefined> {
  for (;;) {
    const picked = await pickRepoFolder(folderPicker(candidates), undefined, title);
    if (!picked) {
      return undefined;
    }
    const found = await check(picked);
    if (!('refused' in found)) {
      return found;
    }
    if (!(await sayRefused(picked, found, true))) {
      return undefined;
    }
  }
}

/** A project and folder that are known already, so neither is asked for: Add a Project goes on from its own questions with them (SA-875). */
export interface AgentStart {
  /** The root of the vault the project is in. */
  root: string;
  /** The project's key. `AgentVaultHost.projects()` may not have it yet. */
  project: string;
  place: Place;
  /** Whether Add also saves the folder and the worker for the project, which the confirmation then says. Nothing asks for it afterwards. */
  saveWorker: boolean;
}

/** The project a vault was just created with: it is taken without a question where nothing else says whose agents go in a folder (SA-833). */
export interface JustMade {
  root: string;
  project: string;
}

/** What the agents are added for. */
interface Chosen {
  root: string;
  project: string;
  place: Place;
  /** The project's own folder, when it is another one that is there. */
  elsewhere?: string;
  /** The other projects whose saved folder it is. */
  also?: string[];
}

/** A folder that gets a project of its own first. */
interface ForNew {
  root: string;
  place: Place;
  project?: undefined;
}

/** How a run ended: `done` has said what came of it, `failed` why it stopped, and `left` and `busy` have said nothing. */
export type AddOutcome = 'done' | 'left' | 'failed' | 'busy';

/** The questions, the confirmation and what comes after. Until Add is clicked, leaving any step changes nothing. */
export class AgentAdder {
  private running = false;
  private readonly uses: FolderUses;

  constructor(private readonly deps: AgentAdderDeps) {
    this.uses = new FolderUses({ host: deps.host, probe: deps.probe, setting: () => config().get<unknown>(WORKER_PROJECTS_SETTING), check: (folder, root) => this.check(folder, root) });
  }

  /** One at a time: the command run again while it asks something does nothing. */
  async run(start?: AgentStart, made?: JustMade): Promise<AddOutcome> {
    if (this.running) {
      return 'busy';
    }
    let forNew: ForNew;
    this.running = true;
    try {
      const ended = await this.ask(start, made);
      if (typeof ended === 'boolean') {
        return ended ? 'done' : 'left';
      }
      forNew = ended;
    } catch (err) {
      this.deps.log(`Add agents: ${message(err)}`);
      void vscode.window.showErrorMessage(`The agents could not be added. ${message(err)}`);
      return 'failed';
    } finally {
      this.running = false;
    }
    // Only now that this run is over: it runs this command again for the new project.
    await this.deps.newProject(forNew.root, forNew.place);
    return 'left';
  }

  /** False when it was left, or there is no project to add agents for, which it has said. A folder when it gets a new project first. */
  private async ask(start?: AgentStart, made?: JustMade): Promise<boolean | ForNew> {
    const setting = vaultSetting();
    const chosen: Chosen | ForNew | undefined = start ? { ...start, place: await this.placeNow(start) } : await this.choose(made);
    if (chosen?.project === undefined) {
      return chosen ?? false;
    }
    const { root, project, place, elsewhere, also } = chosen;
    const { repo, dir } = place;
    if (roleFiles(dir).every((f) => f.exists)) {
      const { way, live } = await howWorkIn(dir);
      const named = live === 'ask' ? await askCommands() : [];
      if (!named) {
        return false;
      }
      const rules = await this.offerRules(place, root, { way, named }, 'Nothing was added: the agents are there already.', true);
      const whose = (await namedIn(dir)).every((f) => f.keys.includes(project)) ? ` They work on the vault's project ${project}.` : '';
      const there = `${dir} already has ${list(ROLES.map((r) => `${r}.md`))}, so nothing was added.${whose}${await claudeOnly(dir)} For a fresh copy of one, rename or delete it and run ${TITLE}… again.${rules}`;
      await this.offer(place, `${there}${start ? await this.nextStep(repo, project) : ''}`, await this.workerOffer(project, place, way, setting));
      return true;
    }
    const how = await askHow(TITLE, place);
    if (!how) {
      return false;
    }
    // Not for the other choice: a rule asks in every mode, and would undo it.
    const named = 'live' in how && how.live === 'ask' ? await askCommands() : [];
    if (!named) {
      return false;
    }
    const blanks = await askBlanks(TITLE, project, how.way, await repoDefaults(place, how.way));
    if (!blanks) {
      return false;
    }
    const texts = await roleTexts(this.deps.extensionRoot, blanks, how);
    const [state, work, gh] = await Promise.all([repoState(place, this.deps.userAgents()), workByRole(dir), how.way === 'pull-requests' && place.remote ? this.deps.gh(['--version'], repo).then(() => true, () => false) : false]);
    const answer = await vscode.window.showInformationMessage(
      `Add agents for ${project} to ${repo}?`,
      {
        modal: true,
        detail: confirmation({
          blanks,
          how,
          place,
          state,
          gh,
          protocol: this.deps.probe.isFile(path.join(root, 'PROTOCOL.md')),
          giveToSessions: config().get<boolean>(GIVE_TO_SESSIONS_SETTING, false) === true,
          // A worker.md that is there may hold an agent of another name, and then none is saved.
          savesWorkerOver:
            start?.saveWorker && (!state.otherName.includes(WORKER) || state.elsewhere.some((e) => e.role === WORKER))
              ? projectEntry(config().get<unknown>(WORKER_PROJECTS_SETTING), project)
              : undefined,
          kept: work.filter((w) => state.files.some((f) => f.role === w.role && f.exists)),
          named: named.length > 0,
          elsewhere,
          also,
        }),
      },
      ADD,
    );
    if (answer !== ADD) {
      return false;
    }
    // The boxes can stay open for as long as the user likes.
    const now = await this.check(repo, root);
    if (vaultSetting() !== setting || 'refused' in now || !samePlace(now, place) || (how.way !== 'in-the-folder' && now.noBranches)) {
      throw new Error('The folder or the agent vault folder setting changed in the meantime. Nothing was added.');
    }
    if ((await namedIn(dir)).some((f) => f.keys.some((k) => k !== project))) {
      throw new Error('The folder has agents of another project by now. Nothing was added.');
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
      return true;
    }
    const commit = done.added.length && state.agentsInGit && how.way !== 'in-the-folder' ? ' Commit them before you start a worker.' : '';
    let saved = '';
    let unsaved: WorkerOffer | undefined;
    if (start?.saveWorker) {
      const worker = await this.workerOffer(project, place, how.way, setting);
      const problem = await worker?.save();
      saved = problem ? ` The worker was not saved for ${project}: ${problem.text.replace(/\.$/, '')}.` : worker ? ` ${worker.saved}` : '';
      unsaved = problem && worker;
    }
    const rules = await this.offerRules(place, root, { way: how.way, named }, done.added.length ? 'The agents are added.' : 'Nothing was added: the agents were there by then.');
    const next = start ? await this.nextStep(repo, project) : '';
    await this.offer(place, `${added}${kept}${commit}${saved}${rules}${next}`, start?.saveWorker ? unsaved : await this.workerOffer(project, place, how.way, setting));
    return true;
  }

  /**
   * Asks for the folder, which decides the project (`agentsFor`, SA-833), and for the project only where it can't. The
   * vault is held open for as long as it asks. Undefined when it is left, or no vault or project is there, which is said.
   */
  private async choose(made?: JustMade): Promise<Chosen | ForNew | undefined> {
    const hold = this.deps.host.acquire();
    try {
      const root = await this.vault();
      if (root === undefined) {
        return undefined;
      }
      for (;;) {
        const place = await this.pickPlace(root);
        const found = place && (await this.whoseAgents(root, place, made));
        if (found !== ANOTHER) {
          return found;
        }
      }
    } finally {
      hold.dispose();
    }
  }

  /** The folder picker: the window's folders, the saved ones of the vault's projects, and those where sessions worked on their items. Undefined when it is left. */
  private async pickPlace(root: string): Promise<Place | undefined> {
    for (;;) {
      this.checkVault(root);
      const saved = this.uses.savedFolders();
      const open = await this.uses.openRows(this.deps.workspaceFolders(), root, saved);
      const rows = [...open, ...(await this.uses.savedRows(open, root, saved))];
      this.checkVault(root);
      rows.push(...this.sessionRows());
      const picked = await pickRepoFolder(folderPicker(rows.map((r) => r.folder)), undefined, TITLE, undefined, {
        placeHolder: 'The folder the agents go in. It decides which project they work on.',
        choose: 'the repo or folder the agents work in',
        about: aboutFolder(rows),
      });
      if (!picked) {
        return undefined;
      }
      const place = await this.check(picked, root);
      if (!('refused' in place)) {
        return place;
      }
      if (!(await sayRefused(picked, place, true))) {
        return undefined;
      }
    }
  }

  /** The folders where sessions worked on the projects' items. They are not checked with Git, so a row says only whose sessions ran there. */
  private sessionRows(): FolderRow[] {
    const found = this.deps.sessionFolders(this.deps.host.projects().filter((p) => !p.hidden).map((p) => p.key));
    const folderOf = (f: string) => normalizePath(mainCheckoutOf(f));
    return found.map(({ folder }) => {
      const keys = [...new Set(found.filter((f) => folderOf(f.folder) === folderOf(folder)).map((f) => f.project))];
      return { folder, about: `sessions on ${list(keys)}'s items ran here` };
    });
  }

  /** Whose agents go in `place`: asked, or confirmed, only where the folder doesn't decide it. `ANOTHER` for another folder, and undefined when it is left. */
  private async whoseAgents(root: string, place: Place, made?: JustMade): Promise<Chosen | ForNew | typeof ANOTHER | undefined> {
    this.checkVault(root);
    const { host } = this.deps;
    const saved = await this.uses.savedFolders();
    this.checkVault(root);
    const use = await this.uses.projectOf(place, saved);
    this.checkVault(root);
    const folderOf = (key: string) => saved.find((s) => s.there && s.project.key === key)?.folder;
    const found = agentsFor(place.repo, use, host.projects(), folderOf);
    if (found.kind === 'project') {
      return { root, place, project: found.project.key, also: found.also.map((p) => p.key) };
    }
    if (found.kind === 'ask') {
      const [only, ...others] = found.projects;
      if (made && found.fresh && only?.key === made.project && !others.length && made.root === root && !folderOf(only.key)) {
        return { root, place, project: only.key };
      }
      const picked = await this.askWhose(place, found, folderOf);
      if (!picked) {
        return undefined;
      }
      this.checkVault(root);
      const { project } = picked;
      // Saved for two projects, this folder is each one's own.
      return project ? { root, place, project: project.key, elsewhere: use.saved.length ? undefined : folderOf(project.key) } : { root, place };
    }
    const go = found.kind === 'elsewhere' ? [`Go On for ${found.project.key}`] : [];
    const answer = await vscode.window.showWarningMessage(found.text, { modal: true, detail: found.detail }, ...go, ANOTHER);
    if (answer === undefined || answer === ANOTHER) {
      return answer;
    }
    this.checkVault(root);
    return found.kind === 'elsewhere' ? { root, place, project: found.project.key, elsewhere: folderOf(found.project.key) } : undefined;
  }

  /** The projects with no folder, then a new one, then those that work in another folder: in a second repo, a new project is what Enter takes. No `project` for a new one. Undefined when it is left. */
  private async askWhose(place: Place, { projects, fresh, why }: { projects: VaultProject[]; fresh: boolean; why: string }, folderOf: (key: string) => string | undefined): Promise<{ project?: VaultProject } | undefined> {
    const row = (project: VaultProject) => {
      const folder = folderOf(project.key);
      return { label: project.key, description: project.name, detail: fresh ? (folder ? `its folder is ${folder}` : 'no folder is saved for it') : undefined, project };
    };
    return vscode.window.showQuickPick<vscode.QuickPickItem & { project?: VaultProject }>(
      [
        ...projects.filter((p) => !fresh || !folderOf(p.key)).map(row),
        ...(fresh ? [{ label: 'New project for this folder…', detail: 'a name and key of its own, then its agents' }] : []),
        ...projects.filter((p) => fresh && folderOf(p.key)).map(row),
      ],
      { title: `${TITLE}: project`, placeHolder: `Whose agents go in ${path.basename(place.repo) || place.repo}? ${why}`, matchOnDescription: true, matchOnDetail: true, ignoreFocusOut: true },
    );
  }

  /** Throws when the vault at `root` is no longer the one the setting names, or isn't open. */
  private checkVault(root: string): void {
    const { state } = this.deps.host;
    if (!isVaultNow(root) || state.kind !== 'open' || state.root !== root) {
      throw new Error(VAULT_CHANGED);
    }
  }

  /** The folder of `start` as it is now: it may have been picked long ago. Throws when it, or the vault, is another. */
  private async placeNow({ root, place }: AgentStart): Promise<Place> {
    const now = await this.check(place.repo, root);
    if ('refused' in now) {
      throw new Error(`${place.repo} can't be used. ${now.refused}`);
    }
    if (!isVaultNow(root)) {
      throw new Error(VAULT_CHANGED);
    }
    return now;
  }

  /** How to go on with a new project, for the last message: '' where no orchestrator for `project` is in `repo`. */
  private async nextStep(repo: string, project: string): Promise<string> {
    const role: Role = 'orchestrator';
    const agent = (await listAgents(repo, this.deps.userAgents())).find((a) => a.scope === 'project' && a.name === role);
    const keys = agent ? keysNamed([await readFile(agent.filePath, 'utf8').catch(() => '')]) : [];
    return keys.includes(project) ? ` To plan ${project}'s work, start a session in that folder as ${role}.` : '';
  }

  /**
   * Offers what asks before a merge, release or publish (SA-600), and before the commands the user named (SA-866): Claude
   * Code's rules in the repo's settings, and Copilot CLI's hook in a file of its own (SA-888), each only if it isn't all
   * there. One box asks for both, and lets the user leave out the hook. `before` is what became of the agents, which the box
   * says first. What came of it, for the command's last message: '' after Not Now or where nothing fits, and when it is all
   * there, unless `sayThere`. Never fails: the agents are there by now.
   */
  private async offerRules(place: Place, vault: string, what: { way?: Way; named: string[] }, before: string, sayThere = false): Promise<string> {
    let RULES = 'The rules that ask first';
    try {
      const unsaved = (file: string) => vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.scheme === 'file' && normalizePath(d.uri.fsPath) === normalizePath(file));
      const offer = await ruleOffer(place, unsaved, what);
      const hook = await hookOffer(place, offer, unsaved);
      const asks = askedBefore(offer, place);
      RULES = `The rules that ask before ${asks}`;
      const rules = offer.missing.length > 0;
      const addsHook = !!hook && !hook.there && !hook.refused;
      if (!rules && (!hook || hook.there)) {
        return offer.wanted && sayThere ? ` The ${place.git === 'none' ? 'folder' : 'repo'}'s settings have the rules that ask before ${asks}, and Copilot CLI has its hook for them.` : '';
      }
      let said = '';
      let withHook = false;
      if (rules && offer.refused) {
        said = await this.rulesByHand(offer, offer.refused, before, RULES);
      } else if (rules) {
        const both = addsHook ? `\n\n${hookConfirmation(hook, offer)}` : '';
        const answer = await vscode.window.showInformationMessage(
          `${before} Also have Claude Code ${both ? 'and Copilot CLI ' : ''}ask before ${asks}?`,
          { modal: true, detail: `${ruleConfirmation(offer, place, both ? 'offered' : hook?.there ? 'there' : undefined)}${both}` },
          ...(both ? [{ title: ADD_BOTH }, { title: ONLY_CLAUDE }] : [{ title: ADD_RULES }]),
          NOT_NOW,
        );
        if (!answer || answer.title === NOT_NOW.title) {
          return '';
        }
        await this.stillThere(place, vault);
        withHook = answer.title === ADD_BOTH;
        said = await this.addRules(offer, unsaved, before, RULES);
        if (both && !withHook) {
          return said;
        }
      }
      if (addsHook && !withHook) {
        // On its own: the rules are there, or can't be added.
        const answer = await vscode.window.showInformationMessage(`${before} Also have Copilot CLI ask before ${asks}?`, { modal: true, detail: hookConfirmation(hook) }, { title: ADD_HOOK }, NOT_NOW);
        if (answer?.title !== ADD_HOOK) {
          return said;
        }
        await this.stillThere(place, vault);
      }
      RULES = 'The hook for Copilot CLI';
      try {
        return said + (hook && !hook.there ? await this.addHook(place, hook, unsaved, before) : '');
      } catch (err) {
        // What came of the rules is said all the same.
        return said + this.notAdded(RULES, err);
      }
    } catch (err) {
      return this.notAdded(RULES, err);
    }
  }

  private notAdded(what: string, err: unknown): string {
    this.deps.log(`Add agents: ${what}: ${message(err)}`);
    return ` ${what} ${what.startsWith('The rules') ? 'were' : 'was'} not added: ${message(err).replace(/\.$/, '')}.`;
  }

  /** Throws when `place` is another folder by now: a box can stay open for as long as the user likes. */
  private async stillThere(place: Place, vault: string): Promise<void> {
    if (!samePlace(await this.check(place.repo, vault), place)) {
      throw new Error('The folder changed in the meantime.');
    }
  }

  private async addRules(offer: RuleOffer, unsaved: Unsaved, before: string, RULES: string): Promise<string> {
    const { file, missing } = offer;
    const done = await addRules(file, missing, unsaved);
    if ('why' in done) {
      return this.rulesByHand(offer, done, before, RULES);
    }
    const n = done.added.length;
    this.deps.log(`Add agents: ${file}: added ${done.added.join(', ') || 'no rules, they were there by then'}`);
    return n ? ` Added ${n} rule${n > 1 ? 's' : ''} to ${file}.` : ` ${RULES} were in ${file} by then.`;
  }

  /** Writes the hook, or says why its file is left as it is, and gives the text. */
  private async addHook({ repo }: Place, offer: HookOffer, unsaved: Unsaved, before: string): Promise<string> {
    const { file } = offer;
    const refusal = offer.refused ?? (await writeHook(repo, offer, unsaved));
    if (!refusal) {
      this.deps.log(`Add agents: wrote ${file}`);
      return ` Added the hook that has Copilot CLI ask: ${file}.`;
    }
    this.deps.log(`Add agents: ${file} ${refusal.why}, so no hook was added`);
    const commands = [...offer.commands.own, ...offer.commands.named].join(', ');
    const detail = [`${file} ${refusal.why}. It was left as it is.`, `To have GitHub Copilot CLI ask before ${commands}, make a file of the hook yourself, in ${path.dirname(file)}. Any name that ends in .json will do.`].join('\n\n');
    if ((await vscode.window.showWarningMessage(`${before} The hook that has Copilot CLI ask can't be added.`, { modal: true, detail }, COPY_HOOK)) === COPY_HOOK) {
      await vscode.env.clipboard.writeText(offer.text);
    }
    return ' The hook for Copilot CLI was not added.';
  }

  /** Says why the settings file is left as it is, and gives the rules to paste. */
  private async rulesByHand(offer: RuleOffer, refusal: Refusal, before: string, RULES: string): Promise<string> {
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

  /** The root of the vault, which has to be held open. Undefined when it isn't open or has no project in use, which is said. */
  private async vault(): Promise<string | undefined> {
    const { host } = this.deps;
    const state = await host.whenSettled();
    if (state.kind !== 'open') {
      const why = state.kind === 'refused' ? state.reason : state.kind === 'failed' ? state.message : 'It is still opening.';
      void vscode.window.showWarningMessage(`No agents were added: the agent vault is not open. ${why}`);
      return undefined;
    }
    if (host.projects().every((p) => p.hidden)) {
      const NEW = 'Add a Project…';
      void vscode.window
        .showWarningMessage('No agents were added: the agent vault has no project for them to work on. Add a Project to the Agent Vault… makes one, and goes on to its agents.', NEW)
        .then((picked) => picked === NEW && vscode.commands.executeCommand(ADD_PROJECT_COMMAND));
      return undefined;
    }
    return state.root;
  }

  private check(folder: string, vault: string) {
    return checkRepo(folder, { probe: this.deps.probe, vault, userAgents: this.deps.userAgents() });
  }

  /**
   * The command's last message: `done`, with `worker`'s button if it has one, and Tailor with Claude… if the agents in the
   * folder can be tailored, or changed over to today's kind first (SA-867, SA-872). After a click it comes back with the other button, so neither choice is lost: also
   * when the click on `worker`'s saved nothing, and with both when Tailor is busy.
   * The command doesn't wait for it: it can stay up for as long as the user likes.
   */
  private async offer({ repo, dir }: Place, done: string, worker?: WorkerOffer): Promise<void> {
    let use = worker;
    const agents = await readAgents(dir).catch(() => undefined);
    let tailor = !!agents && !('refused' in agents);
    const fits = agents && 'older' in agents ? 'Claude can change the agents there over to the new kind.' : 'Claude can fit the agents there to how you work.';
    void (async () => {
      for (let text = done; ; ) {
        const buttons = [...(use ? [use.button] : []), ...(tailor ? [TAILOR] : [])];
        const parts = [text, use?.question, tailor && fits];
        const picked = await vscode.window.showInformationMessage(parts.filter(Boolean).join(' '), ...buttons);
        if (picked === TAILOR) {
          tailor = !this.deps.tailor(repo);
          text = tailor ? `Tailor Agents with Claude is still open from an earlier start. Finish or close that first, then click again for the agents in ${dir}.` : '';
        } else if (use && picked === use.button) {
          const ended = await use.click();
          if (ended && !('left' in ended)) {
            void (ended.stale ? vscode.window.showWarningMessage(ended.text) : vscode.window.showErrorMessage(ended.text));
          }
          text = !ended ? use.saved : 'left' in ended ? ended.left : `The agents are in ${dir}.`;
          use = undefined;
        } else {
          return;
        }
        if (!use && !tailor) {
          return;
        }
      }
    })().catch((err) => this.deps.log(`Add agents: ${message(err)}`));
  }

  /** `folder`, when it is there and is another repo or folder than `repo`: to take a project's workers from it is asked about first (SA-878). */
  private async otherFolder(folder: string | undefined, repo: string): Promise<string | undefined> {
    return folder && this.deps.probe.isDirectory(folder) && !sameFolder(folder, repo) && !sameFolder(await repoOf(folder), repo) ? folder : undefined;
  }

  /**
   * Whether this command, run for `folder` once the project's workers start elsewhere, offers to move them back: its
   * worker.md holds the agent `worker`, and nothing there makes the folder another project's, or one that can't be used.
   */
  private async offersBack(project: string, folder: string, vault: string): Promise<boolean> {
    const place = await this.check(folder, vault);
    if ('refused' in place) {
      return false;
    }
    const setting = config().get<unknown>(WORKER_PROJECTS_SETTING);
    const others = Object.keys(setting && typeof setting === 'object' ? setting : {}).flatMap((key) => (key === project ? [] : projectEntry(setting, key).folder ?? []));
    const [agents, named, repos] = await Promise.all([listAgents(place.repo, this.deps.userAgents()), namedIn(place.dir), Promise.all(others.filter((f) => this.deps.probe.isDirectory(f)).map(repoOf))]);
    return (
      agents.some((a) => a.scope === 'project' && a.name === WORKER && path.basename(a.filePath).toLowerCase() === `${WORKER}.md`) &&
      named.every((f) => f.keys.every((k) => k === project)) &&
      !repos.some((r) => sameFolder(r, place.repo))
    );
  }

  /**
   * The offer to start the project's workers as the new agent; undefined when they are already, or no such agent is there.
   * Only the click saves it, and only after a question when that takes them from another folder. `way` is undefined when
   * the files there don't agree on how work is done.
   */
  private async workerOffer(project: string, { repo, git }: Place, way: Way | undefined, setting: string): Promise<WorkerOffer | undefined> {
    const entryNow = () => projectEntry(config().get<unknown>(WORKER_PROJECTS_SETTING), project);
    // Work in the folder gets no worktree, whatever the setting for every project says. What is saved for another folder says nothing of this one.
    const entryOver = (now: Entry) => {
      const inFolder = way ? way === 'in-the-folder' : now.worktree === false && !!now.folder && sameFolder(now.folder, repo);
      return { folder: repo, agent: WORKER, ...(inFolder ? { worktree: false as const } : {}) };
    };
    const now = entryNow();
    const { worktree } = entryOver(now);
    const before = inPlaceOf(now, repo);
    const here = now.agent === WORKER && !!now.folder && !before;
    // A worker.md that was there may hold an agent of another name.
    const there = (await listAgents(repo, this.deps.userAgents())).some((a) => a.scope === 'project' && a.name === WORKER);
    if ((here && now.worktree === worktree) || !there) {
      return undefined;
    }
    const where = `in this ${git === 'none' ? 'folder' : 'repo'} as ${WORKER} from now on`;
    const only = !here ? '' : worktree === false ? ' This saves "worktree": false, so they make no worktree.' : ' This takes out "worktree": false, which is saved for them now.';
    // The message can stay up for a long time, and another vault may have a project with this key.
    const stale = () => (vaultSetting() === setting ? undefined : { stale: true as const, text: 'Nothing was saved: the agent vault folder setting has changed since.' });
    const save = async () => {
      const other = stale();
      if (other) {
        return other;
      }
      try {
        await config().update(WORKER_PROJECTS_SETTING, withProjectEntry(config().get<unknown>(WORKER_PROJECTS_SETTING), project, entryOver(entryNow())), vscode.ConfigurationTarget.Global);
        return undefined;
      } catch (err) {
        this.deps.log(`Add agents: ${message(err)}`);
        return { text: `The claudeSessions.${WORKER_PROJECTS_SETTING} setting could not be changed: ${message(err)}` };
      }
    };
    return {
      button: (await this.otherFolder(now.folder, repo)) ? `Move ${project}'s Workers Here…` : `Use for ${project}'s Workers`,
      question: `Start ${project}'s workers ${where}${before}?${only}`,
      saved: `${project}'s workers start ${where}.`,
      save,
      click: async () => {
        // The entry as it is now, and again after the box: what is replaced is always what the box named.
        for (let agreed: string | undefined; ; ) {
          const entry = entryNow();
          const from = await this.otherFolder(entry.folder, repo);
          if (!from || JSON.stringify(entry) === agreed || stale()) {
            return save();
          }
          const detail = moveConfirmation(project, entry, entryOver(entry), repo, await this.offersBack(project, from, setting));
          if ((await vscode.window.showInformationMessage(`Move ${project}'s workers from ${from} to ${repo}?`, { modal: true, detail }, MOVE)) !== MOVE) {
            return { left: `Nothing was changed: ${project}'s workers go on starting in ${from}.` };
          }
          agreed = JSON.stringify(entry);
        }
      },
    };
  }
}

/** Why the worker was not saved. `stale`: the vault is another one by now. */
interface Unsaveable {
  text: string;
  stale?: true;
}

/** Use for … Workers, or Move …'s Workers Here…, in the command's last message. */
interface WorkerOffer {
  button: string;
  question: string;
  /** What the message says once it is saved. */
  saved: string;
  /** Saves it with no question, for an Add that has said so. Why it was not saved, or undefined when it was. */
  save(): Promise<Unsaveable | undefined>;
  /** The button: the same, after a question when the project's folder is another one that is there. `left` says that it was left at that. */
  click(): Promise<Unsaveable | { left: string } | undefined>;
}

/** Whether a folder checked again is still the `place` it was: the same one, and with Git only if it had it. */
export const samePlace = (now: Awaited<ReturnType<typeof checkRepo>>, place: Place) =>
  !('refused' in now) && normalizePath(now.dir) === normalizePath(place.dir) && (now.git === 'none') === (place.git === 'none');

/** How work is done in `place`, and what an agent may do outside it, for the command titled `title`. Undefined when either question is left. */
export async function askHow(title: string, place: Place): Promise<HowWork | undefined> {
  let way: Way;
  for (;;) {
    const picked = await vscode.window.showQuickPick(
      waysFor(place).map((w, i) => ({ way: w, ...WAY_ROWS[w], ...(i ? {} : { description: 'fits this folder' }) })),
      { title: `${title}: how work is done`, placeHolder: `How is work done in ${path.basename(place.repo) || place.repo}?`, ignoreFocusOut: true },
    );
    if (!picked) {
      return undefined;
    }
    way = picked.way;
    if (way === 'in-the-folder' || !place.noBranches) {
      break;
    }
    const detail = `${place.noBranches} Or choose In the folder. Nothing was changed.`;
    if ((await vscode.window.showWarningMessage(`${picked.label} can't be used in ${place.repo}.`, { modal: true, detail }, ANOTHER_WAY)) !== ANOTHER_WAY) {
      return undefined;
    }
  }
  if (way === 'pull-requests') {
    return { way };
  }
  const live = await vscode.window.showQuickPick(LIVE_ROWS, {
    title: `${title}: changes outside the folder`,
    placeHolder: 'What may an agent do to a server, a database or anything else outside the folder?',
    ignoreFocusOut: true,
  });
  return live && { way, live: live.live };
}

/** The commands that change something outside the folder, for the rules that ask before them. Undefined when the box is left. */
async function askCommands(): Promise<string[] | undefined> {
  const typed = await vscode.window.showInputBox({
    title: `${TITLE}: commands to ask about`,
    prompt:
      'Which commands change something outside this folder? Claude Code and Copilot CLI can then ask before each. Name the part that makes the change too: psql alone asks before every read as well. ' +
      'Put no server name or password here, since others may get the file. Leave it empty for none.',
    placeHolder: 'kubectl apply, psql',
    ignoreFocusOut: true,
    validateInput: commandsProblem,
  });
  return typed === undefined ? undefined : typedCommands(typed);
}

/** The base branch, where there are branches, and the test command, for the command titled `title`. Undefined when either box is left. */
export async function askBlanks(title: string, key: string, way: Way, defaults: RepoDefaults): Promise<Blanks | undefined> {
  const inFolder = way === 'in-the-folder';
  const base = inFolder
    ? ''
    : await vscode.window.showInputBox({
        title: `${title}: base branch`,
        prompt: way === 'pull-requests' ? 'The branch workers start from, and their pull requests go into.' : 'The branch workers start from, and their finished branches are merged into.',
        value: defaults.base,
        ignoreFocusOut: true,
        validateInput: (v) => baseProblem(v, defaults.branches, way),
      });
  if (base === undefined) {
    return undefined;
  }
  const tests = await vscode.window.showInputBox({
    title: `${title}: ${inFolder ? 'checks' : 'test command'}`,
    prompt: inFolder
      ? 'A command that checks the work, if there is one. Leave it empty to have the agents say what they ran or compared.'
      : "The command that runs the repo's tests. Leave it empty to have the agents look in the repo's own instructions.",
    placeHolder: 'npm test',
    value: defaults.tests,
    ignoreFocusOut: true,
  });
  return tests === undefined ? undefined : { key, base: base.trim(), tests: tests.replace(/\s+/g, ' ').trim() };
}
