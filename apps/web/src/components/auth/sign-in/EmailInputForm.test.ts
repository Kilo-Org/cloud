import { afterEach, describe, expect, it } from '@jest/globals';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EmailInputForm } from './EmailInputForm';
import { installLinkedom } from '@/tests/setup/installLinkedom';

describe('EmailInputForm validation visibility', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  it('shows invalid-email feedback only after blur and clears it when valid', async () => {
    const dom = installLinkedom();
    cleanup = dom.cleanup;
    let email = 'invalid';
    const render = () => {
      act(() => {
        root ??= createRoot(dom.container);
        root.render(
          createElement(EmailInputForm, {
            email,
            emailValidation: {
              isValid: email === 'valid@example.com',
              error: email === 'valid@example.com' ? null : 'Enter a valid email address.',
            },
            onSubmit: event => event.preventDefault(),
            onEmailChange: () => undefined,
          })
        );
      });
    };
    render();

    const input = dom.container.querySelector('input');
    if (!(input instanceof HTMLInputElement)) throw new Error('Email input missing');
    expect(dom.container.textContent).not.toContain('Enter a valid email address.');
    expect(input.getAttribute('aria-invalid')).toBe('false');

    await act(async () => {
      input.dispatchEvent(new Event('focusout', { bubbles: true }));
    });
    expect(dom.container.textContent).toContain('Enter a valid email address.');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe('sign-in-email-error');

    email = 'valid@example.com';
    render();
    expect(dom.container.textContent).not.toContain('Enter a valid email address.');
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(input.hasAttribute('aria-describedby')).toBe(false);
  });

  it('names the method in the submit label when a surface asks for it', async () => {
    const dom = installLinkedom();
    cleanup = dom.cleanup;
    act(() => {
      root ??= createRoot(dom.container);
      root.render(
        createElement(EmailInputForm, {
          email: 'valid@example.com',
          emailValidation: { isValid: true, error: null },
          onSubmit: event => event.preventDefault(),
          onEmailChange: () => undefined,
          submitLabel: 'Continue with Email',
        })
      );
    });

    expect(dom.container.textContent).toContain('Continue with Email');
  });
});
