import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeLocalDevConfig } from './write-local-dev-config.js';

const temporary: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true }))
  );
});

async function serviceDir(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-agent-local-config-'));
  temporary.push(directory);
  await fs.writeFile(
    path.join(directory, 'wrangler.jsonc'),
    JSON.stringify({
      name: 'cloud-agent-next',
      env: {
        dev: {
          name: 'cloud-agent-next-dev',
          services: [
            { binding: 'SESSION_SYNC', service: 'session-sync-local' },
            { binding: 'STS', service: 'sts-stale', entrypoint: 'SecretsBroker' },
          ],
        },
      },
    })
  );
  return directory;
}

describe('writeLocalDevConfig', () => {
  it('adds the local STS broker and the registered Session Sync name to a dev copy', async () => {
    const directory = await serviceDir();
    const outputPath = await writeLocalDevConfig(directory);

    expect(outputPath).toBe(path.join(directory, 'wrangler.local-dev.json'));
    const config = JSON.parse(await fs.readFile(outputPath, 'utf8')) as {
      name: string;
      env: { dev: { name: string; services: { binding: string }[] } };
    };
    expect(config.name).toBe('cloud-agent-next');
    expect(config.env.dev.name).toBe('cloud-agent-next-dev');
    expect(config.env.dev.services).toContainEqual({
      binding: 'SESSION_SYNC',
      service: 'session-sync',
    });
    expect(config.env.dev.services).toContainEqual({
      binding: 'STS',
      service: 'sts-local',
      entrypoint: 'SecretsBroker',
      props: { caller: 'cloud-agent-next' },
    });
    expect(config.env.dev.services.filter(binding => binding.binding === 'STS')).toHaveLength(1);
  });

  it('extends the chosen Kilo v2 config when one exists', async () => {
    const directory = await serviceDir();
    await fs.writeFile(
      path.join(directory, 'wrangler.kilo2-local.json'),
      JSON.stringify({
        env: {
          dev: {
            services: [{ binding: 'SESSION_SYNC', service: 'session-sync-local' }],
            vars: { RUNTIME_KILO2_ORG_IDS: 'org-1' },
          },
        },
      })
    );

    await writeLocalDevConfig(directory);

    const config = JSON.parse(
      await fs.readFile(path.join(directory, 'wrangler.local-dev.json'), 'utf8')
    ) as { env: { dev: { vars: Record<string, string> } } };
    expect(config.env.dev.vars.RUNTIME_KILO2_ORG_IDS).toBe('org-1');
  });
});
