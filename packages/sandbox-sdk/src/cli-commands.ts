import { openAsBlob } from 'node:fs';
import type { z } from 'zod';
import type { Client, RequestOptions } from './index.js';
import { SandboxError } from './transport.js';
import { input } from './types.js';

export type IO = {
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  fetch: typeof globalThis.fetch;
  stdout(value: string | Uint8Array): void | Promise<void>;
  stderr(value: string | Uint8Array): void | Promise<void>;
};

export const globals = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  url: { type: 'string' },
  org: { type: 'string' },
  'timeout-ms': { type: 'string' },
} as const;
export const flags = {
  input: { type: 'string' },
  'idempotency-key': { type: 'string' },
  cursor: { type: 'string' },
  limit: { type: 'string' },
  provider: { type: 'string' },
  size: { type: 'string' },
  repo: { type: 'string' },
  branch: { type: 'string' },
  label: { type: 'string' },
  wait: { type: 'boolean' },
  cwd: { type: 'string' },
  'timeout-seconds': { type: 'string' },
  signal: { type: 'string' },
  mode: { type: 'string' },
  'file-mode': { type: 'string' },
  path: { type: 'string' },
  revision: { type: 'string' },
  'change-scope': { type: 'string' },
  model: { type: 'string' },
  agent: { type: 'string' },
  effort: { type: 'string' },
  'unattended-mode': { type: 'string' },
  follow: { type: 'boolean' },
  max: { type: 'string' },
  scope: { type: 'string', multiple: true },
} as const;

export type Values = Record<string, string | boolean | string[] | undefined>;
export type CommandContext = {
  client: Client;
  args: string[];
  argsAfterDash: string[];
  values: Values;
  io: IO;
  request: RequestOptions;
  print(value: unknown): Promise<void>;
};

type Outcome = { exitCode?: number; value?: unknown };
type Command = {
  usage: string;
  argc: number | [min: number, max: number];
  flags?: readonly (keyof typeof flags)[];
  acceptsArgv?: boolean;
  run(context: CommandContext): Promise<Outcome>;
};

export function usageError(message: string): never {
  throw new SandboxError(message, 'InvalidRequest', 'usage_error');
}

export function str(values: Values, name: string): string | undefined {
  const value = values[name];
  if (typeof value === 'string') return value;
}

export function integer(values: Values, name: string, min = 1): number | undefined {
  const raw = str(values, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min) {
    usageError(`--${name} must be an integer of at least ${min}.`);
  }
  return value;
}

function operand(args: string[], index = 0): string {
  const value = args[index];
  if (value === undefined || value === '') usageError('A required argument is missing.');
  return value;
}

function page({ request, values }: CommandContext) {
  return { ...request, cursor: str(values, 'cursor'), limit: integer(values, 'limit') };
}

function idempotent({ request, values }: CommandContext) {
  return { ...request, idempotencyKey: str(values, 'idempotency-key') };
}

