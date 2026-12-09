import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * Fill the composer and submit with Enter once the side panel accepts a send.
 * The panel resolves send admission when Enter arrives: until the conversation
 * store, the model catalog and the target tab are ready it drops the message
 * and leaves the draft in the composer. An idle panel enables "Send message"
 * under exactly that admission, so waiting for it keeps the Enter path.
 * Use it only while no run is active; a run turns the same button into Stop.
 */
export const submitAgentMessage = async (sidePanel: Page, text: string): Promise<void> => {
  const messageInput = sidePanel.getByLabel('Message agent');

  await messageInput.fill(text);
  await expect(sidePanel.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await messageInput.press('Enter');
};
