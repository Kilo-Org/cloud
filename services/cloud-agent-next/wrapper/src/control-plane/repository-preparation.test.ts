import { describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CONTROL_PLANE_COMMAND_FAILURE_OUTPUT_MAX_LENGTH,
  CONTROL_PLANE_SETUP_EVENTS,
  CONTROL_PLANE_SETUP_OUTPUT_MAX_LENGTH,
  controlPlaneSetupEventSchema,
  type ControlPlaneSetupEvent,
} from '../../../src/shared/control-plane-protocol.js';
import { WrapperBootstrapError } from '../bootstrap-error.js';
import { git, type ExecResult, type ProcessOptions } from '../utils.js';
import {
  createRepositoryPreparation,
  SETUP_OUTPUT_COMMAND_MAX_CHARS,
  SETUP_OUTPUT_COMMAND_MAX_EVENTS,
  SETUP_OUTPUT_EVENT_LIMIT,
  SETUP_OUTPUT_FLUSH_INTERVAL_MS,
  withGitLfsDisabledEnv,
} from './repository-preparation.js';

function result(exitCode: number): ExecResult {
  return { stdout: '', stderr: '', exitCode };
}

type SetupOutputEvent = Extract<
  ControlPlaneSetupEvent,
  { type: typeof CONTROL_PLANE_SETUP_EVENTS.output }
>;

function isSetupOutputEvent(event: ControlPlaneSetupEvent): event is SetupOutputEvent {
  return event.type === CONTROL_PLANE_SETUP_EVENTS.output;
}

function preparation(headCommitTimeoutSubtype?: 'commit_read_timeout') {
  return createRepositoryPreparation({
    runGit: async () => ({ ...result(124), terminationReason: 'timeout' }),
    runSetup: async () => result(0),
    sleep: async () => undefined,
    mkdir: async () => undefined,
    hasGit: async () => true,
    log: () => undefined,
    ...(headCommitTimeoutSubtype === undefined ? {} : { headCommitTimeoutSubtype }),
  });
}

describe('createRepositoryPreparation remote retry diagnostics', () => {
  it('logs the real subcommand of a retried remote command, not fetch', async () => {
    const logs: string[] = [];
    let calls = 0;
    const repository = createRepositoryPreparation({
      runGit: async () =>
        ++calls === 1
          ? {
              stdout: '',
              stderr:
                "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 503",
              exitCode: 128,
            }
          : result(0),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: message => logs.push(message),
    });

    const completed = await repository.runNetworkGit(
      [
        '-c',
        'http.https://github.com/.proactiveAuth=basic',
        '-c',
        'http.https://github.com/.followRedirects=false',
        'ls-remote',
        '--symref',
        '--',
        'https://github.com/o/r.git',
        'HEAD',
      ],
      { cwd: '/workspace/repo' },
      text => text,
      new AbortController().signal
    );

    expect(completed.exitCode).toBe(0);
    expect(logs).toEqual([
      'control-plane remote git retry operation=ls-remote attempt=2 of=3 subtype=git_remote_server_error',
    ]);
  });
});

