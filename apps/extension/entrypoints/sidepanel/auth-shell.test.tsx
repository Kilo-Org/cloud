/* eslint-disable import/first, jest/no-hooks, jest/no-untyped-mock-factory, no-unsafe-type-assertion, vitest/prefer-import-in-mock -- test fixture constraints */
// @vitest-environment jsdom

import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, waitFor } from '@testing-library/react';

vi.mock('#imports', () => ({ storage: {} }));

vi.mock('@/src/shared/analytics', () => ({
  getFirefoxUsageDataGranted: vi.fn(),
  loadAnalyticsOptOut: vi.fn(),
  setAnalyticsOptOut: vi.fn(),
}));

import { storage } from '#imports';
import {
  getFirefoxUsageDataGranted,
  loadAnalyticsOptOut,
  setAnalyticsOptOut,
} from '@/src/shared/analytics';
import { AnalyticsSettingsRow } from './auth-shell';

const mockGetFirefoxUsageDataGranted = vi.mocked(getFirefoxUsageDataGranted);
const mockLoadAnalyticsOptOut = vi.mocked(loadAnalyticsOptOut);
const mockSetAnalyticsOptOut = vi.mocked(setAnalyticsOptOut);

const ERROR_COPY = "Couldn't load the analytics setting.";
const SAVE_ERROR_COPY = "Couldn't save the setting. Try again.";
const FIREFOX_HINT = 'Firefox is blocking usage data collection.';
const TOGGLE_NAME = 'Share usage analytics';

const renderRow = (userEmail: string | undefined = 'user@example.com') => {
  const view = render(<AnalyticsSettingsRow userEmail={userEmail} />);
  const toggle = view.getByLabelText(TOGGLE_NAME) as HTMLButtonElement;
  return { ...view, toggle };
};

describe('analytics settings row', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetFirefoxUsageDataGranted.mockResolvedValue(true);
    mockLoadAnalyticsOptOut.mockResolvedValue(false);
    mockSetAnalyticsOptOut.mockResolvedValue();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders enabled and disabled while loading without hints or errors', () => {
    const load = Promise.withResolvers<boolean>();
    mockLoadAnalyticsOptOut.mockReturnValueOnce(load.promise);

    const { queryByText, toggle } = renderRow();

    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(queryByText(FIREFOX_HINT)).toBeNull();
    expect(queryByText(ERROR_COPY)).toBeNull();
  });

  it('reflects a persisted opt-out and shows the Firefox hint when blocked', async () => {
    mockLoadAnalyticsOptOut.mockResolvedValueOnce(true);
    mockGetFirefoxUsageDataGranted.mockResolvedValueOnce(false);

    const { findByText, queryByText, toggle } = renderRow();

    await findByText(FIREFOX_HINT);
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(queryByText(SAVE_ERROR_COPY)).toBeNull();
  });

  it('hides the Firefox hint and enables the toggle after a successful load', async () => {
    const { queryByText, toggle } = renderRow();

    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(queryByText(FIREFOX_HINT)).toBeNull();
    expect(queryByText(ERROR_COPY)).toBeNull();
  });

  it('optimistically disables while saving opt-out and sends no identity', async () => {
    const save = Promise.withResolvers<void>();
    mockSetAnalyticsOptOut.mockReturnValueOnce(save.promise);
    const { toggle } = renderRow();
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.disabled).toBe(true);
    expect(mockSetAnalyticsOptOut).toHaveBeenCalledWith(storage, true, undefined);

    save.resolve();
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('ignores clicks while saving', async () => {
    const save = Promise.withResolvers<void>();
    mockSetAnalyticsOptOut.mockReturnValueOnce(save.promise);
    const { toggle } = renderRow();
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });

    fireEvent.click(toggle);
    fireEvent.click(toggle);
    // eslint-disable-next-line vitest/prefer-called-times -- current linter also requires CalledOnce.
    expect(mockSetAnalyticsOptOut).toHaveBeenCalledOnce();

    save.resolve();
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });
  });

  it('sends the email identity when re-enabling analytics', async () => {
    mockLoadAnalyticsOptOut.mockResolvedValueOnce(true);
    const { toggle } = renderRow('user@example.com');
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(mockSetAnalyticsOptOut).toHaveBeenCalledWith(storage, false, {
      email: 'user@example.com',
    });
  });

  it('omits the identity when re-enabling without a usable email', async () => {
    mockLoadAnalyticsOptOut.mockResolvedValueOnce(true);
    const { toggle } = renderRow('   ');
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });
    expect(mockSetAnalyticsOptOut).toHaveBeenCalledWith(storage, false, undefined);
  });

  it('reverts the toggle and shows the save error on rejection, then retries', async () => {
    mockSetAnalyticsOptOut.mockRejectedValueOnce(new Error('storage unavailable'));
    const { findByText, toggle } = renderRow();
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });

    fireEvent.click(toggle);
    await findByText(SAVE_ERROR_COPY);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.disabled).toBe(false);
    expect(mockSetAnalyticsOptOut).toHaveBeenCalledWith(storage, true, undefined);

    mockSetAnalyticsOptOut.mockResolvedValueOnce();
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle.disabled).toBe(false);
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(mockSetAnalyticsOptOut).toHaveBeenCalledTimes(2);
  });

  it('reports the load failure instead of leaving the toggle silently disabled', async () => {
    mockLoadAnalyticsOptOut.mockRejectedValueOnce(new Error('storage unavailable'));

    const { findByText, toggle } = renderRow();

    await findByText(ERROR_COPY);
    expect(toggle.disabled).toBe(true);
  });

  it('ignores a stale initial load that resolves after the active StrictMode load', async () => {
    const staleLoad = Promise.withResolvers<boolean>();
    const activeLoad = Promise.withResolvers<boolean>();
    mockLoadAnalyticsOptOut
      .mockReturnValueOnce(staleLoad.promise)
      .mockReturnValueOnce(activeLoad.promise);

    const view = render(
      <StrictMode>
        <AnalyticsSettingsRow userEmail="user@example.com" />
      </StrictMode>
    );
    const toggle = view.getByLabelText(TOGGLE_NAME) as HTMLButtonElement;

    await act(async () => {
      activeLoad.resolve(false);
      await activeLoad.promise;
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      staleLoad.resolve(true);
      await staleLoad.promise;
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('retries the read and enables the toggle once it succeeds', async () => {
    mockLoadAnalyticsOptOut.mockRejectedValueOnce(new Error('storage unavailable'));

    const { findByText, getByRole, queryByText, toggle } = renderRow();

    await findByText(ERROR_COPY);

    mockLoadAnalyticsOptOut.mockResolvedValueOnce(false);
    fireEvent.click(getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(queryByText(ERROR_COPY)).toBeNull();
    });

    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(mockLoadAnalyticsOptOut).toHaveBeenCalledTimes(2);
  });
});
