// Shared hosted-workspace scenario mechanics: durable completion polling and profile bootstrap.

import { computeDatabaseUrl, createDrizzleClient } from '@kilocode/db';
import { createProfile } from '@kilocode/cloud-agent-profile';
import type { DriverConfig } from './client.js';
import type { ScenarioEnvironment } from './scenario-capabilities.js';
import { awaitDurableTerminal, type ScenarioDeadline } from './scenarios-shared-runtime.js';

const PROFILE_CREATE_FAILED = 'persistent_profile_unavailable';

export async function requireDurableCompletion(
  deadline: ScenarioDeadline,
  config: DriverConfig,
  session: { cloudAgentSessionId: string },
  messageId: string,
  label: string,
  pollBudgetMs: number,
  windowBudgetMs?: number
): Promise<void> {
  const status = await deadline.within(
    `${label} durable`,
    async signal => {
      for (;;) {
        const current = await awaitDurableTerminal(
          config,
          session.cloudAgentSessionId,
          messageId,
          Math.min(pollBudgetMs, deadline.remaining(`${label} durable`)),
          signal
        );
        if (current === 'completed' || current === 'failed' || current === 'interrupted') {
          return current;
        }
      }
    },
    windowBudgetMs
  );
  if (status !== 'completed') throw new Error(`${label} turn durable status=${status}`);
}

type ProfileBootstrap = { env: ScenarioEnvironment; userId: string; profileName: string };
type ProfileContext = { databaseUrl: string; profileId: string };

export async function bootstrapHostedWorkspaceProfile(
  input: ProfileBootstrap & { afterProfile?: undefined }
): Promise<{ profileId: string }>;
export async function bootstrapHostedWorkspaceProfile<T>(
  input: ProfileBootstrap & { afterProfile: (context: ProfileContext) => Promise<T> }
): Promise<{ profileId: string; result: T }>;
export async function bootstrapHostedWorkspaceProfile<T>(
  input: ProfileBootstrap & { afterProfile?: (context: ProfileContext) => Promise<T> }
): Promise<{ profileId: string; result?: T }> {
  const databaseUrl =
    input.env.database?.url ?? (input.env.profile === 'local' ? computeDatabaseUrl() : undefined);
  if (!databaseUrl) throw new Error(PROFILE_CREATE_FAILED);
  const client = createDrizzleClient({
    connectionString: databaseUrl,
    poolConfig: { max: 1 },
    ssl: false,
  });
  try {
    const profile = await createProfile(
      client.db,
      { type: 'user', id: input.userId },
      input.userId,
      input.profileName
    );
    if (!input.afterProfile) return { profileId: profile.id };
    const result = await input.afterProfile({ databaseUrl, profileId: profile.id });
    return { profileId: profile.id, result };
  } catch (error) {
    throw new Error(`${PROFILE_CREATE_FAILED}: ${String(error)}`);
  } finally {
    await client.pool.end().catch(() => undefined);
  }
}