describe('createRepositoryPreparation clone URL validation', () => {
  const rejectedUrls = [
    '',
    ' https://github.com/acme/repo.git',
    'https://github.com/acme/repo.git ',
    '-u--upload-pack=sh',
    '--upload-pack=sh',
    'https://github.com/acme/repo.git\n',
    'https://github.com/acme/repo\0.git',
    'file:///tmp/repo',
    'ext::sh -c id',
    'fd::3',
    'ssh://example.com/acme/repo.git',
    'git://example.com/acme/repo.git',
    '/tmp/repo',
    'example.com:acme/repo.git',
  ];

  it('refuses unsupported and option-like URLs before invoking git', async () => {
    for (const url of rejectedUrls) {
      const gitCalls: string[][] = [];
      let sleepCalls = 0;
      const repository = createRepositoryPreparation({
        runGit: async args => {
          gitCalls.push(args);
          return result(0);
        },
        runSetup: async () => result(0),
        sleep: async () => {
          sleepCalls += 1;
        },
        mkdir: async () => undefined,
        hasGit: async () => false,
        log: () => undefined,
      });

      const error = await repository
        .cloneRepository({
          git: { url, platform: 'github' },
          directory: '/workspace/repo',
          env: {},
          redact: text => text,
          signal: new AbortController().signal,
          onProgress: () => undefined,
        })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(WrapperBootstrapError);
      expect(error).toMatchObject({
        code: 'WORKSPACE_SETUP_FAILED',
        subtype: 'workspace_setup_unknown',
        retryable: false,
        message: 'Repository URL is not supported',
      });
      if (url.length > 0) expect((error as Error).message).not.toContain(url.trim());
      expect(gitCalls).toEqual([]);
      expect(sleepCalls).toBe(0);
    }
  });

  it('allows file URLs only behind the explicit test opt-in and still refuses ext URLs', async () => {
    const allowedCalls: Array<{ args: string[]; options?: ProcessOptions }> = [];
    const allowed = createRepositoryPreparation({
      runGit: async (args, options) => {
        allowedCalls.push({ args, options });
        return result(0);
      },
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => false,
      log: () => undefined,
      allowFileProtocolForTest: true,
    });
    await allowed.cloneRepository({
      git: { url: 'file:///tmp/fixture-origin.git' },
      directory: '/workspace/repo',
      env: {},
      redact: text => text,
      signal: new AbortController().signal,
      onProgress: () => undefined,
    });
    expect(allowedCalls).toHaveLength(1);
    expect(allowedCalls[0]?.args.slice(-3)).toEqual([
      '--',
      'file:///tmp/fixture-origin.git',
      '/workspace/repo',
    ]);
    expect(allowedCalls[0]?.options?.env?.GIT_ALLOW_PROTOCOL).toBe('https:http:file');

    const extError = await allowed
      .cloneRepository({
        git: { url: 'ext::sh -c id' },
        directory: '/workspace/other',
        env: {},
        redact: text => text,
        signal: new AbortController().signal,
        onProgress: () => undefined,
      })
      .catch((caught: unknown) => caught);
    expect(extError).toMatchObject({
      code: 'WORKSPACE_SETUP_FAILED',
      retryable: false,
    });
    expect(allowedCalls).toHaveLength(1);
  });

  it('clones http and https URLs after -- and enforces the protocol allowlist in clone and deepen envs', async () => {
    const happyUrls = [
      { url: 'https://example.com/acme/repo.git', cloneUrl: 'https://example.com/acme/repo.git' },
      { url: 'http://example.com/acme/repo.git', cloneUrl: 'http://example.com/acme/repo.git' },
    ];
    for (const { url, cloneUrl } of happyUrls) {
      const calls: Array<{ args: string[]; options?: ProcessOptions }> = [];
      const repository = createRepositoryPreparation({
        runGit: async (args, options) => {
          calls.push({ args, options });
          if (args.includes('--is-shallow-repository')) {
            return { stdout: 'true\n', stderr: '', exitCode: 0 };
          }
          if (args[0] === 'config' && args[1] === '--unset') return result(5);
          return result(0);
        },
        runSetup: async () => result(0),
        sleep: async () => undefined,
        mkdir: async () => undefined,
        hasGit: async () => false,
        log: () => undefined,
      });

      await repository.cloneRepository({
        git: { url, platform: 'github' },
        createdOnPlatform: 'webhook',
        directory: '/workspace/repo',
        env: {},
        redact: text => text,
        signal: new AbortController().signal,
        onProgress: () => undefined,
      });

      const cloneCall = calls.find(call => call.args.includes('clone'));
      expect(cloneCall?.args.slice(-3)).toEqual(['--', cloneUrl, '/workspace/repo']);
      expect(cloneCall?.options?.env?.GIT_ALLOW_PROTOCOL).toBe('https:http');
      const deepenCall = calls.find(call => call.args.includes('fetch'));
      expect(deepenCall?.options?.env?.GIT_ALLOW_PROTOCOL).toBe('https:http');
    }
  });
});

