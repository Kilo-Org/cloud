// The connection read is stubbed before the component module is loaded:
// @swc/jest emits the static imports first, so the mock only reaches a module
// that is imported after the stub is registered (see `renderChatGptUsageLink`).
jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store', () => ({
  getOpenAiChatGptStoredConnectionFromPrimary: jest.fn(),
}));

import { describe, expect, it, jest } from '@jest/globals';
import { CHATGPT_USAGE_SETTINGS_URL } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/usage-limit';

const USAGE_LINK_SUMMARY = 'View and manage your ChatGPT usage';

/**
 * Renders the server component for a live or an absent connection and returns
 * the markup, or an empty string when the component renders nothing.
 */
async function renderChatGptUsageLink(
  hasConnection: boolean,
  readFailure?: 'kms' | 'database',
  isEnabled = true
): Promise<string> {
  jest.resetModules();
  const [store, link, server, dualWrite] = await Promise.all([
    import('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store'),
    import('@/components/chatgpt/ChatGptUsageLink'),
    import('react-dom/server'),
    import('@kilocode/web-shared/lib/ai-gateway/byok/kms-credential'),
  ]);

  const readConnection = jest.mocked(store.getOpenAiChatGptStoredConnectionFromPrimary);
  if (readFailure) {
    // Built from the module registry the component was loaded from, so `instanceof` holds.
    readConnection.mockRejectedValue(
      readFailure === 'kms'
        ? new dualWrite.CredentialKmsError(new Error('BYOK KMS /decrypt failed'))
        : new Error('connection timeout')
    );
  } else {
    readConnection.mockResolvedValue(
      hasConnection
        ? ({
            connection: { status: 'connected' },
            isEnabled,
            createdBy: 'user-1',
          } as Awaited<ReturnType<typeof readConnection>>)
        : null
    );
  }

  const element = await link.ChatGptUsageLink({ kiloUserId: 'user-1' });
  return element === null ? '' : server.renderToStaticMarkup(element);
}

describe('ChatGptUsageLink', () => {
  it('shows the summary and the ChatGPT usage settings action for a live connection', async () => {
    const html = await renderChatGptUsageLink(true);

    expect(html).toContain(USAGE_LINK_SUMMARY);
    expect(html).toContain(CHATGPT_USAGE_SETTINGS_URL);
    expect(html).toContain('Manage usage');
  });

  it('renders nothing when the account is not connected', async () => {
    expect(await renderChatGptUsageLink(false)).toBe('');
  });

  it('renders nothing when the connection is turned off', async () => {
    expect(await renderChatGptUsageLink(true, undefined, false)).toBe('');
  });

  it('renders nothing instead of failing the page when the KMS service cannot open the payload', async () => {
    expect(await renderChatGptUsageLink(true, 'kms')).toBe('');
  });

  it('still fails when the database read fails', async () => {
    await expect(renderChatGptUsageLink(true, 'database')).rejects.toThrow('connection timeout');
  });
});