async function jsonInput<Schema extends z.ZodType>(
  values: Values,
  schema: Schema
): Promise<z.output<Schema>> {
  const path = str(values, 'input');
  if (!path) usageError('Use --input FILE to supply JSON.');
  let file: Blob;
  try {
    file = await openAsBlob(path);
  } catch {
    usageError('Could not open the input file.');
  }
  if (file.size > 1024 * 1024) usageError('The input file must be at most 1 MiB.');
  let data: string;
  try {
    data = await file.text();
  } catch {
    usageError('Could not read the input file.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    usageError('The input file must contain valid JSON.');
  }
  const result = schema.safeParse(parsed);
  if (!result.success) usageError('The input file does not match the command schema.');
  return result.data;
}

const pagingFlags = ['cursor', 'limit'] as const;
const writeFlag = ['idempotency-key'] as const;
const messageFlags = ['model', 'agent', 'effort', 'unattended-mode', ...writeFlag] as const;
const commandFlags = ['cwd', 'timeout-seconds', ...writeFlag] as const;

function getSandbox({ client, args, request }: CommandContext) {
  return client.sandboxes.get(operand(args), request);
}

function getChat({ client, args, request }: CommandContext) {
  return client.chats.get(operand(args), request);
}

async function createSandbox(context: CommandContext) {
  const { client, values } = context;
  const repository = str(values, 'repo');
  if (
    str(values, 'input') !== undefined &&
    ['provider', 'size', 'label', 'repo', 'branch'].some(name => name in values)
  ) {
    usageError('--input cannot be combined with --provider, --size, --label, --repo, or --branch.');
  }
  const body =
    str(values, 'input') === undefined
      ? {
          provider: str(values, 'provider'),
          size: str(values, 'size'),
          label: str(values, 'label'),
          repositories:
            repository === undefined
              ? undefined
              : [
                  {
                    platform: 'github',
                    fullName: repository,
                    branch: str(values, 'branch'),
                  },
                ],
        }
      : await jsonInput(values, input.sandbox);
  const parsed = input.sandbox.safeParse(body);
  if (!parsed.success) usageError('Invalid sandbox options.');
  if (str(values, 'branch') !== undefined && repository === undefined)
    usageError('--branch requires --repo.');
  return (await client.sandboxes.create(parsed.data, idempotent(context))).info;
}

function commandOptions(context: CommandContext) {
  return {
    ...idempotent(context),
    cwd: str(context.values, 'cwd'),
    timeoutSeconds: integer(context.values, 'timeout-seconds'),
  };
}

function terminalCode(
  exitCode: number | null,
  signal: string | null,
  timedOut: boolean | null
): number {
  if (timedOut) return 124;
  if (exitCode !== null) return exitCode >= 0 && exitCode <= 255 ? exitCode : 1;
  if (signal === 'TERM' || signal === 'SIGTERM') return 143;
  if (signal === 'KILL' || signal === 'SIGKILL') return 137;
  if (signal === 'INT' || signal === 'SIGINT') return 130;
  return 1;
}

async function exec(context: CommandContext): Promise<Outcome> {
  const { io, argsAfterDash, values } = context;
  if (!argsAfterDash.length) usageError('Use -- before the command and its arguments.');
  const json = values.json === true;
  const sandbox = await getSandbox(context);
  const result = await sandbox.exec(argsAfterDash, {
    ...commandOptions(context),
    onOutput: json
      ? undefined
      : (target, text) => (target === 'stdout' ? io.stdout(text) : io.stderr(text)),
  });
  if (json) return { value: result };
  if (result.outputGaps.length)
    await io.stderr('Warning: Some remote process output is missing.\n');
  return { exitCode: terminalCode(result.exitCode, result.signal, result.timedOut) };
}

async function spawn(context: CommandContext): Promise<Outcome> {
  if (!context.argsAfterDash.length) usageError('Use -- before the command and its arguments.');
  const sandbox = await getSandbox(context);
  const process = await sandbox.spawn(context.argsAfterDash, {
    ...commandOptions(context),
    detached: true,
  });
  return { value: { pid: process.pid } };
}

async function readFileCommand(context: CommandContext): Promise<Outcome> {
  const { args, io, request, values } = context;
  const sandbox = await getSandbox(context);
  const path = operand(args, 1);
  const bytes = await sandbox.files.read(path, request);
  if (values.json)
    return {
      value: {
        path,
        encoding: 'base64',
        data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
      },
    };
  await io.stdout(bytes);
  return {};
}

async function putFileCommand(context: CommandContext): Promise<Outcome> {
  const { args, request, values } = context;
  const mode = str(values, 'file-mode');
  if (mode !== undefined && mode !== 'create' && mode !== 'append' && mode !== 'overwrite') {
    usageError('--file-mode must be create, append, or overwrite.');
  }
  const sandbox = await getSandbox(context);
  const content = await openAsBlob(operand(args, 2));
  return {
    value: await sandbox.files.write(operand(args, 1), content, {
      ...request,
      fileMode: mode,
      mode: str(values, 'mode'),
    }),
  };
}

function message(context: CommandContext) {
  const { args, values } = context;
  const body = {
    prompt: operand(args, 1),
    model: str(values, 'model'),
    agent: str(values, 'agent'),
    effort: str(values, 'effort'),
    unattendedMode: str(values, 'unattended-mode'),
  };
  const parsed = input.message.safeParse(body);
  if (!parsed.success) usageError('Invalid chat message options.');
  return parsed.data;
}

export const commands = {
  me: {
    usage: 'me',
    argc: 0,
    async run({ client, request }) {
      return { value: await client.me(request) };
    },
  },
  options: {
    usage: 'options',
    argc: 0,
    async run({ client, request }) {
      return { value: await client.sandboxes.options(request) };
    },
  },
  create: {
    usage: 'create [--provider PROVIDER] [--size SIZE] [--repo OWNER/NAME] [--input FILE]',
    argc: 0,
    flags: ['input', 'provider', 'size', 'repo', 'branch', 'label', ...writeFlag],
    async run(context) {
      return { value: await createSandbox(context) };
    },
  },
  ls: {
    usage: 'ls [--cursor CURSOR] [--limit N]',
    argc: 0,
    flags: pagingFlags,
    async run(context) {
      return { value: await context.client.sandboxes.list(page(context)) };
    },
  },
  get: {
    usage: 'get SANDBOX',
    argc: 1,
    async run(context) {
      return { value: (await getSandbox(context)).info };
    },
  },
  start: {
    usage: 'start SANDBOX [--wait]',
    argc: 1,
    flags: ['wait'],
    async run(context) {
      const { values, request } = context;
      const sandbox = await getSandbox(context);
      const started = await sandbox.start(request);
      return { value: values.wait ? await sandbox.waitReady(request) : started };
    },
  },
  stop: {
    usage: 'stop SANDBOX',
    argc: 1,
    async run({ client, args, request }) {
      return { value: await client.sandboxes.stop(operand(args), request) };
    },
  },
  rm: {
    usage: 'rm SANDBOX',
    argc: 1,
    async run({ client, args, request }) {
      return { value: await client.sandboxes.delete(operand(args), request) };
    },
  },
  exec: {
    usage: 'exec SANDBOX [--cwd PATH] -- COMMAND [ARGS...]',
    argc: 1,
    flags: commandFlags,
    acceptsArgv: true,
    run: exec,
  },
  spawn: {
    usage: 'spawn SANDBOX [--cwd PATH] -- COMMAND [ARGS...]',
    argc: 1,
    flags: commandFlags,
    acceptsArgv: true,
    run: spawn,
  },
  ps: {
    usage: 'ps SANDBOX',
    argc: 1,
    async run(context) {
      return { value: await (await getSandbox(context)).processes.list(context.request) };
    },
  },
  kill: {
    usage: 'kill SANDBOX PID [--signal TERM|KILL|INT]',
    argc: 2,
    flags: ['signal'],
    async run(context) {
      const signal = input.processSignal.safeParse({
        signal: str(context.values, 'signal') ?? 'TERM',
      });
      if (!signal.success) usageError('--signal must be TERM, KILL, or INT.');
      return {
        value: await (
          await getSandbox(context)
        ).processes.signal(operand(context.args, 1), signal.data.signal, context.request),
      };
    },
  },
  'files get': { usage: 'files get SANDBOX PATH', argc: 2, run: readFileCommand },
  'files put': {
    usage: 'files put SANDBOX PATH LOCAL_FILE [--file-mode MODE] [--mode OCTAL]',
    argc: 3,
    flags: ['file-mode', 'mode'],
    run: putFileCommand,
  },
  'files ls': {
    usage: 'files ls SANDBOX [PATH]',
    argc: [1, 2],
    flags: pagingFlags,
    async run(context) {
      return {
        value: await (await getSandbox(context)).files.list(context.args[1], page(context)),
      };
    },
  },
  'files rm': {
    usage: 'files rm SANDBOX PATH',
    argc: 2,
    async run(context) {
      await (await getSandbox(context)).files.remove(operand(context.args, 1), context.request);
      return { value: { removed: true } };
    },
  },
  preview: {
    usage: 'preview SANDBOX PORT [--path PATH] [--label LABEL]',
    argc: 2,
    flags: ['path', 'label'],
    async run(context) {
      const port = Number(operand(context.args, 1));
      if (!Number.isInteger(port) || port < 1024 || port > 65_535)
        usageError('Port must be between 1024 and 65535.');
      return {
        value: await (
          await getSandbox(context)
        ).preview(port, {
          ...context.request,
          path: str(context.values, 'path'),
          label: str(context.values, 'label'),
        }),
      };
    },
  },
  changes: {
    usage: 'changes SANDBOX [--path PATH --revision REVISION [--change-scope SCOPE]]',
    argc: 1,
    flags: ['path', 'revision', 'change-scope'],
    async run(context) {
      const path = str(context.values, 'path');
      const revision = integer(context.values, 'revision');
      const scope = str(context.values, 'change-scope');
      if (scope !== undefined && scope !== 'uncommitted' && scope !== 'against-base-branch')
        usageError('Invalid --change-scope.');
      const sandbox = await getSandbox(context);
      if (path === undefined && revision === undefined && scope === undefined)
        return { value: await sandbox.changes(context.request) };
      if (!path || !revision) usageError('--path and --revision must be used together.');
      const bytes = await sandbox.changeFile(path, revision, { ...context.request, scope });
      if (context.values.json)
        return {
          value: {
            path,
            revision,
            encoding: 'base64',
            data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
          },
        };
      await context.io.stdout(bytes);
      return {};
    },
  },
  'chat new': {
    usage: 'chat new SANDBOX PROMPT --model MODEL',
    argc: 2,
    flags: messageFlags,
    async run(context) {
      const { chat, initialTurn } = await (
        await getSandbox(context)
      ).chats.create(message(context), idempotent(context));
      return { value: { chat: chat.info, initialTurn } };
    },
  },
  'chat ls': {
    usage: 'chat ls [SANDBOX | --limit N]',
    argc: [0, 1],
    flags: ['limit'],
    async run(context) {
      const limit = integer(context.values, 'limit');
      if (context.args.length && limit !== undefined)
        usageError('--limit is for the global chat list.');
      return {
        value: context.args.length
          ? await (await getSandbox(context)).chats.list(context.request)
          : await context.client.chats.list({ ...context.request, limit }),
      };
    },
  },
  'chat get': {
    usage: 'chat get CHAT',
    argc: 1,
    async run(context) {
      return { value: (await getChat(context)).info };
    },
  },
  'chat send': {
    usage: 'chat send CHAT PROMPT --model MODEL',
    argc: 2,
    flags: messageFlags,
    async run(context) {
      const { prompt, ...body } = message(context);
      return {
        value: await (await getChat(context)).send(prompt, { ...body, ...idempotent(context) }),
      };
    },
  },
  'chat wait': {
    usage: 'chat wait CHAT MESSAGE',
    argc: 2,
    async run(context) {
      const turn = await (
        await getChat(context)
      ).waitTurn(operand(context.args, 1), context.request);
      return { value: turn, exitCode: turn.status === 'completed' ? 0 : 1 };
    },
  },
  'chat digest': {
    usage: 'chat digest CHAT MESSAGE [--max CHARS]',
    argc: 2,
    flags: ['max'],
    async run(context) {
      return {
        value: await (
          await getChat(context)
        ).digest(operand(context.args, 1), {
          ...context.request,
          max: integer(context.values, 'max'),
        }),
      };
    },
  },
  'chat tool': {
    usage: 'chat tool CHAT REF',
    argc: 2,
    async run(context) {
      return {
        value: await (await getChat(context)).tool(operand(context.args, 1), context.request),
      };
    },
  },
  'chat events': {
    usage: 'chat events CHAT [--follow] [--cursor CURSOR]',
    argc: 1,
    flags: ['follow', ...pagingFlags],
    async run(context) {
      const chat = await getChat(context);
      for await (const event of chat.events({
        ...page(context),
        follow: context.values.follow === true,
      })) {
        await context.print(event);
      }
      return {};
    },
  },
  'chat interrupt': {
    usage: 'chat interrupt CHAT',
    argc: 1,
    async run({ client, args, request }) {
      return { value: await client.chats.interrupt(operand(args), request) };
    },
  },
  'chat stop': {
    usage: 'chat stop CHAT',
    argc: 1,
    async run({ client, args, request }) {
      return { value: await client.chats.stop(operand(args), request) };
    },
  },
  'chat rm': {
    usage: 'chat rm CHAT',
    argc: 1,
    flags: writeFlag,
    async run(context) {
      return {
        value: await context.client.chats.delete(operand(context.args), idempotent(context)),
      };
    },
  },
  'chat interactions ls': {
    usage: 'chat interactions ls CHAT',
    argc: 1,
    async run(context) {
      return { value: await (await getChat(context)).interactions.list(context.request) };
    },
  },
  'chat interactions reply': {
    usage: 'chat interactions reply CHAT INTERACTION --input FILE',
    argc: 2,
    flags: ['input'],
    async run(context) {
      const body = await jsonInput(context.values, input.interactionReply);
      return {
        value: await (
          await getChat(context)
        ).interactions.reply(operand(context.args, 1), body, context.request),
      };
    },
  },
  'chat interactions reject': {
    usage: 'chat interactions reject CHAT INTERACTION',
    argc: 2,
    async run({ client, args, request }) {
      return {
        value: await client.chats.rejectInteraction(operand(args), operand(args, 1), request),
      };
    },
  },
  'envs ls': {
    usage: 'envs ls',
    argc: 0,
    async run({ client, request }) {
      return { value: await client.environments.list(request) };
    },
  },
  'envs get': {
    usage: 'envs get ENVIRONMENT',
    argc: 1,
    async run({ client, args, request }) {
      return { value: await client.environments.get(operand(args), request) };
    },
  },
  'envs create': {
    usage: 'envs create --input FILE',
    argc: 0,
    flags: ['input', ...writeFlag],
    async run(context) {
      return {
        value: await context.client.environments.create(
          await jsonInput(context.values, input.environment),
          idempotent(context)
        ),
      };
    },
  },
  'envs update': {
    usage: 'envs update ENVIRONMENT --input FILE',
    argc: 1,
    flags: ['input'],
    async run({ client, args, values, request }) {
      return {
        value: await client.environments.update(
          operand(args),
          await jsonInput(values, input.environmentUpdate),
          request
        ),
      };
    },
  },
  'envs rm': {
    usage: 'envs rm ENVIRONMENT',
    argc: 1,
    async run({ client, args, request }) {
      return { value: await client.environments.delete(operand(args), request) };
    },
  },
  'envs build': {
    usage: 'envs build ENVIRONMENT --revision REVISION',
    argc: 1,
    flags: ['revision', ...writeFlag],
    async run(context) {
      const revision = integer(context.values, 'revision');
      if (revision === undefined) usageError('--revision is required.');
      return {
        value: await context.client.environments.build(
          operand(context.args),
          { expectedRevision: revision },
          idempotent(context)
        ),
      };
    },
  },
  'envs build-status': {
    usage: 'envs build-status ENVIRONMENT [BUILD]',
    argc: [1, 2],
    async run({ client, args, request }) {
      const environment = operand(args);
      const build = args[1];
      return {
        value: build
          ? await client.environments.getBuild(environment, build, request)
          : await client.environments.buildStatus(environment, request),
      };
    },
  },
  'envs build-logs': {
    usage: 'envs build-logs ENVIRONMENT BUILD',
    argc: 2,
    flags: pagingFlags,
    async run(context) {
      return {
        value: await context.client.environments.buildLogs(
          operand(context.args),
          operand(context.args, 1),
          {
            ...context.request,
            cursor: integer(context.values, 'cursor', 0),
            limit: integer(context.values, 'limit'),
          }
        ),
      };
    },
  },
  'envs cancel-build': {
    usage: 'envs cancel-build ENVIRONMENT BUILD',
    argc: 2,
    async run({ client, args, request }) {
      return {
        value: await client.environments.cancelBuild(operand(args), operand(args, 1), request),
      };
    },
  },
  'profiles ls': {
    usage: 'profiles ls',
    argc: 0,
    async run({ client, request }) {
      return { value: await client.profiles.list(request) };
    },
  },
  'profiles get': {
    usage: 'profiles get PROFILE',
    argc: 1,
    async run({ client, args, request }) {
      return { value: await client.profiles.get(operand(args), request) };
    },
  },
  'profiles create': {
    usage: 'profiles create --input FILE',
    argc: 0,
    flags: ['input', ...writeFlag],
    async run(context) {
      return {
        value: await context.client.profiles.create(
          await jsonInput(context.values, input.profile),
          idempotent(context)
        ),
      };
    },
  },
  'profiles update': {
    usage: 'profiles update PROFILE --input FILE',
    argc: 1,
    flags: ['input'],
    async run({ client, args, values, request }) {
      return {
        value: await client.profiles.update(
          operand(args),
          await jsonInput(values, input.profileUpdate),
          request
        ),
      };
    },
  },
  'profiles rm': {
    usage: 'profiles rm PROFILE',
    argc: 1,
    async run({ client, args, request }) {
      return { value: await client.profiles.delete(operand(args), request) };
    },
  },
} satisfies Record<string, Command>;

export function findCommand(args: string[]) {
  const names = Object.keys(commands);
  const name = names.find(
    candidate => args.slice(0, candidate.split(' ').length).join(' ') === candidate
  );
  if (!name) return;
  const command: Command = commands[name as keyof typeof commands];
  return { command, args: args.slice(name.split(' ').length) };
}
