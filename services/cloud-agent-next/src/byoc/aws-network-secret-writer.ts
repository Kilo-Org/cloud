import { z } from 'zod';
import {
  AwsRequestError,
  createAwsClient,
  readAwsResponse,
  type AwsCredentials,
  type AwsFetch,
} from '@kilocode/worker-utils/aws-client';
import {
  awsNetworkSecretRefSchema,
  type AwsNetworkSecretRef,
} from '@kilocode/worker-utils/network-secrets';

async function ssmErrorCode(response: Response): Promise<string | undefined> {
  const body = z
    .object({ __type: z.string() })
    .safeParse(JSON.parse(await readAwsResponse(response, 8_192)));
  return body.success ? body.data.__type.split('#').pop() : undefined;
}

/**
 * Writes and deletes one stack's network secrets in its SSM, as the stack's controller role.
 * The role can encrypt but not read, so a value goes in and only a parameter version comes out.
 */
export function createAwsNetworkSecretWriter(input: {
  credentials: AwsCredentials;
  region: string;
  installation: string;
  fetch?: AwsFetch;
}) {
  const client = createAwsClient({
    credentials: input.credentials,
    region: input.region,
    service: 'ssm',
    fetch: input.fetch,
    readErrorCode: ssmErrorCode,
  });
  const prefix = `/kilo/${input.installation}/secrets/`;
  async function ssm(action: string, body: object, signal: AbortSignal): Promise<unknown> {
    const response = await client.request(`https://ssm.${input.region}.amazonaws.com/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': `AmazonSSM.${action}`,
      },
      body: JSON.stringify(body),
      signal,
    });
    return JSON.parse(await readAwsResponse(response, 8_192));
  }
  return {
    /**
     * A secret keeps its parameter name, so a new value is a new version and sessions pinned to an
     * older version keep it. A secret saved for an earlier stack gets a new name in this one.
     */
    async put(
      value: string,
      previous: AwsNetworkSecretRef | undefined,
      signal: AbortSignal
    ): Promise<AwsNetworkSecretRef> {
      const parameter =
        previous?.installation === input.installation
          ? previous.parameter
          : `${prefix}${crypto.randomUUID()}`;
      const answer = z.object({ Version: z.number().int().min(1) }).parse(
        await ssm(
          'PutParameter',
          {
            Name: parameter,
            Value: value,
            Type: 'SecureString',
            KeyId: `alias/kilo-${input.installation}`,
            Overwrite: true,
            // Values over 4 KB need the advanced tier; smaller ones stay standard.
            Tier: 'Intelligent-Tiering',
          },
          signal
        )
      );
      return awsNetworkSecretRefSchema.parse({
        installation: input.installation,
        parameter,
        version: answer.Version,
      });
    },
    /** Deletes this stack's parameters. Another stack's parameter is not reachable from here. */
    async delete(parameters: readonly string[], signal: AbortSignal): Promise<void> {
      const names = [...new Set(parameters)].filter(name => name.startsWith(prefix));
      const concurrency = 6;
      let next = 0;
      let failed = false;
      let failure: unknown;
      async function worker() {
        while (!failed) {
          const index = next++;
          if (index >= names.length) return;
          try {
            await ssm('DeleteParameter', { Name: names[index] }, signal);
          } catch (error) {
            if (error instanceof AwsRequestError && error.code === 'ParameterNotFound') continue;
            if (!failed) {
              failed = true;
              failure = error;
            }
            return;
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(concurrency, names.length) }, () => worker())
      );
      if (failed) throw failure;
    },
  };
}
