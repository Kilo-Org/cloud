import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSessionTitle } from './generate-session-title.js';
import type { Env } from '../types.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({
  logger: { withFields: () => ({ warn, withFields: () => ({ warn }) }) },
}));

const metadata = {
  identity: { sessionId: 'workspace_12345678-1234-1234-1234-123456789abc', userId: 'oauth/user' },
  auth: { kiloSessionId: 'ses_12345678901234567890123456' },
};
const turn = { type: 'prompt', prompt: 'Fix the login form validation' } as const;

const lifecycle = vi.hoisted(() => ({ lookup: vi.fn(), update: vi.fn() }));
vi.mock('../session-sync-hosted-lifecycle.js', () => ({
  lookupHostedSession: (_env: unknown, _ctx: unknown, params: unknown) => lifecycle.lookup(params),
  updateHostedSessionMetadata: (_env: unknown, _ctx: unknown, params: unknown) =>
    lifecycle.update(params),
}));

function setup() {
  const run = vi.fn().mockResolvedValue({ response: 'Fix login form validation' });
  lifecycle.update.mockResolvedValue(true);
  lifecycle.lookup.mockResolvedValue({
    ok: true,
    summary: { sessionID: metadata.auth.kiloSessionId, title: null },
  });
  const env = { AI: { run }, SESSION_SYNC: {}, STS: {} } as unknown as Pick<
    Env,
    'AI' | 'SESSION_SYNC' | 'STS'
  >;
  return { env, run, persist: lifecycle.update, eligible: lifecycle.lookup };
}