describe('createRepositoryPreparation headCommit timeout subtype', () => {
  it('keeps the legacy subtype when the caller selects none', async () => {
    // The environment builder omits the option, so it must keep the legacy value.
    const error = await preparation()
      .headCommit('/workspace/repo', {}, new AbortController().signal)
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: 'WORKSPACE_SETUP_FAILED',
      subtype: 'workspace_setup_unknown',
      message: 'Reading the repository commit timed out',
      retryable: true,
    });
  });

  it('reports the selected subtype and keeps the timeout and retry semantics', async () => {
    const calls: Array<{ timeoutMs?: number } | undefined> = [];
    const repository = createRepositoryPreparation({
      runGit: async (_args, options) => {
        calls.push(options);
        return { ...result(124), terminationReason: 'timeout' };
      },
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: () => undefined,
      headCommitTimeoutSubtype: 'commit_read_timeout',
    });

    const error = await repository
      .headCommit('/workspace/repo', {}, new AbortController().signal)
      .catch((caught: unknown) => caught);

    expect(calls).toEqual([expect.objectContaining({ timeoutMs: 30_000 })]);
    expect(error).toMatchObject({
      code: 'WORKSPACE_SETUP_FAILED',
      subtype: 'commit_read_timeout',
      message: 'Reading the repository commit timed out',
      retryable: true,
    });
  });

  it('returns the trimmed commit when the read succeeds', async () => {
    const repository = createRepositoryPreparation({
      runGit: async () => ({ stdout: 'abc123\n', stderr: '', exitCode: 0 }),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: () => undefined,
      headCommitTimeoutSubtype: 'commit_read_timeout',
    });

    const commit = await repository.headCommit('/workspace/repo', {}, new AbortController().signal);
    expect(commit).toBe('abc123');
  });
});

