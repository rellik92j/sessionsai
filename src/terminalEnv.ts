// What VS Code gives the shell of a terminal as its environment, worked out from its settings. Read from VS Code 1.151.1.
// No VS Code imports here, so it can be unit-tested with plain Node.

/** `terminal.integrated.env`, `.defaultProfile` and `.profiles`, each as set for this platform (`.windows`, say). */
export interface TerminalEnvSettings {
  env?: unknown;
  defaultProfile?: unknown;
  profiles?: unknown;
}

/** `name` as `env` has it, if it does; Windows variable names ignore case. */
export const envKey = (env: object, name: string, platform: string): string | undefined =>
  Object.keys(env).find((k) => (platform === 'win32' ? k.toUpperCase() === name.toUpperCase() : k === name));

const asObject = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** Whether `terminal.integrated.env` sets `name`, or takes it away, for the program an extension's terminal starts. */
export const setsVariable = (name: string, { env }: TerminalEnvSettings, platform: string = process.platform): boolean => envKey(asObject(env), name, platform) !== undefined;

/**
 * The value of the variable `name` in a terminal of VS Code's default profile: the profile's own, else the terminal
 * setting's, else the one in `env`, VS Code's environment. In a setting, anything but a string takes the variable away, and
 * `${env:NAME}` is filled in from `env`. `{}` when the terminal has none. Undefined when it can't be told: another `${...}`,
 * or a profile that has the variable while the settings don't say which profile is the default. What sets it later, a shell's
 * startup file or another extension, can't be seen from here.
 */
export function terminalVariable(name: string, settings: TerminalEnvSettings, env: NodeJS.ProcessEnv, platform: string = process.platform): { value?: string } | undefined {
  const inherited = (variable: string) => env[envKey(env, variable, platform) ?? variable];
  const profiles = asObject(settings.profiles);
  const profile = typeof settings.defaultProfile === 'string' ? profiles[settings.defaultProfile] : undefined;
  const has = (from: unknown) => envKey(asObject(from), name, platform) !== undefined;
  if (!profile && Object.values(profiles).some((p) => has(asObject(p).env))) {
    return undefined;
  }
  const from = asObject([asObject(profile).env, settings.env].find(has));
  const key = envKey(from, name, platform);
  if (key === undefined) {
    return { value: inherited(name) };
  }
  const set = from[key];
  if (typeof set !== 'string') {
    return {};
  }
  const value = set.replace(/\$\{env:([^{}]+)\}/g, (_, variable: string) => inherited(variable) ?? '');
  return value.includes('${') ? undefined : { value };
}
