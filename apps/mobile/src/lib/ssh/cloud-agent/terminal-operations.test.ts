import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MobileUtsError } from '@/lib/auth/uts-error';

import { terminalOperations } from './terminal-operations';

const mocks = vi.hoisted(() => ({
  cloudAgentEntryTicket: vi.fn(),
  personalCreate: vi.fn(),
  personalClose: vi.fn(),
  personalRefresh: vi.fn(),
  personalResize: vi.fn(),
  organizationCreate: vi.fn(),
  organizationClose: vi.fn(),
  organizationRefresh: vi.fn(),
  organizationResize: vi.fn(),
}));

vi.mock('@/lib/auth/uts-api', () => ({ cloudAgentEntryTicket: mocks.cloudAgentEntryTicket }));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    cloudAgentNext: {
      createTerminal: { mutate: mocks.personalCreate },
      closeTerminal: { mutate: mocks.personalClose },
      refreshTerminalTicket: { mutate: mocks.personalRefresh },
      resizeTerminal: { mutate: mocks.personalResize },
    },
    organizations: {
      cloudAgentNext: {
        createTerminal: { mutate: mocks.organizationCreate },
        closeTerminal: { mutate: mocks.organizationClose },
        refreshTerminalTicket: { mutate: mocks.organizationRefresh },
        resizeTerminal: { mutate: mocks.organizationResize },
      },
    },
  },
}));

const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
const organizationId = '6b1d2c3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
const pty = { id: 'pty_1' };

function socketPath(ptyId: string, ticket: string): string {
  return `/terminal?${new URLSearchParams({ cloudAgentSessionId, ptyId, ticket }).toString()}`;
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) {
    mock.mockReset();
  }
  mocks.personalCreate.mockResolvedValue({ pty, ptyId: pty.id });
  mocks.organizationCreate.mockResolvedValue({ pty, ptyId: pty.id });
  mocks.personalClose.mockResolvedValue({ success: true });
  mocks.organizationClose.mockResolvedValue({ success: true });
  mocks.personalResize.mockResolvedValue({ success: true });
  mocks.organizationResize.mockResolvedValue({ success: true });
  mocks.cloudAgentEntryTicket.mockResolvedValue({ ticket: 'ticket-1', expiresAt: 1 });
});

describe('terminalOperations.create', () => {
  it('creates a personal pty without a Web ticket and opens it with a UTS ticket for exactly it', async () => {
    const result = await terminalOperations({ cloudAgentSessionId }).create({ cols: 80, rows: 24 });

    expect(mocks.personalCreate).toHaveBeenCalledExactlyOnceWith({
      cloudAgentSessionId,
      mintTicket: false,
      cols: 80,
      rows: 24,
    });
    expect(mocks.cloudAgentEntryTicket).toHaveBeenCalledExactlyOnceWith(
      { purpose: 'terminal', cloudAgentSessionId, ptyId: 'pty_1' },
      undefined
    );
    expect(result).toStrictEqual({ ptyId: 'pty_1', wsUrl: socketPath('pty_1', 'ticket-1') });
    expect(mocks.personalClose).not.toHaveBeenCalled();
  });

  it('creates an organization pty and binds its UTS ticket to the organization', async () => {
    const result = await terminalOperations({ cloudAgentSessionId, organizationId }).create({});

    expect(mocks.organizationCreate).toHaveBeenCalledExactlyOnceWith({
      cloudAgentSessionId,
      organizationId,
      mintTicket: false,
    });
    expect(mocks.cloudAgentEntryTicket).toHaveBeenCalledExactlyOnceWith(
      { purpose: 'terminal', cloudAgentSessionId, ptyId: 'pty_1' },
      organizationId
    );
    expect(result.wsUrl).toBe(socketPath('pty_1', 'ticket-1'));
    expect(mocks.personalCreate).not.toHaveBeenCalled();
  });

  it('closes the new personal pty before the ticket refusal reaches the caller', async () => {
    const refusal = new MobileUtsError('access_denied');
    mocks.cloudAgentEntryTicket.mockRejectedValueOnce(refusal);

    await expect(terminalOperations({ cloudAgentSessionId }).create({})).rejects.toBe(refusal);

    expect(mocks.personalClose).toHaveBeenCalledExactlyOnceWith({
      cloudAgentSessionId,
      ptyId: 'pty_1',
    });
  });

  it('closes the new organization pty through its router and keeps the refusal when the close fails too', async () => {
    const refusal = new MobileUtsError('temporarily_unavailable');
    mocks.cloudAgentEntryTicket.mockRejectedValueOnce(refusal);
    mocks.organizationClose.mockRejectedValueOnce(new Error('worker down'));

    await expect(
      terminalOperations({ cloudAgentSessionId, organizationId }).create({})
    ).rejects.toBe(refusal);

    expect(mocks.organizationClose).toHaveBeenCalledExactlyOnceWith({
      cloudAgentSessionId,
      ptyId: 'pty_1',
      organizationId,
    });
    expect(mocks.personalClose).not.toHaveBeenCalled();
  });

  it('mints no ticket and closes nothing when the create itself fails', async () => {
    mocks.personalCreate.mockRejectedValueOnce(new Error('Sandbox is not available'));

    await expect(terminalOperations({ cloudAgentSessionId }).create({})).rejects.toThrow(
      'Sandbox is not available'
    );

    expect(mocks.cloudAgentEntryTicket).not.toHaveBeenCalled();
    expect(mocks.personalClose).not.toHaveBeenCalled();
  });
});

describe('terminalOperations.refreshTicket', () => {
  it('mints a fresh UTS ticket for the same pty without a Web round trip', async () => {
    mocks.cloudAgentEntryTicket.mockResolvedValueOnce({ ticket: 'ticket-2', expiresAt: 2 });

    await expect(
      terminalOperations({ cloudAgentSessionId, organizationId }).refreshTicket({ ptyId: 'pty_1' })
    ).resolves.toStrictEqual({ wsUrl: socketPath('pty_1', 'ticket-2') });

    expect(mocks.cloudAgentEntryTicket).toHaveBeenCalledExactlyOnceWith(
      { purpose: 'terminal', cloudAgentSessionId, ptyId: 'pty_1' },
      organizationId
    );
    expect(mocks.personalRefresh).not.toHaveBeenCalled();
    expect(mocks.organizationRefresh).not.toHaveBeenCalled();
  });
});

describe('terminalOperations.resize', () => {
  it('resolves true when the personal router accepts the geometry', async () => {
    await expect(
      terminalOperations({ cloudAgentSessionId }).resize({ ptyId: 'pty_1', cols: 100, rows: 30 })
    ).resolves.toBe(true);

    expect(mocks.personalResize).toHaveBeenCalledExactlyOnceWith({
      cloudAgentSessionId,
      ptyId: 'pty_1',
      cols: 100,
      rows: 30,
    });
    expect(mocks.organizationResize).not.toHaveBeenCalled();
  });

  it('resolves false when the organization router refuses the geometry', async () => {
    mocks.organizationResize.mockRejectedValueOnce(new Error('pty is gone'));

    await expect(
      terminalOperations({ cloudAgentSessionId, organizationId }).resize({
        ptyId: 'pty_1',
        cols: 100,
        rows: 30,
      })
    ).resolves.toBe(false);

    expect(mocks.organizationResize).toHaveBeenCalledExactlyOnceWith({
      cloudAgentSessionId,
      organizationId,
      ptyId: 'pty_1',
      cols: 100,
      rows: 30,
    });
    expect(mocks.personalResize).not.toHaveBeenCalled();
  });
});
