import type * as UtsContracts from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';

describe('TICKET_REDEEMERS cloud-agent-next audiences', () => {
  it('derives the Cloud Agent audiences from the exported ticket audience constants', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => {
      const original = await importOriginal<typeof UtsContracts>();
      return {
        ...original,
        CLOUD_AGENT_STREAM_TICKET_AUDIENCE: 'sentinel-stream-audience',
        CLOUD_AGENT_TERMINAL_TICKET_AUDIENCE: 'sentinel-terminal-audience',
        UTS_PREVIEW_TICKET_AUDIENCE: 'sentinel-preview-audience',
      };
    });

    const { TICKET_REDEEMERS } = await import('../../src/tickets/routes');

    for (const environment of ['production', 'development'] as const) {
      expect(TICKET_REDEEMERS[environment]['cloud-agent-next']).toEqual([
        'sentinel-stream-audience',
        'sentinel-terminal-audience',
        'sentinel-preview-audience',
      ]);
    }
  });
});
