// End-to-end tests only (docs/dev/e2e.md): the SESSIONSAI_E2E_* variables that point the extension at a stand-in
// (the `claude` and `copilot` it starts, the managed settings folder it reads, the file Reveal Log records to). They
// are honoured only while the extension runs in development or test mode, as the e2e harness loads it
// (--extensionDevelopmentPath), never in production, so an installed extension cannot be redirected by a stray
// variable (SA-245, SA-256). No VS Code imports here, so it can be
// unit-tested with plain Node.

import { appendFileSync } from 'fs';

let honoured = false;

/** Turns the stand-in variables on or off; activate sets it from the extension's mode. Off until then. */
export function honourE2eEnv(on: boolean): void {
  honoured = on;
}

/** The value of stand-in variable `name`, or undefined when it is unset or the extension runs in production. */
export function e2eEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return honoured ? env[name] || undefined : undefined;
}

/** The events file the harness reads (the stand-ins write to it too). */
const EVENTS_ENV = 'SESSIONSAI_E2E_EVENTS';

/**
 * Appends one line to the e2e events file, for a scenario to read back what the extension decided where the page
 * cannot show it. Does nothing when the variable is unset or in production, and never throws: a test aid must not
 * break the extension.
 */
export function e2eRecord(event: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): void {
  const file = e2eEnv(EVENTS_ENV, env);
  if (!file) {
    return;
  }
  try {
    appendFileSync(file, JSON.stringify({ t: Date.now(), ...event }) + '\n');
  } catch {
    // The sandbox is going away, or the file is held: the line is only a diagnostic.
  }
}
