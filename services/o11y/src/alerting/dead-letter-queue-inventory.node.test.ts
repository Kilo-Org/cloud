import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';
import { DEAD_LETTER_QUEUE_NAMES } from './dead-letter-queue';

const servicesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('production dead-letter queue inventory', () => {
  it('watches every unconsumed production dead_letter_queue declared in services/*/wrangler.jsonc', () => {
    const declared = new Set<string>();
    const consumed = new Set<string>();
    for (const entry of readdirSync(servicesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const configPath = join(servicesDir, entry.name, 'wrangler.jsonc');
      if (!existsSync(configPath)) continue;
      const config = unstable_readConfig(
        { config: configPath, env: undefined },
        { hideWarnings: true }
      );
      for (const consumer of config.queues?.consumers ?? []) {
        if (consumer.queue) consumed.add(consumer.queue);
        if (consumer.dead_letter_queue) declared.add(consumer.dead_letter_queue);
      }
    }

    const unconsumed = [...declared].filter(name => !consumed.has(name));
    expect(new Set(DEAD_LETTER_QUEUE_NAMES).size).toBe(DEAD_LETTER_QUEUE_NAMES.length);
    expect(unconsumed.sort()).toEqual([...DEAD_LETTER_QUEUE_NAMES].sort());
  });
});
