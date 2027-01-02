import { describe, expect, it } from 'vitest';
import {
  CONTROL_PLANE_MAX_BATCH_EVENTS,
  SANDBOX_FILE_LIST_LIMIT_DEFAULT,
  SANDBOX_FILE_LIST_LIMIT_MAX,
  SANDBOX_FILE_PATH_MAX_DEPTH,
  SANDBOX_FILE_PATH_MAX_LENGTH,
  controlPlaneAnswerReplySchema,
  controlPlaneEventsNotificationSchema,
  controlPlanePromptPayloadSchema,
  controlPlaneWrapperFrameSchema,
  isForbiddenWorkspacePathComponent,
  parseWorkspacePath,
  sandboxFileListSchema,
  sandboxPrepareSpecSchema,
} from './control-plane-protocol.js';

const events = (length: number) =>
  Array.from({ length }, () => ({ type: 'message.part.delta', properties: {} }));

describe('control plane payload bounds', () => {
  it('refuses a session.events frame with more events than one batch holds', () => {
    const frame = (length: number) =>
      controlPlaneWrapperFrameSchema.safeParse({
        type: 'session.events',
        sessionId: 'workspace_1',
        events: events(length),
      }).success;
    expect(frame(CONTROL_PLANE_MAX_BATCH_EVENTS)).toBe(true);
    expect(frame(CONTROL_PLANE_MAX_BATCH_EVENTS + 1)).toBe(false);
  });

  it('refuses an unbounded events notification', () => {
    const notification = (length: number) =>
      controlPlaneEventsNotificationSchema.safeParse({ events: events(length) }).success;
    expect(notification(CONTROL_PLANE_MAX_BATCH_EVENTS)).toBe(true);
    expect(notification(CONTROL_PLANE_MAX_BATCH_EVENTS * 10)).toBe(false);
  });

  it('bounds the prompt agent variant to the shared runtime agent variant length', () => {
    const payload = (variant: string) => ({
      messageId: 'msg_1',
      turn: { type: 'prompt', prompt: '' },
      agent: { mode: 'code', model: 'a/b', variant },
    });
    expect(controlPlanePromptPayloadSchema.safeParse(payload('x'.repeat(50))).success).toBe(true);
    expect(controlPlanePromptPayloadSchema.safeParse(payload('x'.repeat(51))).success).toBe(false);
  });

  it.each([
    ['questions', Array.from({ length: 51 }, () => ['yes'])],
    ['selections', [Array.from({ length: 65 }, () => 'yes')]],
    ['answer text', [['a'.repeat(10_001)]]],
  ])('refuses an answer past its bound on %s', (_bound, answers) => {
    const reply = { action: 'answer', questionId: 'que_1' };
    expect(controlPlaneAnswerReplySchema.safeParse({ ...reply, answers }).success).toBe(false);
    expect(
      controlPlaneAnswerReplySchema.safeParse({
        ...reply,
        answers: [['a'.repeat(10_000)], ['yes', 'no']],
      }).success
    ).toBe(true);
  });
});

describe('sandbox file protocol contracts', () => {
  it('pins the shared listing pagination bounds', () => {
    expect(SANDBOX_FILE_LIST_LIMIT_DEFAULT).toBe(200);
    expect(SANDBOX_FILE_LIST_LIMIT_MAX).toBe(1000);
  });

  it('strictly validates workspace file list results', () => {
    const entry = { name: 'a.txt', path: 'dir/a.txt', type: 'file', size: 3, mtimeMs: 10 };
    expect(sandboxFileListSchema.safeParse({ entries: [entry], nextCursor: null }).success).toBe(
      true
    );
    expect(sandboxFileListSchema.safeParse({ entries: [entry] }).success).toBe(false);
    expect(
      sandboxFileListSchema.safeParse({ entries: [entry], nextCursor: null, extra: true }).success
    ).toBe(false);
    expect(
      sandboxFileListSchema.safeParse({ entries: [{ ...entry, extra: true }], nextCursor: null })
        .success
    ).toBe(false);
    expect(
      sandboxFileListSchema.safeParse({
        entries: [{ ...entry, size: '3' }],
        nextCursor: null,
      }).success
    ).toBe(false);
  });

  it('normalizes workspace paths and rejects forbidden components', () => {
    expect(parseWorkspacePath('/workspace/a/b')).toEqual({
      ok: true,
      value: { segments: ['a', 'b'], relative: 'a/b' },
    });
    expect(parseWorkspacePath('/workspace')).toEqual({
      ok: true,
      value: { segments: [], relative: '' },
    });
    expect(parseWorkspacePath('/etc/passwd')).toEqual({
      ok: false,
      code: 'outside_workspace',
    });
    expect(parseWorkspacePath('a/../b')).toEqual({ ok: false, code: 'outside_workspace' });
    expect(parseWorkspacePath('a\\b')).toEqual({ ok: false, code: 'invalid_path' });
    expect(parseWorkspacePath('a'.repeat(SANDBOX_FILE_PATH_MAX_LENGTH + 1))).toEqual({
      ok: false,
      code: 'invalid_path',
    });
    const deep = Array.from(
      { length: SANDBOX_FILE_PATH_MAX_DEPTH + 1 },
      (_, index) => `d${index}`
    ).join('/');
    expect(parseWorkspacePath(deep)).toEqual({ ok: false, code: 'too_deep' });
    expect(isForbiddenWorkspacePathComponent('.')).toBe(true);
    expect(isForbiddenWorkspacePathComponent('..')).toBe(true);
    expect(isForbiddenWorkspacePathComponent('a')).toBe(false);
  });

  it('accepts absolute workspace roots while rejecting dot segments', () => {
    const spec = (rootDirectory: string) => ({
      workspaceId: 'worktree_00000000-0000-4000-8000-000000000001',
      sessionId: 'workspace_00000000-0000-4000-8000-000000000001',
      directory: '/workspace/repo',
      rootAlias: '/workspace',
      mode: 'repository',
      specRevision: 1,
      attemptId: 'attempt-1',
      roots: [
        {
          directory: rootDirectory,
          repoFullName: 'owner/repo',
          git: { url: 'https://example.com/owner/repo.git', platform: 'github' },
        },
      ],
    });
    expect(sandboxPrepareSpecSchema.safeParse(spec('/workspace/repo')).success).toBe(true);
    expect(sandboxPrepareSpecSchema.safeParse(spec('/workspace/repo/')).success).toBe(true);
    expect(sandboxPrepareSpecSchema.safeParse(spec('/workspace/repo/../other')).success).toBe(
      false
    );
  });
});
