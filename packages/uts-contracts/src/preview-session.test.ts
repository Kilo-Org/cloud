import { describe, expect, it } from 'vitest';
import {
  PreviewSessionInspectSchema,
  PreviewSessionIssueSchema,
  PreviewTargetIdSchema,
  PreviewTicketSchema,
  PreviewTicketTargetSchema,
  PreviewWorkspaceTargetIdSchema,
  PreviewWorktreeTargetIdSchema,
  parsePreviewTargetId,
} from './preview-session';

const WORKSPACE_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const WORKTREE_ID = 'worktree_22222222-2222-4222-8222-222222222222';
const UPPERCASE_WORKSPACE_ID = 'workspace_AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
const UPPERCASE_WORKTREE_ID = 'worktree_BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB';
const TICKET = 'a'.repeat(43);

describe('preview target ids', () => {
  it('accepts canonical lowercase workspace and worktree ids', () => {
    expect(PreviewTargetIdSchema.safeParse(WORKSPACE_ID).success).toBe(true);
    expect(PreviewTargetIdSchema.safeParse(WORKTREE_ID).success).toBe(true);
    expect(PreviewWorkspaceTargetIdSchema.safeParse(WORKSPACE_ID).success).toBe(true);
    expect(PreviewWorkspaceTargetIdSchema.safeParse(WORKTREE_ID).success).toBe(false);
    expect(PreviewWorktreeTargetIdSchema.safeParse(WORKTREE_ID).success).toBe(true);
    expect(PreviewWorktreeTargetIdSchema.safeParse(WORKSPACE_ID).success).toBe(false);
  });

  it('rejects uppercase and non-preview target ids consistently', () => {
    const ids = [
      UPPERCASE_WORKSPACE_ID,
      UPPERCASE_WORKTREE_ID,
      'agent_11111111-1111-4111-8111-111111111111',
    ];
    for (const id of ids) {
      expect(PreviewTargetIdSchema.safeParse(id).success).toBe(false);
      expect(previewSafeTarget(id)).toBe(false);
    }
  });

  it('parses a canonical id into its kind and bare uuid', () => {
    expect(parsePreviewTargetId(WORKSPACE_ID)).toEqual({
      kind: 'workspace',
      uuid: '11111111-1111-4111-8111-111111111111',
    });
    expect(parsePreviewTargetId(WORKTREE_ID)).toEqual({
      kind: 'worktree',
      uuid: '22222222-2222-4222-8222-222222222222',
    });
    expect(parsePreviewTargetId(UPPERCASE_WORKSPACE_ID)).toBeNull();
    expect(parsePreviewTargetId('workspace_not-a-uuid')).toBeNull();
  });

  it('rejects an uppercase target id in the ticket target schema', () => {
    expect(
      PreviewTicketTargetSchema.safeParse({ targetId: WORKSPACE_ID, port: 5173 }).success
    ).toBe(true);
    expect(
      PreviewTicketTargetSchema.safeParse({ targetId: UPPERCASE_WORKSPACE_ID, port: 5173 }).success
    ).toBe(false);
  });
});

function previewSafeTarget(id: string): boolean {
  return PreviewTicketTargetSchema.safeParse({ targetId: id, port: 5173 }).success;
}

describe('preview ticket schema', () => {
  it('accepts exactly 43 base64url characters and rejects other lengths or characters', () => {
    expect(PreviewTicketSchema.safeParse(TICKET).success).toBe(true);
    expect(PreviewTicketSchema.safeParse('a'.repeat(42)).success).toBe(false);
    expect(PreviewTicketSchema.safeParse('a'.repeat(44)).success).toBe(false);
    expect(PreviewTicketSchema.safeParse(`${'a'.repeat(42)}+`).success).toBe(false);
  });

  it('is the ticket contract used by the inspect and issue schemas', () => {
    const binding = {
      targetId: WORKSPACE_ID,
      port: 5173,
      host: 'preview.example.com',
      provider: 'cloudflare-containers',
      logicalSandboxId: 'sandbox',
      allocationRef: 'allocation',
    };
    expect(
      PreviewSessionInspectSchema.safeParse({
        ticket: TICKET,
        target: { targetId: WORKSPACE_ID, port: 5173 },
      }).success
    ).toBe(true);
    expect(
      PreviewSessionInspectSchema.safeParse({
        ticket: 'short',
        target: { targetId: WORKSPACE_ID, port: 5173 },
      }).success
    ).toBe(false);
    expect(PreviewSessionIssueSchema.safeParse({ ticket: TICKET, binding }).success).toBe(true);
    expect(PreviewSessionIssueSchema.safeParse({ ticket: `${TICKET}a`, binding }).success).toBe(
      false
    );
  });
});
