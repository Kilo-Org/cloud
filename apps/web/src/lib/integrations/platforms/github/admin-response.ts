import type { ZodType } from 'zod';

export async function readGitHubAdminJson<T>(
  response: Response,
  schema: ZodType<T>,
  operation: string
): Promise<T> {
  if (!response.ok) {
    throw new Error(`GitHub ${operation} failed: ${response.status}`);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`GitHub ${operation} returned an invalid response`);
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Error(`GitHub ${operation} returned an invalid response`);
  return parsed.data;
}