describe('createRepositoryPreparation setup command output logging', () => {
  it('shares the protocol setup-output limit and preserves the boundary', () => {
    expect(SETUP_OUTPUT_EVENT_LIMIT).toBe(CONTROL_PLANE_SETUP_OUTPUT_MAX_LENGTH);
    const event = (output: string): ControlPlaneSetupEvent => ({
      type: CONTROL_PLANE_SETUP_EVENTS.output,
      properties: { command: 1, output },
    });
    expect(() =>
      controlPlaneSetupEventSchema.parse(event('a'.repeat(CONTROL_PLANE_SETUP_OUTPUT_MAX_LENGTH)))
    ).not.toThrow();
    expect(() =>
      controlPlaneSetupEventSchema.parse(
        event('a'.repeat(CONTROL_PLANE_SETUP_OUTPUT_MAX_LENGTH + 1))
      )
    ).toThrow();
  });

  it('truncates wrapper output within the shared protocol bound with notice and newline', async () => {
    const events: ControlPlaneSetupEvent[] = [];
    const repository = createRepositoryPreparation({
      runGit: async () => result(0),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: () => undefined,
    });

    await repository.runSetupCommands(
      {
        commands: ['noisy'],
        kind: 'build',
        directory: '/workspace/repo',
        env: {},
        redact: text => text,
        signal: new AbortController().signal,
        onEvent: event => events.push(event),
        logContext: 'buildId=build',
      },
      async (_command, _directory, _env, onOutput) => {
        onOutput?.('stdout', `${'b'.repeat(CONTROL_PLANE_SETUP_OUTPUT_MAX_LENGTH + 100)}\n`);
        return result(0);
      }
    );

    const output = events.find(isSetupOutputEvent)?.properties.output ?? '';
    expect(output.length).toBeLessThanOrEqual(SETUP_OUTPUT_EVENT_LIMIT);
    expect(output.startsWith('[setup output truncated]\n')).toBe(true);
    expect(output.endsWith('\n')).toBe(true);
    expect(() => controlPlaneSetupEventSchema.parse(events.find(isSetupOutputEvent))).not.toThrow();
  });

  it('logs output once per command and coalesces burst output into one event per command', async () => {
    const logs: string[] = [];
    const events: ControlPlaneSetupEvent[] = [];
    const repository = createRepositoryPreparation({
      runGit: async () => result(0),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: message => logs.push(message),
    });

    await repository.runSetupCommands(
      {
        commands: ['first', 'second'],
        kind: 'build',
        directory: '/workspace/repo',
        env: {},
        redact: text => text,
        signal: new AbortController().signal,
        onEvent: event => events.push(event),
        logContext: 'environmentId=env buildId=build',
      },
      async (_command, _directory, _env, onOutput) => {
        onOutput?.('stdout', 'one\ntwo\n');
        onOutput?.('stderr', 'three\n');
        onOutput?.('stdout', `${'x'.repeat(5000)}\n`);
        return result(0);
      }
    );

    expect(logs.filter(line => line.includes('produced output'))).toEqual([
      'control-plane build command 1 produced output',
      'control-plane build command 2 produced output',
    ]);
    const outputEvents = events.filter(isSetupOutputEvent);
    expect(outputEvents.map(event => event.properties.command)).toEqual([1, 2]);
    for (const event of outputEvents) {
      expect(event.properties.output.startsWith('one\ntwo\nthree\n')).toBe(true);
      expect(event.properties.output).toContain('x'.repeat(2048));
      expect(() => controlPlaneSetupEventSchema.parse(event)).not.toThrow();
    }
  });

  it('labels a failed build command with the canonical build label', async () => {
    const events: ControlPlaneSetupEvent[] = [];
    const repository = createRepositoryPreparation({
      runGit: async () => result(0),
      runSetup: async () => result(1),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: () => undefined,
    });

    await repository.runSetupCommands({
      commands: ['exit 1'],
      kind: 'build',
      directory: '/workspace/repo',
      env: {},
      redact: text => text,
      signal: new AbortController().signal,
      continueOnFailure: true,
      onEvent: event => events.push(event),
      logContext: 'buildId=build',
    });

    expect(events.at(-1)).toMatchObject({
      type: CONTROL_PLANE_SETUP_EVENTS.finished,
      properties: { command: 1, kind: 'build', safeError: 'Build command 1 failed' },
    });
  });

  it('waits for the flush interval before emitting pending output', async () => {
    const events: ControlPlaneSetupEvent[] = [];
    let eventsRightAfterOutput = -1;
    let eventsAfterInterval = -1;
    const repository = createRepositoryPreparation({
      runGit: async () => result(0),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: () => undefined,
      setupOutputFlushIntervalMs: 5,
    });

    await repository.runSetupCommands(
      {
        commands: ['echo'],
        kind: 'session_setup',
        directory: '/workspace/repo',
        env: {},
        redact: text => text,
        signal: new AbortController().signal,
        onEvent: event => events.push(event),
        logContext: 'sessionId=ses_1',
      },
      async (_command, _directory, _env, onOutput) => {
        onOutput?.('stdout', 'first\n');
        eventsRightAfterOutput = events.filter(isSetupOutputEvent).length;
        await new Promise(resolve => setTimeout(resolve, 20));
        eventsAfterInterval = events.filter(isSetupOutputEvent).length;
        onOutput?.('stdout', 'second\n');
        return result(0);
      }
    );

    expect(SETUP_OUTPUT_FLUSH_INTERVAL_MS).toBeGreaterThan(0);
    expect(eventsRightAfterOutput).toBe(0);
    expect(eventsAfterInterval).toBe(1);
    expect(events.filter(isSetupOutputEvent).map(event => event.properties.output)).toEqual([
      'first\n',
      'second\n',
    ]);
    expect(events.at(-1)?.type).toBe('session.setup.finished');
  });

  it('bounds a burst within one flush window and keeps the latest tail', async () => {
    const events: ControlPlaneSetupEvent[] = [];
    let eventsDuringBurst = -1;
    const repository = createRepositoryPreparation({
      runGit: async () => result(0),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: () => undefined,
    });

    await repository.runSetupCommands(
      {
        commands: ['noisy'],
        kind: 'build',
        directory: '/workspace/repo',
        env: {},
        redact: text => text,
        signal: new AbortController().signal,
        onEvent: event => events.push(event),
        logContext: 'buildId=build',
      },
      async (_command, _directory, _env, onOutput) => {
        onOutput?.('stdout', `${'a'.repeat(20_000)}\n`);
        onOutput?.('stderr', 'ending error\n');
        eventsDuringBurst = events.filter(isSetupOutputEvent).length;
        return result(0);
      }
    );

    expect(eventsDuringBurst).toBe(0);
    const outputEvents = events.filter(isSetupOutputEvent);
    expect(outputEvents).toHaveLength(1);
    const output = outputEvents[0]!.properties.output;
    expect(output.length).toBeLessThanOrEqual(SETUP_OUTPUT_EVENT_LIMIT);
    expect(output.startsWith('[setup output truncated]\n')).toBe(true);
    expect(output.endsWith('ending error\n')).toBe(true);
    expect(() => controlPlaneSetupEventSchema.parse(outputEvents[0])).not.toThrow();
  });

  it('caps streamed output per command, streams one bounded final tail, and keeps outputTail', async () => {
    const events: ControlPlaneSetupEvent[] = [];
    const repository = createRepositoryPreparation({
      runGit: async () => result(0),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: () => undefined,
      setupOutputFlushIntervalMs: 0,
    });

    const failures = await repository.runSetupCommands(
      {
        commands: ['noisy'],
        kind: 'session_setup',
        directory: '/workspace/repo',
        env: {},
        redact: text => text,
        signal: new AbortController().signal,
        continueOnFailure: true,
        onEvent: event => events.push(event),
        logContext: 'sessionId=ses_1',
      },
      async (_command, _directory, _env, onOutput) => {
        for (let index = 0; index < 12; index += 1) {
          onOutput?.('stdout', `${String(index).padStart(2, '0')}-${'z'.repeat(7_900)}\n`);
          await new Promise(resolve => setTimeout(resolve, 2));
        }
        onOutput?.('stderr', 'fatal: final error\n');
        return result(2);
      }
    );

    const outputEvents = events.filter(isSetupOutputEvent);
    const outputs = outputEvents.map(event => event.properties.output);
    expect(outputs.length).toBeGreaterThan(1);
    expect(outputs.length).toBeLessThanOrEqual(SETUP_OUTPUT_COMMAND_MAX_EVENTS);
    expect(outputs.reduce((total, output) => total + output.length, 0)).toBeLessThanOrEqual(
      SETUP_OUTPUT_COMMAND_MAX_CHARS
    );
    for (const event of outputEvents) {
      expect(event.properties.output.length).toBeLessThanOrEqual(SETUP_OUTPUT_EVENT_LIMIT);
      expect(event.properties.output.endsWith('\n')).toBe(true);
      expect(() => controlPlaneSetupEventSchema.parse(event)).not.toThrow();
    }
    expect(outputs.at(-1)).toContain('fatal: final error\n');
    expect(outputs.at(-1)).toContain('[setup output truncated]\n');
    expect(failures).toHaveLength(1);
    expect(failures[0]?.outputTail).toContain('fatal: final error\n');
    expect(failures[0]!.outputTail!.length).toBeLessThanOrEqual(
      CONTROL_PLANE_COMMAND_FAILURE_OUTPUT_MAX_LENGTH
    );
    expect(events.at(-1)?.type).toBe('session.setup.finished');
  });

  it('caps the number of streamed output events per command', async () => {
    const events: ControlPlaneSetupEvent[] = [];
    const repository = createRepositoryPreparation({
      runGit: async () => result(0),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: () => undefined,
      setupOutputFlushIntervalMs: 0,
    });

    await repository.runSetupCommands(
      {
        commands: ['chatty'],
        kind: 'build',
        directory: '/workspace/repo',
        env: {},
        redact: text => text,
        signal: new AbortController().signal,
        onEvent: event => events.push(event),
        logContext: 'buildId=build',
      },
      async (_command, _directory, _env, onOutput) => {
        for (let index = 0; index < SETUP_OUTPUT_COMMAND_MAX_EVENTS + 5; index += 1) {
          onOutput?.('stdout', `line-${index}\n`);
          await new Promise(resolve => setTimeout(resolve, 2));
        }
        return result(0);
      }
    );

    const outputEvents = events.filter(isSetupOutputEvent);
    expect(outputEvents.length).toBeLessThanOrEqual(SETUP_OUTPUT_COMMAND_MAX_EVENTS);
    expect(outputEvents.at(-1)?.properties.output).toContain('[setup output truncated]\n');
    expect(outputEvents.at(-1)?.properties.output.endsWith('\n')).toBe(true);
  });

  it('clears pending flush timers on error and abort without emitting late output', async () => {
    const errorEvents: ControlPlaneSetupEvent[] = [];
    const errored = createRepositoryPreparation({
      runGit: async () => result(0),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: () => undefined,
      setupOutputFlushIntervalMs: 5,
    });

    const error = await errored
      .runSetupCommands(
        {
          commands: ['fails'],
          kind: 'build',
          directory: '/workspace/repo',
          env: {},
          redact: text => text,
          signal: new AbortController().signal,
          onEvent: event => errorEvents.push(event),
          logContext: 'buildId=build',
        },
        async (_command, _directory, _env, onOutput) => {
          onOutput?.('stdout', 'late\n');
          throw new Error('boom');
        }
      )
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('Expected setup command failure');
    expect(error.message).toBe('boom');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(errorEvents.map(event => event.type)).toEqual(['session.setup.started']);

    const abortEvents: ControlPlaneSetupEvent[] = [];
    const controller = new AbortController();
    const aborted = createRepositoryPreparation({
      runGit: async () => result(0),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: async () => undefined,
      hasGit: async () => true,
      log: () => undefined,
      setupOutputFlushIntervalMs: 5,
    });

    const abortError = await aborted
      .runSetupCommands(
        {
          commands: ['aborts'],
          kind: 'build',
          directory: '/workspace/repo',
          env: {},
          redact: text => text,
          signal: controller.signal,
          onEvent: event => abortEvents.push(event),
          logContext: 'buildId=build',
        },
        async (_command, _directory, _env, onOutput) => {
          onOutput?.('stdout', 'pending\n');
          controller.abort();
          await new Promise(resolve => setTimeout(resolve, 20));
          return result(0);
        }
      )
      .catch((caught: unknown) => caught);
    expect(abortError).toBeInstanceOf(Error);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(abortEvents.map(event => event.type)).toEqual(['session.setup.started']);
  });
});

