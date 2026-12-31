import { ASK_TOOL, ChatStatus, LivePiece } from './claudeChat';
import { COPILOT_ASK_TOOL } from './copilotQuestions';

/**
 * Chat here notifications (claudeSessions.chatNotifications): a turn that ended, or a card waiting for an answer,
 * while its transcript tab is not in front of the reader. This file only works out what is new since the chat was
 * last looked at; transcriptPanel.ts decides whether the tab is in front and shows the notification.
 */

/** What a tab's chat was last seen to have: its last finished turn, and the cards already told about. */
export interface ChatSeen {
  /** The chat this was seen on. A new chat (a new process) starts from nothing, as its request ids are its own. */
  chat: object;
  lastTurn: ChatStatus['lastTurn'];
  cards: Set<string>;
}

/** Something the reader may want to come back for. */
export type ChatAttention =
  | { kind: 'turn'; error: boolean }
  /** Cards that came up since the last look: `tool` is the first one's tool. */
  | { kind: 'card'; tool: string; count: number };

const PLAN_TOOL = 'ExitPlanMode';

/**
 * What is new on `chat` since `seen`, and what to remember for next time. A turn counts once, when the chat's
 * `lastTurn` is a new one; a turn the reader stopped (interrupted) is not news. A card counts once, by its request id,
 * while it is still waiting. Whatever is returned is remembered as seen, whether or not it was shown.
 */
export function chatAttention(
  seen: ChatSeen | undefined,
  chat: object,
  status: ChatStatus,
  pieces: readonly LivePiece[],
): { seen: ChatSeen; events: ChatAttention[] } {
  const prev: ChatSeen = seen && seen.chat === chat ? seen : { chat, lastTurn: undefined, cards: new Set() };
  const next: ChatSeen = { chat, lastTurn: status.lastTurn, cards: prev.cards };
  const events: ChatAttention[] = [];
  const fresh = pieces.filter((p) => p.kind === 'permission' && p.state === 'pending' && !prev.cards.has(p.requestId));
  for (const p of fresh) {
    if (p.kind === 'permission') {
      next.cards.add(p.requestId);
    }
  }
  const first = fresh[0];
  if (first && first.kind === 'permission') {
    events.push({ kind: 'card', tool: first.toolName, count: fresh.length });
  }
  const turn = status.lastTurn;
  if (turn && turn !== prev.lastTurn && !turn.interrupted) {
    events.push({ kind: 'turn', error: !!turn.error });
  }
  return { seen: next, events };
}

/** The notification's text: who (Claude or Copilot), what happened, and in which session. */
export function attentionMessage(e: ChatAttention, speaker: string, title: string): string {
  const where = `in "${title.length > 60 ? `${title.slice(0, 59)}…` : title}"`;
  if (e.kind === 'turn') {
    return e.error ? `${speaker}'s reply ${where} ended with an error.` : `${speaker} finished replying ${where}.`;
  }
  const more = e.count > 1 ? ` (and ${e.count - 1} more request${e.count > 2 ? 's' : ''})` : '';
  if (e.tool === PLAN_TOOL) {
    return `${speaker} has a plan for you to approve ${where}${more}.`;
  }
  if (e.tool === ASK_TOOL || e.tool === COPILOT_ASK_TOOL) {
    return `${speaker} has a question for you ${where}${more}.`;
  }
  return `${speaker} wants to use ${e.tool} ${where}${more}.`;
}
