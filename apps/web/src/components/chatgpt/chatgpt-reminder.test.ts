import { describe, expect, test } from '@jest/globals';
import { isChatGptReminderPath } from './chatgpt-reminder';

describe('isChatGptReminderPath', () => {
  test('excludes the BYOK page and organization pages', () => {
    expect(isChatGptReminderPath('/byok')).toBe(false);
    expect(isChatGptReminderPath('/organizations/abc/usage')).toBe(false);
    expect(isChatGptReminderPath('/profile')).toBe(true);
  });
});
