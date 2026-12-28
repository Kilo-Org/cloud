// @vitest-environment jsdom

import { createElement } from 'react';
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { WorkflowRunPrompt } from './workflow-run-prompt';

describe('workflow run prompt', () => {
  it('collects params named like Object.prototype members as ordinary values', () => {
    const onRun = vi.fn<(input: Record<string, string>) => void>();
    const { getByPlaceholderText, getByRole } = render(
      createElement(WorkflowRunPrompt, {
        name: 'Order pizza',
        onCancel: vi.fn<() => void>(),
        onRun,
        params: [
          { description: 'Topping', example: 'ham', name: 'constructor', required: true },
          { description: 'Size', example: 'large', name: 'toString' },
        ],
      })
    );
    const runButton = getByRole('button', { name: 'Run' });

    expect(runButton.hasAttribute('disabled')).toBe(true);

    fireEvent.change(getByPlaceholderText('ham'), { target: { value: ' olives ' } });
    expect(runButton.hasAttribute('disabled')).toBe(false);
    fireEvent.click(runButton);

    expect(onRun).toHaveBeenCalledWith({ constructor: 'olives' });
  });
});
