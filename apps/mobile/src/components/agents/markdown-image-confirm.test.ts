import { Alert } from 'react-native';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearMarkdownImageConfirmMemory,
  isMarkdownImageLoadAllowed,
  requestMarkdownImageTrust,
} from './markdown-image-confirm';

vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

const alertSpy = vi.spyOn(Alert, 'alert');

afterEach(() => {
  vi.clearAllMocks();
  clearMarkdownImageConfirmMemory();
});

describe('requestMarkdownImageTrust', () => {
  it('does not load an image whose host it cannot name', () => {
    const uri = 'https://';
    requestMarkdownImageTrust(uri);

    expect(alertSpy).not.toHaveBeenCalled();
    expect(isMarkdownImageLoadAllowed(uri)).toBe(false);
  });

  it('asks before it loads an image from a host it can name', () => {
    const uri = 'https://example.com/x.png';
    requestMarkdownImageTrust(uri);

    expect(alertSpy).toHaveBeenCalledOnce();
    expect(isMarkdownImageLoadAllowed(uri)).toBe(false);
  });
});
