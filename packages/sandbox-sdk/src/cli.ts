import { inspect, parseArgs } from 'node:util';
import {
  commands,
  findCommand,
  flags,
  globals,
  integer,
  str,
  usageError,
  type IO,
  type Values,
} from './cli-commands.js';
import { connect, connection, login } from './credentials.js';
import { sandboxScopes, type SandboxV1Scope } from './types.js';
import { SandboxError, within } from './transport.js';

const loginUsage = 'login [--scope use|read|config]';
function help(prefix: string[]): string[] {
  if (prefix[0] === 'login') return [loginUsage];
  const selected = findCommand(prefix);
  if (selected) return [selected.command.usage];
  const all = [loginUsage, ...Object.values(commands).map(command => command.usage)];
  return prefix.length === 0
    ? all
    : all.filter(command => command.startsWith(prefix.join(' ') + ' '));
}

function format(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if ('items' in value && Array.isArray(value.items)) {
      const items: unknown[] = value.items;
      return items.length === 0 ? 'No results.' : items.map(format).join('\n');
    }
    if ('text' in value && typeof value.text === 'string') return value.text;
    if ('url' in value && typeof value.url === 'string') return value.url;
    if (
      'id' in value &&
      typeof value.id === 'string' &&
      'status' in value &&
      typeof value.status === 'string'
    ) {
      const label = 'label' in value && typeof value.label === 'string' ? `  ${value.label}` : '';
      return `${value.id}  ${value.status}${label}`;
    }
  }
  return inspect(value, { colors: false, depth: 6, compact: true });
}

function loginScopes(values: Values): SandboxV1Scope[] {
  const scopes = values.scope ?? ['use'];
  if (!Array.isArray(scopes)) usageError('Invalid login scope.');
  const selected = new Set<SandboxV1Scope>();
  for (const scope of scopes) {
    if (scope !== 'use' && scope !== 'read' && scope !== 'config')
      usageError('Use --scope use, read, or config.');
    selected.add(sandboxScopes[scope]);
  }
  return [...selected];
}

export async function runCli(argv: string[], io: IO): Promise<number> {
  const separator = argv.indexOf('--');
  const head = separator < 0 ? argv : argv.slice(0, separator);
  const argsAfterDash = separator < 0 ? [] : argv.slice(separator + 1);
  const args = head[0] === 'sandbox' ? head.slice(1) : head;
  const json = args.includes('--json');
  const print = async (value: unknown) =>
    io.stdout(`${json ? JSON.stringify(value) : format(value)}\n`);
  try {
    let parsed;
    try {
      parsed = parseArgs({ args, options: { ...globals, ...flags }, allowPositionals: true });
    } catch {
      usageError('Invalid command arguments. Run kilo sandbox --help.');
    }
    const { values, positionals } = parsed;
    if (values.help || !positionals.length) {
      const usage = help(positionals);
      if (!usage.length) usageError('Unknown sandbox command.');
      await print(
        json ? { commands: usage } : usage.map(line => `kilo sandbox ${line}`).join('\n')
      );
      return 0;
    }

    const isLogin = positionals[0] === 'login';
    const selected = isLogin ? undefined : findCommand(positionals);
    if (!isLogin && !selected) usageError('Unknown sandbox command. Run kilo sandbox --help.');
    const allowed = new Set<string>([
      ...Object.keys(globals),
      ...(isLogin ? ['scope'] : (selected?.command.flags ?? [])),
    ]);
    for (const name of Object.keys(values)) {
      if (!allowed.has(name)) usageError(`--${name} is unavailable for this command.`);
    }

    const timeoutMs = integer(values, 'timeout-ms');
    const config = connection(io.env, {
      fetch: io.fetch,
      signal: io.signal,
      url: str(values, 'url'),
      organizationId: str(values, 'org'),
    });
    if (isLogin) {
      if (positionals.length !== 1 || separator >= 0) usageError(loginUsage);
      const session = await within(
        { signal: io.signal, timeoutMs },
        op =>
          login({ ...config, signal: op.signal }, loginScopes(values), message =>
            io.stderr(message)
          ),
        900_000
      );
      await print(session);
      return 0;
    }
    if (!selected) usageError('Unknown sandbox command.');
    const { command, args: operands } = selected;
    const [min, max] =
      typeof command.argc === 'number' ? [command.argc, command.argc] : command.argc;
    if (
      operands.length < min ||
      operands.length > max ||
      (separator >= 0 && !command.acceptsArgv)
    ) {
      usageError(`Usage: kilo sandbox ${command.usage}`);
    }
    return await within(
      { signal: io.signal, timeoutMs },
      async op => {
        const client = await connect({ ...config, signal: op.signal });
        const outcome = await command.run({
          client,
          args: operands,
          argsAfterDash,
          values,
          io,
          request: { signal: op.signal, timeoutMs },
          print,
        });
        if (outcome.value !== undefined) await print(outcome.value);
        return outcome.exitCode ?? 0;
      },
      600_000
    );
  } catch (error) {
    const failure =
      error instanceof SandboxError
        ? error
        : io.signal.aborted
          ? new SandboxError('The sandbox command was canceled.', 'Canceled', 'canceled')
          : new SandboxError('The sandbox command failed.', 'Error', 'command_failed');
    if (json) {
      const { kind, code, status, retryable, details, message } = failure;
      await io.stderr(
        `${JSON.stringify({ error: { kind, code, status, retryable, details, message } })}\n`
      );
    } else {
      await io.stderr(`${failure.message}\n`);
    }
    if (failure.code === 'usage_error' || failure.code === 'invalid_option') return 2;
    if (failure.code === 'canceled' || (failure.code === 'aborted' && io.signal.aborted))
      return 130;
    return 1;
  }
}