describe('createRepositoryPreparation real-git single-branch refspec restoration', () => {
  it('skips unrelated branches and tags during clone while restoring full fetch and tag behavior afterwards', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-prep-single-branch-'));
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
      GIT_TERMINAL_PROMPT: '0',
    };
    const run = async (cwd: string, args: string[]) => {
      const res = await git(args, { cwd, env, inheritEnv: false });
      if (res.exitCode !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      }
      return res.stdout.trim();
    };
    try {
      const bare = path.join(tmp, 'remote.git');
      const seed = path.join(tmp, 'seed');
      const target = path.join(tmp, 'target');
      await fs.mkdir(bare, { recursive: true });
      await fs.mkdir(seed, { recursive: true });
      await run(bare, ['init', '--bare', '--initial-branch=main']);
      await run(bare, ['config', 'uploadpack.allowFilter', 'true']);
      await run(seed, ['init', '--initial-branch=main']);
      await fs.writeFile(path.join(seed, 'README.md'), 'main-1\n');
      await run(seed, ['add', '.']);
      await run(seed, ['commit', '-m', 'commit 1']);
      await fs.writeFile(path.join(seed, 'README.md'), 'main-2\n');
      await run(seed, ['add', '.']);
      await run(seed, ['commit', '-m', 'commit 2']);
      await fs.writeFile(path.join(seed, 'README.md'), 'main-3\n');
      await run(seed, ['add', '.']);
      await run(seed, ['commit', '-m', 'commit 3']);
      await run(seed, ['tag', 'v1.0.0']);
      await run(seed, ['remote', 'add', 'origin', pathToFileURL(bare).href]);
      await run(seed, ['push', 'origin', 'main', 'v1.0.0']);
      await run(seed, ['checkout', '-b', 'kwf/unrelated']);
      await fs.writeFile(path.join(seed, 'other.txt'), 'other\n');
      await run(seed, ['add', '.']);
      await run(seed, ['commit', '-m', 'other branch']);
      await run(seed, ['push', 'origin', 'kwf/unrelated']);

      const repository = createRepositoryPreparation({
        runGit: (args, options) => git(args, options),
        runSetup: async () => result(0),
        sleep: async () => undefined,
        mkdir: async dir => {
          await fs.mkdir(dir, { recursive: true });
        },
        hasGit: async dir => {
          try {
            await fs.stat(path.join(dir, '.git'));
            return true;
          } catch {
            return false;
          }
        },
        log: () => undefined,
        allowFileProtocolForTest: true,
      });

      const cloned = await repository.cloneRepository({
        git: { url: pathToFileURL(bare).href, platform: 'github' },
        sessionId: 'ses_real_git_test',
        createdOnPlatform: 'webhook',
        branch: 'session/resumed',
        branchMode: 'working',
        directory: target,
        cloneCwd: tmp,
        env,
        redact: text => text,
        signal: new AbortController().signal,
        onProgress: () => undefined,
      });

      expect(cloned.singleBranch).toBe(true);
      // Two-step bitmap clone + bounded blobless deepen fetches recent commits with promisor set.
      expect(await run(target, ['rev-parse', '--is-shallow-repository'])).toBe('false');
      expect(await run(target, ['rev-list', '--count', 'HEAD'])).toBe('3');
      expect(await run(target, ['config', '--get', 'remote.origin.promisor'])).toBe('true');
      // Unrelated branch and tag were NOT downloaded during clone or single-branch deepen.
      expect(
        (
          await git(['show-ref', '--verify', '--quiet', 'refs/remotes/origin/kwf/unrelated'], {
            cwd: target,
            env,
            inheritEnv: false,
          })
        ).exitCode
      ).toBe(1);
      expect(await run(target, ['tag'])).toBe('');

      // Restored refspec & tagOpt allow subsequent fetches to populate tracking refs and tags.
      expect(await run(target, ['config', '--get', 'remote.origin.fetch'])).toBe(
        '+refs/heads/*:refs/remotes/origin/*'
      );
      await run(target, ['fetch', '--no-tags', 'origin', 'kwf/unrelated']);
      expect(
        (
          await git(['show-ref', '--verify', '--quiet', 'refs/remotes/origin/kwf/unrelated'], {
            cwd: target,
            env,
            inheritEnv: false,
          })
        ).exitCode
      ).toBe(0);
      await run(target, ['fetch', 'origin', '--tags']);
      expect(await run(target, ['tag'])).toBe('v1.0.0');
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('withGitLfsDisabledEnv', () => {
  it('disables system/global git config and LFS filters while preserving existing slots', () => {
    const input = {
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '/opt/helper',
      GIT_CONFIG_KEY_1: 'credential.useHttpPath',
      GIT_CONFIG_VALUE_1: 'false',
      PATH: '/bin',
    };
    const output = withGitLfsDisabledEnv(input);

    expect(output).toMatchObject({
      PATH: '/bin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_LFS_SKIP_SMUDGE: '1',
      GIT_CONFIG_COUNT: '6',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '/opt/helper',
      GIT_CONFIG_KEY_1: 'credential.useHttpPath',
      GIT_CONFIG_VALUE_1: 'false',
      GIT_CONFIG_KEY_2: 'filter.lfs.smudge',
      GIT_CONFIG_VALUE_2: '',
      GIT_CONFIG_KEY_3: 'filter.lfs.clean',
      GIT_CONFIG_VALUE_3: '',
      GIT_CONFIG_KEY_4: 'filter.lfs.process',
      GIT_CONFIG_VALUE_4: '',
      GIT_CONFIG_KEY_5: 'filter.lfs.required',
      GIT_CONFIG_VALUE_5: 'false',
    });
    expect(input).toEqual({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '/opt/helper',
      GIT_CONFIG_KEY_1: 'credential.useHttpPath',
      GIT_CONFIG_VALUE_1: 'false',
      PATH: '/bin',
    });
    expect(withGitLfsDisabledEnv(output)).toEqual(output);
  });

  it('appends after personal signing slots without overwriting them', () => {
    const output = withGitLfsDisabledEnv({
      GIT_CONFIG_COUNT: '6',
      GIT_CONFIG_KEY_5: 'gpg.ssh.program',
      GIT_CONFIG_VALUE_5: '/opt/signing-helper',
    });
    expect(output).toMatchObject({
      GIT_CONFIG_COUNT: '10',
      GIT_CONFIG_KEY_5: 'gpg.ssh.program',
      GIT_CONFIG_VALUE_5: '/opt/signing-helper',
      GIT_CONFIG_KEY_6: 'filter.lfs.smudge',
      GIT_CONFIG_VALUE_6: '',
      GIT_CONFIG_KEY_9: 'filter.lfs.required',
      GIT_CONFIG_VALUE_9: 'false',
    });
  });

  it('reuses inactive tail slots instead of leaving gaps or resurrecting them', () => {
    const output = withGitLfsDisabledEnv({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '/opt/helper',
      GIT_CONFIG_KEY_2: 'gpg.ssh.program',
      GIT_CONFIG_VALUE_2: '/opt/signing-helper',
      GIT_CONFIG_KEY_3: 'filter.lfs.smudge',
      GIT_CONFIG_VALUE_3: '/opt/stale-lfs',
    });
    expect(output).toMatchObject({
      GIT_CONFIG_COUNT: '5',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '/opt/helper',
      GIT_CONFIG_KEY_1: 'filter.lfs.smudge',
      GIT_CONFIG_VALUE_1: '',
      GIT_CONFIG_KEY_2: 'filter.lfs.clean',
      GIT_CONFIG_VALUE_2: '',
      GIT_CONFIG_KEY_3: 'filter.lfs.process',
      GIT_CONFIG_VALUE_3: '',
      GIT_CONFIG_KEY_4: 'filter.lfs.required',
      GIT_CONFIG_VALUE_4: 'false',
    });
  });
});

describe('createRepositoryPreparation real-git LFS filter disablement', () => {
  const LFS_POINTER = [
    'version https://git-lfs.github.com/spec/v1',
    'oid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393',
    'size 12345',
    '',
  ].join('\n');

  it('clones an untrusted LFS repository without executing system filters', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-prep-lfs-'));
    const marker = path.join(tmp, 'filter-ran');
    const gitEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    };
    const seed = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();
    const repository = createRepositoryPreparation({
      runGit: (args, options) => git(args, options),
      runSetup: async () => result(0),
      sleep: async () => undefined,
      mkdir: dir => fs.mkdir(dir, { recursive: true }).then(() => undefined),
      hasGit: async () => false,
      log: () => undefined,
      allowFileProtocolForTest: true,
    });
    try {
      const script = path.join(tmp, 'lfs-filter.sh');
      await fs.writeFile(script, `#!/bin/sh\nprintf ran > '${marker}'\nexit 1\n`, { mode: 0o755 });
      const systemConfig = path.join(tmp, 'system.gitconfig');
      await fs.writeFile(
        systemConfig,
        `[filter "lfs"]\n\tsmudge = '${script}'\n\tclean = '${script}'\n\trequired = true\n`
      );
      const origin = path.join(tmp, 'origin.git');
      const author = path.join(tmp, 'author');
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env: gitEnv });
      execFileSync('git', ['clone', '-q', origin, author], { env: gitEnv });
      seed(author, 'checkout', '-q', '-b', 'main');
      await fs.writeFile(path.join(author, '.gitattributes'), '*.bin filter=lfs\n');
      await fs.writeFile(
        path.join(author, '.lfsconfig'),
        '[lfs]\n\turl = https://example.test/lfs-should-not-contact\n'
      );
      await fs.writeFile(path.join(author, 'asset.bin'), LFS_POINTER);
      seed(author, 'add', '.gitattributes', '.lfsconfig', 'asset.bin');
      seed(author, 'commit', '-q', '-m', 'add lfs pointer');
      seed(author, 'push', '-q', 'origin', 'main');

      const directory = path.join(tmp, 'clone');
      await repository.cloneRepository({
        git: { url: pathToFileURL(origin).href, platform: 'github' },
        sessionId: 'ses_lfs_regression',
        createdOnPlatform: 'webhook',
        directory,
        cloneCwd: tmp,
        env: {
          PATH: gitEnv.PATH,
          GIT_CONFIG_SYSTEM: systemConfig,
          GIT_CONFIG_GLOBAL: path.join(tmp, 'missing-global.gitconfig'),
        },
        redact: text => text,
        signal: new AbortController().signal,
        onProgress: () => undefined,
      });

      expect(await fs.readFile(path.join(directory, 'asset.bin'), 'utf8')).toBe(LFS_POINTER);
      expect(await fs.stat(marker).catch(() => undefined)).toBeUndefined();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