function attemptEvent(attempt: number, durationMs: number, outcome: string) {
  return JSON.stringify({
    event: 'session_title_inference_attempt',
    model: '@cf/zai-org/glm-4.7-flash',
    attempt,
    durationMs,
    outcome,
  });
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('generateSessionTitle', () => {
  it('checks workspace eligibility before sending the first message to the model', async () => {
    const { env, run, persist, eligible } = setup();
    eligible.mockResolvedValue({
      ok: true,
      summary: { sessionID: metadata.auth.kiloSessionId, title: 'Existing title' },
    });
    await generateSessionTitle(env, metadata, turn);
    expect(eligible).toHaveBeenCalledExactlyOnceWith({
      userId: metadata.identity.userId,
      sessionId: metadata.auth.kiloSessionId,
    });
    expect(run).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(console.info).not.toHaveBeenCalled();
  });

  it('skips inference when workspace eligibility cannot be checked', async () => {
    const { env, run, persist, eligible } = setup();
    eligible.mockRejectedValue(new Error('unavailable'));
    await expect(generateSessionTitle(env, metadata, turn)).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Session title eligibility check failed');
  });

  it('bounds a stalled workspace eligibility check without starting inference', async () => {
    vi.useFakeTimers();
    const { env, run, persist, eligible } = setup();
    eligible.mockReturnValue(new Promise(() => {}));
    const task = generateSessionTitle(env, metadata, turn);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(task).resolves.toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('uses a small model and persists a normalized title for the owning session', async () => {
    vi.useFakeTimers();
    const { env, run, persist } = setup();
    run.mockImplementation(
      () =>
        new Promise(resolve =>
          setTimeout(resolve, 40, { response: ' "Fix login\n form validation" ' })
        )
    );

    const task = generateSessionTitle(env, metadata, turn);
    await vi.advanceTimersByTimeAsync(40);
    await task;

    expect(run).toHaveBeenCalledExactlyOnceWith(
      '@cf/zai-org/glm-4.7-flash',
      {
        messages: [
          expect.objectContaining({ role: 'system' }),
          { role: 'user', content: turn.prompt },
        ],
        max_tokens: 64,
        temperature: 0,
        chat_template_kwargs: { enable_thinking: false },
      },
      { signal: expect.any(AbortSignal), tags: ['cloud-agent-session-title'] }
    );
    expect(persist).toHaveBeenCalledExactlyOnceWith({
      userId: metadata.identity.userId,
      kiloSessionId: metadata.auth.kiloSessionId,
      cloudAgentSessionId: metadata.identity.sessionId,
      organizationId: null,
      generatedTitle: 'Fix login form validation',
      timeoutMs: 5000,
    });
    expect(console.info).toHaveBeenCalledExactlyOnceWith(attemptEvent(1, 40, 'success'));
  });

  it('reads a title from an OpenAI-style response', async () => {
    const { env, run, persist } = setup();
    run.mockResolvedValue({ choices: [{ message: { content: 'Fix login form validation' } }] });

    await generateSessionTitle(env, metadata, turn);

    expect(persist).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ generatedTitle: 'Fix login form validation' })
    );
  });

  it('removes a label prefix and surrounding quotes', async () => {
    const { env, run, persist } = setup();
    run.mockResolvedValue({ response: '"Coding Workspace Title: Hello World Coding Environment"' });

    await generateSessionTitle(env, metadata, turn);

    expect(persist).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ generatedTitle: 'Hello World Coding Environment' })
    );
  });

  it('truncates an over-long title instead of rejecting it', async () => {
    const { env, run, persist } = setup();
    run.mockResolvedValue({ response: 'x'.repeat(300) });

    await generateSessionTitle(env, metadata, turn);

    expect(persist).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ generatedTitle: 'x'.repeat(200) })
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('truncates without splitting an astral character', async () => {
    const { env, run, persist } = setup();
    run.mockResolvedValue({ response: `${'x'.repeat(199)}😀${'y'.repeat(10)}` });

    await generateSessionTitle(env, metadata, turn);

    const title = persist.mock.calls[0]?.[0].generatedTitle;
    expect(title).toBe('x'.repeat(199));
    expect(title).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('removes a trailing period', async () => {
    const { env, run, persist } = setup();
    run.mockResolvedValue({ response: 'Fix login form validation.' });

    await generateSessionTitle(env, metadata, turn);

    expect(persist).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ generatedTitle: 'Fix login form validation' })
    );
  });

  it('bounds the first message sent to the title model', async () => {
    const { env, run } = setup();
    await generateSessionTitle(env, metadata, { type: 'prompt', prompt: 'x'.repeat(20_000) });
    expect(run.mock.calls[0]?.[1].messages[1].content).toHaveLength(4096);
  });

  it('summarizes slash commands without sending attachment URLs', async () => {
    const { env, run } = setup();
    await generateSessionTitle(env, metadata, {
      type: 'command',
      command: 'review',
      arguments: 'the login changes',
    });
    expect(run.mock.calls[0]?.[1].messages[1].content).toBe('/review the login changes');
  });

  it('uses text parts when the prompt is empty, ignoring files', async () => {
    const { env, run } = setup();
    await generateSessionTitle(env, metadata, {
      type: 'prompt',
      prompt: '',
      parts: [
        { type: 'text', text: 'Fix login' },
        { type: 'file', mime: 'image/png', url: 'https://private.test/signed' },
      ],
    });
    expect(run.mock.calls[0]?.[1].messages[1].content).toBe('Fix login');
  });

  it('skips inference without a binding, session ID, or message text', async () => {
    const { env, run, persist } = setup();
    await generateSessionTitle({ ...env, AI: undefined }, metadata, turn);
    await generateSessionTitle(env, { ...metadata, auth: {} }, turn);
    await generateSessionTitle(env, metadata, { type: 'prompt', prompt: '  ' });
    expect(run).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it('records a provider rejection and retries once', async () => {
    vi.useFakeTimers();
    const { env, run, persist } = setup();
    run.mockImplementationOnce(
      () =>
        new Promise((_, reject) =>
          setTimeout(reject, 25, new Error('Session title inference timed out'))
        )
    );
    const task = generateSessionTitle(env, metadata, turn);
    await vi.advanceTimersByTimeAsync(25);
    await task;
    expect(run).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledTimes(2);
    expect(console.info).toHaveBeenNthCalledWith(1, attemptEvent(1, 25, 'provider_error'));
    expect(console.info).toHaveBeenNthCalledWith(2, attemptEvent(2, 0, 'success'));
  });

  it.each([
    null,
    {},
    { response: '' },
    { response: '""' },
    { response: 'Coding Workspace Title:' },
    { choices: [] },
    { choices: [{ message: { content: '' } }] },
  ])('does not persist invalid output %j', async output => {
    vi.useFakeTimers();
    const { env, run, persist } = setup();
    run.mockResolvedValue(output);
    await expect(generateSessionTitle(env, metadata, turn)).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect(persist).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Session title model returned an invalid title');
    expect(console.info).toHaveBeenCalledExactlyOnceWith(attemptEvent(1, 0, 'invalid_output'));
  });

  it('bounds stalled inference and ignores a late response', async () => {
    vi.useFakeTimers();
    const { env, run, persist } = setup();
    let complete: (output: { response: string }) => void = () => {};
    run.mockReturnValue(
      new Promise(resolve => {
        complete = resolve;
      })
    );
    const task = generateSessionTitle(env, metadata, turn);
    await vi.advanceTimersByTimeAsync(5999);
    expect(run).toHaveBeenCalledTimes(1);
    expect(console.info).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    expect(console.info).toHaveBeenCalledExactlyOnceWith(attemptEvent(1, 6000, 'timeout'));
    await vi.advanceTimersByTimeAsync(6000);
    await expect(task).resolves.toBeUndefined();
    complete({ response: 'Late title' });
    await Promise.resolve();
    expect(persist).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledTimes(2);
    for (const call of run.mock.calls) {
      expect(call[2].signal.aborted).toBe(true);
      expect(call[2].tags).toEqual(['cloud-agent-session-title']);
    }
    expect(console.info).toHaveBeenCalledTimes(2);
    expect(console.info).toHaveBeenNthCalledWith(2, attemptEvent(2, 6000, 'timeout'));
  });

  it('does not propagate persistence failures or regenerate a refused title', async () => {
    const { env, run, persist } = setup();
    persist.mockRejectedValueOnce(new Error('unavailable'));
    await expect(generateSessionTitle(env, metadata, turn)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('Session Sync title persistence failed');
    expect(run).toHaveBeenCalledTimes(1);

    persist.mockResolvedValue({ applied: false });
    await generateSessionTitle(env, metadata, turn);
    expect(run).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenCalledTimes(2);
  });
});
