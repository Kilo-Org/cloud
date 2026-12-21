import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from '@jest/globals';
import { ErrorCard } from './ErrorCard';

Object.assign(globalThis, { React });

function renderError(error: unknown): string {
  return renderToStaticMarkup(
    React.createElement(ErrorCard, {
      title: 'Seat Usage',
      description: 'Error loading seat usage information',
      error,
      onRetry: () => {},
    })
  );
}

describe('ErrorCard', () => {
  it('renders a standard Error message', () => {
    const html = renderError(new Error('Simple error message'));

    expect(html).toContain('Simple error message');
    expect(html).not.toContain('An unexpected error occurred');
  });

  it('falls back to a non-empty message for an Error with an empty message', () => {
    const html = renderError(new Error(''));

    expect(html).toContain('An unexpected error occurred');
  });

  it('formats TRPC validation errors in human-readable form', () => {
    const html = renderError({
      message: 'Validation failed',
      data: {
        zodError: {
          fieldErrors: {
            email: ['Invalid email format', 'Email is required'],
            name: ['Name must be at least 2 characters'],
          },
          formErrors: ['Form submission failed'],
        },
      },
    });

    expect(html).toContain('Form submission failed');
    expect(html).toContain('Email: Invalid email format');
    expect(html).toContain('Email: Email is required');
    expect(html).toContain('Name: Name must be at least 2 characters');
  });

  it('formats TRPC errors with only field errors', () => {
    const html = renderError({
      message: 'Validation failed',
      data: {
        zodError: {
          fieldErrors: {
            password: ['Password must be at least 8 characters'],
          },
          formErrors: [],
        },
      },
    });

    expect(html).toContain('Password: Password must be at least 8 characters');
    expect(html).not.toContain('Validation failed');
  });

  it('falls back to the TRPC message when the flattened zod error is empty', () => {
    const html = renderError({
      message: 'Custom TRPC error',
      data: {
        zodError: {
          fieldErrors: {},
          formErrors: [],
        },
      },
    });

    expect(html).toContain('Custom TRPC error');
  });

  it('renders a TRPC error without zodError', () => {
    const html = renderError({ message: 'Server error', data: {} });

    expect(html).toContain('Server error');
  });

  it('falls back to a non-empty message for a TRPC error with an empty message', () => {
    const html = renderError({ message: '', data: {} });

    expect(html).toContain('An unexpected error occurred');
  });

  it('renders a non-empty string error directly', () => {
    const html = renderError('Error loading trial status');

    expect(html).toContain('Error loading trial status');
    expect(html).not.toContain('An unexpected error occurred');
  });

  it('falls back for unknown error values', () => {
    const html = renderError({ someProperty: 'unknown error' });

    expect(html).toContain('An unexpected error occurred');
  });
});
