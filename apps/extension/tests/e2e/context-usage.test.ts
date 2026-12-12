/* eslint-disable import/no-nodejs-modules, max-lines */
import { expect, test } from '@playwright/test';
import { rm } from 'node:fs/promises';
import { mockKiloApi, safeToolNames } from './kilo-api-fixture';
import type { Page } from '@playwright/test';
import {
  launchExtensionContext,
  seedExtensionAuth,
  setExtensionStorage,
  startFixtureServer,
  waitForStoredConversationText,
} from './extension-context-fixture';

/*
 * Read the persisted conversation store as a JSON string. Storage is the source of truth and is
 * immune to the virtualized conversation list's render/scroll timing, so assertions against it are
 * not racy while auto-compaction rewrites events.
 */
const readStoredConversationsJson = (page: Page): Promise<string> =>
  page.evaluate(async () => {
    const storage = (
      globalThis as typeof globalThis & {
        chrome?: {
          storage?: {
            local?: { get: (keys: string[]) => Promise<Record<string, unknown>> };
          };
        };
      }
    ).chrome?.storage?.local;

    if (storage === undefined) {
      throw new Error('Extension runtime storage is unavailable.');
    }

    const items = await storage.get(['kiloAgentConversations', 'kiloAgentConversations:user-1']);

    return JSON.stringify(
      items['kiloAgentConversations:user-1'] ?? items['kiloAgentConversations'] ?? null
    );
  });

const modelWithContextLength = [
  {
    contextLength: 1000,
    id: 'anthropic/claude-sonnet-4',
    name: 'Anthropic: Claude Sonnet 4',
    variants: { high: {}, low: {}, medium: {} },
  },
];

// Three-user-message conversation for compaction (splitEventsForCompaction needs >KEEP_RECENT_EXCHANGES=2 user messages)
const seededConversationStore = {
  activeConversationId: 'conv-1',
  conversations: [
    {
      events: [
        { id: 'e1', role: 'user', text: 'First message', type: 'message' },
        { id: 'e2', role: 'assistant', text: 'First reply', type: 'message' },
        { id: 'e3', role: 'user', text: 'Second message', type: 'message' },
        { id: 'e4', role: 'assistant', text: 'Second reply', type: 'message' },
        { id: 'e5', role: 'user', text: 'Third message', type: 'message' },
        { id: 'e6', role: 'assistant', text: 'Third reply', type: 'message' },
      ],
      id: 'conv-1',
      title: 'Seeded conversation',
      updatedAt: '2026-06-26T10:00:00.000Z',
    },
  ],
  openConversationIds: ['conv-1'],
};

test('context donut shows usage after a reply', async () => {
  const fixture = await startFixtureServer();
  const { context, extensionId, userDataDir } = await launchExtensionContext();

  try {
    await mockKiloApi(context, {
      firstCompletionEvents: [
        { choices: [{ delta: { content: 'Donut reply.' } }] },
        { choices: [], usage: { completion_tokens: 10, prompt_tokens: 850, total_tokens: 860 } },
      ],
      models: modelWithContextLength,
      toolNames: safeToolNames,
    });

    const page = await context.newPage();
    await page.goto(fixture.url);

    const sidePanel = await context.newPage();
    await sidePanel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await seedExtensionAuth(sidePanel);
    await sidePanel.reload();

    await sidePanel.getByLabel('Message agent').fill('Show me usage');
    await expect(sidePanel.getByRole('button', { name: 'Send message' })).toBeEnabled();
    await sidePanel.getByLabel('Message agent').press('Enter');
    await expect(sidePanel.getByText('Donut reply.')).toBeVisible();

    // The donut <summary> aria-label is "Context usage: <summary>"
    const donut = sidePanel.getByLabel(/^Context usage:/u);
    await expect(donut).toBeVisible();
    await expect(donut).toHaveAttribute('aria-label', 'Context usage: 850 / 1,000 tokens (85%)');
  } finally {
    await context.close();
    await fixture.close();
    await rm(userDataDir, { force: true, recursive: true });
  }
});

