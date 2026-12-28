/* @vitest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ShellHeader, SignedOutHeaderActions } from './auth-shell';

const expectGhostIconControl = (label: string): HTMLElement => {
  const button = screen.getByLabelText(label);
  const classes = button.className.split(/\s+/u);

  expect(classes).toStrictEqual(
    expect.arrayContaining([
      'size-11',
      'bg-transparent',
      'hover:bg-surface-hover',
      'focus-visible:ring-2',
      'focus-visible:ring-brand-primary-ring',
      'motion-reduce:transition-none',
    ])
  );
  expect(classes).not.toContain('border');
  expect(classes).not.toContain('bg-surface-overlay');

  return button;
};

describe('signed-out header actions', () => {
  it('opens the local agent settings without a Kilo session', () => {
    render(<SignedOutHeaderActions />);

    fireEvent.click(screen.getByLabelText('Settings'));

    expect(screen.getByRole('dialog', { name: 'Settings panel' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Local agents' })).toBeTruthy();
  });

  it('styles the settings trigger and dialog close button as 44px ghost controls', () => {
    render(<SignedOutHeaderActions />);

    const trigger = expectGhostIconControl('Settings');
    fireEvent.click(trigger);

    const closeButton = expectGhostIconControl('Close settings');
    fireEvent.click(closeButton);

    expect(screen.queryByRole('dialog', { name: 'Settings panel' })).toBeNull();
  });

  it('renders a 56px shell header with a visible Kilo brand lockup', () => {
    const { container } = render(
      <ShellHeader>
        <button type="button">Sign in</button>
      </ShellHeader>
    );

    const header = container.firstElementChild;
    expect(header?.tagName).toBe('HEADER');
    expect(header?.className.split(/\s+/u)).toStrictEqual(
      expect.arrayContaining(['h-14', 'border-b'])
    );
    expect(screen.getByText('Kilo').className).not.toContain('sr-only');
    expect(container.querySelector('svg')).toBeTruthy();
  });
});
