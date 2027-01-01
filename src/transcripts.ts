// Reads any session's log as transcript entries, with the parser for its source.
// No VS Code imports here so it can be unit-tested with plain Node.

import { parseCopilotTranscript } from './copilotCliParser';
import { RunningTask, trackTasks } from './liveSessions';
import { parseTranscript, SessionInfo, SubagentRun, TranscriptEntry } from './sessionParser';
import { sourceOf } from './sources';
import { SubagentProgress } from './subagentProgress';
import { parseChatTranscript } from './vscodeChatParser';

/** `subagents`: a Claude Code session's subagent runs (readSubagentRuns), shown where each was started. */
export function parseTranscriptFor(session: SessionInfo, text: string, subagents: SubagentRun[] = []): TranscriptEntry[] {
  switch (sourceOf(session)) {
    case 'copilot-cli':
      return parseCopilotTranscript(text);
    case 'vscode-chat':
      return parseChatTranscript(text);
    default:
      return parseTranscript(text, { sessionId: session.id, subagents });
  }
}

/**
 * The transcript, and for a Claude Code session the background subagents and shells its log has no end for
 * (`runningTasks`), both from one parse of the log: the transcript tab redraws on every write to a live session's log,
 * and a second parse for the tasks doubled that work. `pullRequests`: the addresses of those the log records, its
 * subagents' included, each once. `until` (Claude Code only) shows what comes before that record (TranscriptOptions),
 * and so do the pull requests; the tasks are the whole log's.
 */
export function parseTranscriptAndTasks(
  session: SessionInfo,
  text: string,
  subagents: SubagentRun[] = [],
  until?: string,
): { entries: TranscriptEntry[]; tasks?: RunningTask[]; cutByRewind?: Set<string>; copilotRuns?: Map<string, SubagentProgress>; pullRequests?: Set<string> } {
  const pullRequests = new Set<string>();
  switch (sourceOf(session)) {
    case 'copilot-cli': {
      // A Copilot CLI session's subagent runs are in its own log (SA-343): their progress comes from the same pass.
      const copilotRuns = new Map<string, SubagentProgress>();
      return { entries: parseCopilotTranscript(text, { progress: copilotRuns, pullRequests }), copilotRuns, pullRequests };
    }
    case 'vscode-chat':
      return { entries: parseTranscriptFor(session, text, subagents) };
    default: {
      const tracker = trackTasks();
      let shown = true;
      const onRecord = (r: any) => {
        shown &&= until === undefined || r?.uuid !== until;
        if (shown && r?.type === 'pr-link' && typeof r.prUrl === 'string' && r.prUrl) {
          pullRequests.add(r.prUrl);
        }
        tracker.add(r);
      };
      const entries = parseTranscript(text, { sessionId: session.id, subagents, onRecord, completed: tracker.completed, until });
      // The agents a rewind ended (SA-439): their run's message box is off whatever their own log says.
      return { entries, tasks: tracker.tasks(), cutByRewind: tracker.cutByRewind(), pullRequests };
    }
  }
}
