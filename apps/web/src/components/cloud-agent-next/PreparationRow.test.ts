import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PreparationAttempt } from '@kilocode/cloud-agent-sdk';
import { PreparationRow } from './PreparationRow';

Object.assign(globalThis, { React });

describe('PreparationRow failed command rows', () => {
  it('shows a non-fatal failed start command under the completed summary', () => {
    const attempt: PreparationAttempt = {
      id: 'attempt-1',
      triggerMessageId: 'message-1',
      status: 'completed',
      startedAt: 1000,
      completedAt: 2000,
      revision: 2,
      steps: [
        {
          id: 'start',
          key: 'start_commands',
          kind: 'phase',
          label: 'start commands',
          status: 'completed',
          startedAt: 1000,
          revision: 1,
        },
        {
          id: 'command-1',
          key: 'start_commands',
          kind: 'setup_command',
          label: 'Start command 1',
          command: 'pnpm dev:start',
          commandIndex: 0,
          commandCount: 2,
          parentStepId: 'start',
          status: 'failed',
          exitCode: 1,
          safeError: 'Start command 1 failed',
          startedAt: 1000,
          revision: 1,
        },
      ],
    };
    const markup = renderToStaticMarkup(
      React.createElement(PreparationRow, { attempt, onOpenDetails: jest.fn() })
    );

    expect(markup).toContain('Environment prepared');
    expect(markup).toContain('Start command 1 of 2 (`pnpm dev:start`) exited 1');
    expect(markup).toContain('View output');
  });
});

describe('PreparationRow workspace reset notice', () => {
  it('shows the reset copy on a completed attempt without failing it', () => {
    const text =
      'Your workspace files were reset because the workspace was not used for 14 days. This session started on a fresh VM.';
    const attempt: PreparationAttempt = {
      id: 'attempt-1',
      triggerMessageId: 'message-1',
      status: 'completed',
      startedAt: 1000,
      completedAt: 2000,
      revision: 2,
      steps: [
        {
          id: 'phase:workspace_reset',
          key: 'workspace_reset',
          kind: 'phase',
          label: 'workspace reset',
          status: 'completed',
          latestDetail: text,
          startedAt: 1000,
          revision: 1,
        },
      ],
    };
    const markup = renderToStaticMarkup(
      React.createElement(PreparationRow, { attempt, onOpenDetails: jest.fn() })
    );

    expect(markup).toContain('workspace files were reset');
    expect(markup).not.toContain('Environment prepared');
    // Informational, not the destructive restore-incomplete row.
    expect(markup).not.toContain('text-status-destructive');
  });
});

describe('PreparationRow output ticker', () => {
  it('fits the indented output preview within the row instead of adding margin to full width', () => {
    const attempt: PreparationAttempt = {
      id: 'attempt-1',
      triggerMessageId: 'message-1',
      status: 'running',
      startedAt: 1000,
      revision: 1,
      steps: [
        {
          id: 'command-1',
          key: 'setup_command:0',
          kind: 'setup_command',
          label: 'Setup command 1',
          command: 'pnpm install',
          status: 'running',
          startedAt: 1000,
          revision: 1,
          outputTail: `Progress: ${'downloaded-package-'.repeat(100)}`,
        },
      ],
    };
    const markup = renderToStaticMarkup(
      React.createElement(PreparationRow, { attempt, onOpenDetails: jest.fn() })
    );
    const tickerClasses = markup.match(/<span aria-hidden="true" class="([^"]+)"/u)?.[1];

    expect(tickerClasses).toBeDefined();
    expect(tickerClasses?.split(' ')).toEqual(
      expect.arrayContaining(['ml-5', 'min-w-0', 'self-stretch', 'overflow-hidden'])
    );
    expect(tickerClasses?.split(' ')).not.toContain('w-full');
    expect(markup).toContain('Progress:');
    expect(markup).toContain('class="w-full truncate"');
  });
});

describe('PreparationRow stopped state', () => {
  it('shows a neutral stop instead of the raw cancellation reason', () => {
    const attempt: PreparationAttempt = {
      id: 'attempt-1',
      triggerMessageId: 'message-1',
      status: 'failed',
      startedAt: 1000,
      completedAt: 13_400,
      revision: 2,
      safeError: 'preparation_cancelled',
      steps: [],
    };
    const markup = renderToStaticMarkup(
      React.createElement(PreparationRow, { attempt, onOpenDetails: jest.fn() })
    );

    expect(markup).toContain('Preparation stopped');
    expect(markup).not.toContain('preparation_cancelled');
    expect(markup).not.toContain('Preparation failed');
  });
});