test('auto-compaction fires when usage exceeds 85% threshold', async () => {
  const fixture = await startFixtureServer();
  const seenChatBodies: unknown[] = [];
  const { context, extensionId, userDataDir } = await launchExtensionContext();

  try {
    await mockKiloApi(context, {
      // First call: the user's turn — returns usage ≥85% which triggers auto-compact
      firstCompletionEvents: [
        { choices: [{ delta: { content: 'Threshold reply.' } }] },
        { choices: [], usage: { completion_tokens: 10, prompt_tokens: 900, total_tokens: 910 } },
      ],
      models: modelWithContextLength,
      // Second call: the summarization request (tool_choice: 'none')
      secondCompletionEvents: [
        { choices: [{ delta: { content: 'SUMMARY: user inspected the page.' } }] },
      ],
      seenChatBodies,
      toolNames: safeToolNames,
    });

    const page = await context.newPage();
    await page.goto(fixture.url);

    const sidePanel = await context.newPage();
    await sidePanel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await seedExtensionAuth(sidePanel);
    await sidePanel.reload();
    // Wait for the panel to fully hydrate before seeding storage. During boot the panel
    // Writes its default conversation store, which would clobber any seed written earlier.
    // The Model trigger settles once the conversation store is loaded (and models resolve).
    await expect(sidePanel.getByLabel('Model')).toBeEnabled({ timeout: 30_000 });
    // Seed a conversation with 3 user messages so splitEventsForCompaction has something to compact
    await setExtensionStorage(sidePanel, { kiloAgentConversations: seededConversationStore });
    await sidePanel.reload();
    // After reload the seeded transcript must render; the Model label settles first.
    await expect(sidePanel.getByLabel('Model')).toBeEnabled({ timeout: 30_000 });

    await sidePanel.getByLabel('Message agent').fill('Trigger compact');
    await expect(sidePanel.getByRole('button', { name: 'Send message' })).toBeEnabled();
    await sidePanel.getByLabel('Message agent').press('Enter');

    /*
     * Auto-compaction fires in the run's finally, after the turn completes. The keep-window
     * preserves the last KEEP_RECENT_EXCHANGES exchanges, so the "Threshold reply." assistant
     * message is not compacted. Wait for the compacted prefix summary in persisted storage, then
     * assert the oldest messages are gone.
     */
    await waitForStoredConversationText(sidePanel, 'Compacted earlier context');

    /*
     * The summary replaced the earliest seeded messages in the same atomic write, so once the
     * prefix is stored the old messages are already gone.
     */
    const conversationsJson = await readStoredConversationsJson(sidePanel);
    expect(conversationsJson).toContain('SUMMARY: user inspected the page.');
    expect(conversationsJson).not.toContain('First message');
    expect(conversationsJson).not.toContain('Second message');

    // The summarization call must have tool_choice: 'none' (sent with tools: [])
    const [, summarizationBody] = seenChatBodies;
    expect(summarizationBody).toMatchObject({ tool_choice: 'none' });
  } finally {
    await context.close();
    await fixture.close();
    await rm(userDataDir, { force: true, recursive: true });
  }
});

test('manual "Compact now" compacts the conversation', async () => {
  const fixture = await startFixtureServer();
  const seenChatBodies: unknown[] = [];
  const { context, extensionId, userDataDir } = await launchExtensionContext();

  try {
    await mockKiloApi(context, {
      /*
       * First call: normal user turn. Sub-threshold usage (300/1000 = 30%) leaves auto-compaction
       * untriggered and gives the donut a non-zero token count. "Compact now" is enabled by having
       * summarizable history (the seeded conversation), not by this usage value.
       */
      firstCompletionEvents: [
        { choices: [{ delta: { content: 'Normal reply.' } }] },
        {
          choices: [],
          usage: { completion_tokens: 10, cost: 0.0123, prompt_tokens: 300, total_tokens: 310 },
        },
      ],
      models: modelWithContextLength,
      // Second call: summarization triggered by "Compact now"
      secondCompletionEvents: [
        { choices: [{ delta: { content: 'SUMMARY: manually compacted.' } }] },
      ],
      seenChatBodies,
      toolNames: safeToolNames,
    });

    const page = await context.newPage();
    await page.goto(fixture.url);

    const sidePanel = await context.newPage();
    await sidePanel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await seedExtensionAuth(sidePanel);
    await sidePanel.reload();
    // Wait for the panel to fully hydrate before seeding storage so the panel's default
    // Store write does not clobber the seed (see design-tokens.test.ts for the same pattern).
    await expect(sidePanel.getByLabel('Model')).toBeEnabled({ timeout: 30_000 });
    await setExtensionStorage(sidePanel, { kiloAgentConversations: seededConversationStore });
    await sidePanel.reload();
    // After reload the seeded transcript must render; the Model label settles first.
    await expect(sidePanel.getByLabel('Model')).toBeEnabled({ timeout: 30_000 });

    await sidePanel.getByLabel('Message agent').fill('Manual compact trigger');
    await expect(sidePanel.getByRole('button', { name: 'Send message' })).toBeEnabled();
    await sidePanel.getByLabel('Message agent').press('Enter');
    await expect(sidePanel.getByText('Normal reply.')).toBeVisible();

    // Open the donut popover and click Compact now
    await sidePanel.getByLabel(/^Context usage:/u).click();
    await sidePanel.getByRole('button', { name: 'Compact now' }).click();

    await expect(sidePanel.getByText(/Compacted earlier context/u)).toBeVisible({
      timeout: 10_000,
    });

    /*
     * Assert the compaction actually rewrote stored events (not just rendered a prefix): the
     * summary is persisted and the earliest seeded messages are gone, and the summarization call
     * fired with tool_choice: 'none'.
     */
    await waitForStoredConversationText(sidePanel, 'SUMMARY: manually compacted.');
    const conversationsJson = await readStoredConversationsJson(sidePanel);
    expect(conversationsJson).not.toContain('First message');
    expect(conversationsJson).not.toContain('Second message');
    const [, summarizationBody] = seenChatBodies;
    expect(summarizationBody).toMatchObject({ tool_choice: 'none' });

    // Session cost survives compaction while context usage resets
    await sidePanel.getByLabel(/^Context usage:/u).click();
    await expect(sidePanel.getByText('$0.0123')).toBeVisible();

    /*
     * Compaction released the input lock: with a fresh draft, Send is enabled again. It stays
     * disabled on an empty draft, which is unrelated to compaction.
     */
    await sidePanel.getByLabel('Message agent').fill('After compaction');
    await expect(sidePanel.getByRole('button', { name: 'Send message' })).toBeEnabled();
  } finally {
    await context.close();
    await fixture.close();
    await rm(userDataDir, { force: true, recursive: true });
  }
});

