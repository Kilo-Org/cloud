#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  exitStatusOf,
  MAX_RECONNECTS,
  nextReconnectFailureCount,
  openTerminal,
  reconnectDelayMs,
} from './cli-terminal.js';
import { createClient } from './index.js';
import { SandboxError } from './transport.js';
import type { TerminalClosed, TerminalConnection } from './terminal.js';

const usage = `Usage: kilo-sandbox ssh <sandbox-id> [options]

Opens an interactive shell in a sandbox.

Options:
  --token-file <path>  Read the credential from this file; it is read again on each
                       request, so a refreshed file lets a long session reconnect.
                       Without it, KILO_SANDBOX_TOKEN is used.
  --org <id>           Organization of an organization credential
                       (or KILO_SANDBOX_ORGANIZATION_ID).
  --cwd <path>         Start directory, relative to the workspace.
  --terminal <id>      Attach to a terminal that is still open instead of a new one.

KILO_SANDBOX_URL selects another API origin.`;

function fail(message: string): never {
  process.stderr.write(`kilo-sandbox: ${message}\n`);
  process.exit(1);
}

function errorMessage(error: unknown): string {
  if (error instanceof SandboxError) return `${error.message} (${error.code})`;
  return error instanceof Error ? error.message : String(error);
}

async function ssh(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'token-file': { type: 'string' },
      org: { type: 'string' },
      cwd: { type: 'string' },
      terminal: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(`${usage}\n`);
    return 0;
  }
  const sandboxId = positionals[0];
  if (sandboxId === undefined || positionals.length > 1) fail(usage);
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    fail('ssh needs an interactive terminal on stdin and stdout.');
  }
  const tokenFile = values['token-file'];
  const envToken = process.env.KILO_SANDBOX_TOKEN;
  if (tokenFile === undefined && !envToken) {
    fail('Set KILO_SANDBOX_TOKEN or pass --token-file.');
  }
  const organizationId = values.org ?? process.env.KILO_SANDBOX_ORGANIZATION_ID;
  const client = createClient({
    token: async () =>
      tokenFile === undefined ? (envToken ?? '') : (await readFile(tokenFile, 'utf8')).trim(),
    ...(organizationId ? { organizationId } : {}),
  });

  const size = () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 });
  const terminal = await openTerminal(client, {
    sandboxId,
    ...size(),
    ...(values.cwd === undefined ? {} : { cwd: values.cwd }),
    ...(values.terminal === undefined ? {} : { terminalId: values.terminal }),
    onStarting: () => process.stderr.write('Starting the sandbox...\n'),
  });

  let current: TerminalConnection | null = null;
  let hangUpStatus: number | null = null;
  let resolveHangUp!: (status: number) => void;
  const hangUpResult = new Promise<number>(resolve => {
    resolveHangUp = resolve;
  });
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  const onResize = () => {
    const { cols, rows } = size();
    current?.resize(cols, rows);
  };
  process.stdout.on('resize', onResize);
  const restore = () => {
    process.stdout.off('resize', onResize);
    if (stdin.isTTY) stdin.setRawMode(false);
    stdin.pause();
  };
  const hangUp = (status: number) => {
    if (hangUpStatus !== null) return;
    hangUpStatus = status;
    restore();
    // The shell would otherwise wait 10 minutes for a client that is not coming back.
    void terminal
      .close({ timeoutMs: 5_000 })
      .catch(() => undefined)
      .then(() => resolveHangUp(status));
  };
  stdin.on('data', (chunk: Buffer) => {
    if (current !== null) current.write(chunk);
    else if (chunk.includes(0x03)) hangUp(130);
  });
  process.once('SIGHUP', () => hangUp(129));
  process.once('SIGINT', () => hangUp(130));
  process.once('SIGTERM', () => hangUp(143));

  const raceHangUp = <T>(work: Promise<T>) =>
    Promise.race([
      work.then(value => ({ kind: 'work' as const, value })),
      hangUpResult.then(status => ({ kind: 'hangUp' as const, status })),
    ]);

  let failures = 0;
  try {
    for (;;) {
      if (hangUpStatus !== null) return hangUpResult;
      let closed: TerminalClosed;
      let connectedAt: number | null = null;
      try {
        const outcome = await raceHangUp(
          (async () => {
            const connection = await terminal.connect({
              onData: data => process.stdout.write(data),
            });
            current = connection;
            connectedAt = Date.now();
            onResize();
            return await connection.closed;
          })()
        );
        if (outcome.kind === 'hangUp') return outcome.status;
        closed = outcome.value;
      } catch (error) {
        closed = { kind: 'disconnected', code: 1006, reason: errorMessage(error) };
      } finally {
        current = null;
      }
      if (hangUpStatus !== null) return hangUpResult;
      switch (closed.kind) {
        case 'exited':
          return exitStatusOf(closed.exit);
        case 'replaced':
          process.stderr.write('\r\nAnother client took over this terminal.\r\n');
          return 1;
        case 'not_found':
          process.stderr.write('\r\nThe terminal is no longer open.\r\n');
          return 1;
        case 'reauthenticate':
          if (tokenFile === undefined) {
            process.stderr.write(
              `\r\nThe credential expired. Set a new KILO_SANDBOX_TOKEN and run with --terminal ${terminal.id} within 10 minutes to continue.\r\n`
            );
            return 1;
          }
          // The token file is read again on the next connect.
          break;
        case 'disconnected':
          break;
      }
      failures = nextReconnectFailureCount(failures, connectedAt, Date.now());
      if (failures > MAX_RECONNECTS) {
        process.stderr.write(
          `\r\nThe connection keeps failing. Run with --terminal ${terminal.id} within 10 minutes to continue.\r\n`
        );
        return 1;
      }
      process.stderr.write('\r\n[reconnecting...]\r\n');
      const waited = await raceHangUp(
        new Promise<void>(resolve => setTimeout(resolve, reconnectDelayMs(failures)))
      );
      if (waited.kind === 'hangUp') return waited.status;
    }
  } finally {
    restore();
  }
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'ssh') return ssh(rest);
  process.stderr.write(`${usage}\n`);
  return command === undefined || command === '--help' || command === '-h' ? 0 : 1;
}

main().then(
  code => process.exit(code),
  (error: unknown) => fail(errorMessage(error))
);
