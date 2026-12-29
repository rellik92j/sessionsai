// Copilot CLI's folder trust in Chat here (docs/dev/copilot-chat.md, "Folder trust"): the options every runtime session
// is opened with, those a folder trusted in Copilot CLI gets on top, and the question itself. No VS Code imports here,
// so it can be unit-tested with plain Node.

/** On `session.create` and `session.resume`, always: a session starts with these off, and TRUSTED_OPTIONS turns them on. */
export const OPENING_OPTIONS = { hooks: { enableRepositoryHooks: false }, tools: { excludedTools: ['lsp'] } } as const;

/** On `session.options.update`, once the folder is known to be trusted: what the runtime does when neither is passed. */
export const TRUSTED_OPTIONS = { hooks: { enableRepositoryHooks: true }, tools: { excludedTools: [] } } as const;

/** How long each of the two requests may take before the message goes on without its answer. */
export const TRUST_WAIT_MS = 5000;

/** What Copilot CLI says of a folder; `unknown` when it did not say, which is treated as not trusted. */
export type FolderTrust = 'trusted' | 'untrusted' | 'unknown';

/** One request to the runtime. It should reject when no answer comes in time (TRUST_WAIT_MS). */
type Request = (method: string, params: unknown) => Promise<unknown>;

const field = (reply: unknown, name: string): unknown => (reply as Record<string, unknown> | null | undefined)?.[name];
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Asks the runtime whether `folder` is trusted. Only a plain yes is `trusted`; this never rejects. */
export async function folderTrust(request: Request, sessionId: string, folder: string | undefined, log: (line: string) => void): Promise<FolderTrust> {
  if (!folder) {
    return 'unknown';
  }
  try {
    const trusted = field(await request('session.permissions.folderTrust.isTrusted', { sessionId, path: folder }), 'trusted');
    return trusted === true ? 'trusted' : trusted === false ? 'untrusted' : 'unknown';
  } catch (err) {
    log(reason(err));
    return 'unknown';
  }
}

/** Gives an open session TRUSTED_OPTIONS. False when the runtime did not confirm it; this never rejects. */
export async function applyTrusted(request: Request, sessionId: string, log: (line: string) => void): Promise<boolean> {
  try {
    if (field(await request('session.options.update', { sessionId, ...TRUSTED_OPTIONS }), 'success') === true) {
      return true;
    }
    log('session.options.update was not confirmed.');
  } catch (err) {
    log(reason(err));
  }
  return false;
}
