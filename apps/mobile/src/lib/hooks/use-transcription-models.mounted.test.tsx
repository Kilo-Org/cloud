import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { useTranscriptionModels } from '@/lib/hooks/use-transcription-models';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

const gatewayAccessToken = vi.hoisted(() => vi.fn<() => Promise<string>>());
const requests = vi.hoisted(() => ({ urls: [] as string[] }));

vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'https://api.example.com',
}));
vi.mock('@/lib/auth/uts-api', () => ({
  gatewayAccessToken,
  gatewayOrigin: () => 'https://api.example.com',
}));

type TranscriptionModelsSnapshot = ReturnType<typeof useTranscriptionModels>;

const snapshot: { current: TranscriptionModelsSnapshot | null } = { current: null };

function TranscriptionModelsProbe() {
  snapshot.current = useTranscriptionModels();
  return null;
}

beforeEach(async () => {
  snapshot.current = null;
  requests.urls.length = 0;
  gatewayAccessToken.mockReset();
  gatewayAccessToken.mockResolvedValue('token-1');
  if (i18n.language !== 'en') {
    await i18n.changeLanguage('en');
  }
  // Two catalog rows whose order the two languages disagree on: `en`
  // collation keeps "Schematron" before "Seed"; `cs` treats the "ch" digraph
  // as a letter after "h", so "Seed" moves first.
  vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
    requests.urls.push(input instanceof Request ? input.url : input.toString());
    return Promise.resolve(
      Response.json({
        data: [
          { id: 'c/schematron', name: 'Schematron V2 Turbo' },
          { id: 'c/seed', name: 'Seed 2.1 Turbo' },
        ],
      })
    );
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  if (i18n.language !== 'en') {
    await i18n.changeLanguage('en');
  }
});

describe('useTranscriptionModels', () => {
  it('re-sorts the cached models on a language change without a refetch', async () => {
    const { unmount } = await renderWithProviders(<TranscriptionModelsProbe />);

    await waitFor(() => snapshot.current?.models.length === 2);
    expect(Object.keys(snapshot.current ?? {}).sort()).toEqual([
      'error',
      'isError',
      'isFetching',
      'isLoading',
      'models',
      'refetch',
    ]);
    expect(snapshot.current?.models.map(model => model.id)).toEqual(['c/schematron', 'c/seed']);
    expect(requests.urls).toEqual(['https://api.example.com/api/v1/transcription-models']);

    await act(async () => {
      await i18n.changeLanguage('cs');
    });

    expect(requests.urls).toHaveLength(1);
    expect(snapshot.current?.models.map(model => model.id)).toEqual(['c/seed', 'c/schematron']);

    await act(async () => {
      await i18n.changeLanguage('en');
    });

    expect(requests.urls).toHaveLength(1);
    expect(snapshot.current?.models.map(model => model.id)).toEqual(['c/schematron', 'c/seed']);
    unmount();
  });
});