test('session cost accumulates across completions and turns', async () => {
  const fixture = await startFixtureServer();
  const { context, extensionId, userDataDir } = await launchExtensionContext();

  try {
    await mockKiloApi(context, {
      firstCompletionEvents: [
        { choices: [{ delta: { content: 'I will read the page.' } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    function: {
                      arguments: JSON.stringify({}),
                      name: 'kilo_browser_snapshot',
                    },
                    id: 'call_snapshot_1',
                    index: 0,
                    type: 'function',
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [],
          usage: { completion_tokens: 10, cost: 0.0123, prompt_tokens: 300, total_tokens: 310 },
        },
      ],
      models: modelWithContextLength,
      secondCompletionEvents: [
        { choices: [{ delta: { content: 'Turn one complete.' } }] },
        {
          choices: [],
          usage: { completion_tokens: 10, cost: 0.0007, prompt_tokens: 320, total_tokens: 330 },
        },
      ],
      thirdCompletionEvents: [
        { choices: [{ delta: { content: 'Turn two complete.' } }] },
        {
          choices: [],
          usage: { completion_tokens: 10, cost: 0.001, prompt_tokens: 340, total_tokens: 350 },
        },
      ],
      toolNames: safeToolNames,
    });

    const page = await context.newPage();
    await page.goto(fixture.url);

    const sidePanel = await context.newPage();
    await sidePanel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await seedExtensionAuth(sidePanel);
    await sidePanel.reload();

    const donut = sidePanel.getByLabel(/^Context usage:/u);

    // Empty state before any turn (open → assert → close so later opens are deterministic)
    await donut.click();
    await expect(sidePanel.getByText('Session cost')).toBeVisible();
    await expect(sidePanel.getByText('$0.0000')).toBeVisible();
    await donut.click();

    // Turn 1: tool-call completion + follow-up (calls 1–2)
    await sidePanel.getByLabel('Message agent').fill('Turn one');
    await expect(sidePanel.getByRole('button', { name: 'Send message' })).toBeEnabled();
    await sidePanel.getByLabel('Message agent').press('Enter');
    await expect(sidePanel.getByText('Page snapshot completed')).toBeVisible();
    await expect(sidePanel.getByText('Turn one complete.')).toBeVisible();

    await donut.click();
    await expect(sidePanel.getByText('$0.0130')).toBeVisible();
    await donut.click();

    // Turn 2: single completion (call 3)
    await sidePanel.getByLabel('Message agent').fill('Turn two');
    await expect(sidePanel.getByRole('button', { name: 'Send message' })).toBeEnabled();
    await sidePanel.getByLabel('Message agent').press('Enter');
    await expect(sidePanel.getByText('Turn two complete.')).toBeVisible();

    await donut.click();
    await expect(sidePanel.getByText('$0.0140')).toBeVisible();

    // Donut usage reflects the latest prompt_tokens from turn 2; cost accumulation is independent
    await expect(donut).toHaveAttribute('aria-label', 'Context usage: 340 / 1,000 tokens (34%)');
  } finally {
    await context.close();
    await fixture.close();
    await rm(userDataDir, { force: true, recursive: true });
  }
});
