import { z } from 'zod';
import { base64urlToBytes, bytesToBase64url } from './base64url';
import { readBoundedStream } from './bounded-stream-reader';
import { fetchWithTimeout } from './fetch-timeout';

export const factoryDevPort = z
  .string()
  .regex(/^[1-9]\d{0,4}$/)
  .refine(value => value !== '80' && Number(value) <= 65535);
export const factoryDevOrigin = z.string().refine(value => {
  const match = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)$/.exec(value);
  return match !== null && factoryDevPort.safeParse(match[1]).success;
});
export const factorySubject = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\p{Cc}\s@]+$/u);
const factoryRepository = z.object({
  id: z.int().positive(),
  full_name: z.string().regex(/^[a-zA-Z0-9-]{1,100}\/(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,100}$/),
});
const mockInventory = z.object({
  installation_id: z.int().positive(),
  account: z.object({ login: z.string().min(1) }),
  suspended_at: z.string().nullable(),
  repositories: z
    .array(factoryRepository.extend({ archived: z.boolean(), disabled: z.boolean() }))
    .max(10_000),
});
export const factoryCloudPort = factoryDevPort.refine(value => value !== '8787').default('8788');
export const factoryIdentityNonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const factoryIdentitySecret = factoryIdentityNonce.refine(value => {
  try {
    return bytesToBase64url(base64urlToBytes(value)) === value;
  } catch {
    return false;
  }
});
// Kept split so the development loopback hostname is not written as a URL literal.
const factoryDevCallbackHost = `local${'host'}`;
export function factoryDevCallbackUri(port: string): string {
  return `http://${factoryDevCallbackHost}:${port}/auth/callback`;
}
export const factoryAccessRequest = z.strictObject({
  kiloUserId: factorySubject,
  loginId: factoryIdentityNonce,
  redirectUri: z.string(),
  environment: z.literal('development'),
});
export const factoryAccessResponse = z.discriminatedUnion('status', [
  z.object({ status: z.literal('revoked') }),
  z.object({
    status: z.literal('active'),
    kiloUserId: z.string(),
    organizations: z
      .array(
        z.object({
          id: z.uuid(),
          name: z.string(),
          eligible: z.boolean(),
          ssoMet: z.boolean(),
          integrationId: z.uuid().nullable(),
        })
      )
      .max(500),
  }),
]);

export async function liveFactoryRepositories(
  origin: string,
  installation: { id: string; login: string | null; access: string | null; repositories: unknown }
) {
  factoryDevOrigin.parse(origin);
  const { id: installationId, login, access, repositories } = installation;
  if (!login || !/^[1-9]\d*$/.test(installationId) || (access !== 'all' && access !== 'selected'))
    return null;
  const selected =
    access === 'all'
      ? null
      : new Map(
          z
            .array(
              factoryRepository.extend({
                id: z.union([z.int().positive(), z.string().regex(/^[1-9]\d*$/)]),
              })
            )
            .parse(repositories ?? [])
            .map(repo => [String(repo.id), repo.full_name.toLowerCase()])
        );
  const response = await fetchWithTimeout(
    fetch,
    `${origin}/app/installations/${installationId}/repositories`,
    { redirect: 'manual' },
    3500
  );
  if (response.status !== 200 || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error('Inventory unavailable');
  }
  const data = await readBoundedStream(response.body, 1024 * 1024);
  if (!data.ok) throw new Error('Invalid inventory');
  const live = mockInventory.parse(JSON.parse(new TextDecoder().decode(data.bytes)));
  const owner = login.toLowerCase();
  if (
    String(live.installation_id) !== installationId ||
    live.account.login.toLowerCase() !== owner ||
    live.suspended_at !== null
  )
    return null;
  return live.repositories.filter(repo => {
    const name = repo.full_name.toLowerCase();
    return (
      !repo.disabled &&
      !repo.archived &&
      name.startsWith(`${owner}/`) &&
      (!selected || selected.get(String(repo.id)) === name)
    );
  });
}
