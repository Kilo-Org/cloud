/* @vitest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SignedOutHeaderActions } from './auth-shell';

describe('signed-out header actions', () => {
  it('opens the local agent settings without a Kilo session', () => {
    render(<SignedOutHeaderActions />);

    fireEvent.click(screen.getByLabelText('Settings'));

    expect(screen.getByRole('dialog', { name: 'Settings panel' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Local agents' })).toBeTruthy();
  });
});
