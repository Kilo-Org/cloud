import type { Hono } from 'hono';
import { awsSetupRequestSchema } from '@kilocode/worker-utils/aws-onboarding-api';
import type { HonoContext } from '../hono-context.js';
import { logger } from '../logger.js';
import {
  checkInternalApiKey,
  credentialAcceptance,
  INTERNAL_API_KEY_HEADER,
} from '../internal-service-auth.js';
import { requestContext } from '../request-context.js';
import { readBoundedBody } from '../utils/read-bounded-body.js';
import {
  awsEc2SetupEnrollment,
  createAwsEc2SetupIntent,
  createAwsEc2SetupService,
} from './aws-ec2-setup.js';
import { AwsSetupError } from './aws-errors.js';

/** Only the trusted web service supplies owner-bound persisted envelopes. */
export function registerAwsSetupRoutes(app: Hono<HonoContext>) {
  app.post('/internal/byoc/aws/setup', async c => {
    const acceptance = credentialAcceptance(c.env.INTERNAL_ROUTES_CREDENTIAL_ACCEPT);
    if (acceptance === null) return c.json({ error: 'server_misconfigured' }, 500);
    if (!acceptance.legacy) return c.text('Invalid or missing internal API key', 401);
    const ctx = requestContext(c);
    const key = await checkInternalApiKey(c.req.header(INTERNAL_API_KEY_HEADER), c.env, ctx);
    if (key === 'unconfigured') return c.text('Internal API secret not configured', 500);
    if (key === 'mismatch') return c.text('Invalid or missing internal API key', 401);
    c.header('Cache-Control', 'no-store');
    const body = await readBoundedBody(c.req.raw, 64 * 1024);
    let decoded: unknown;
    try {
      decoded = JSON.parse(body ?? '');
    } catch {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const parsed = awsSetupRequestSchema.safeParse(decoded);
    if (!parsed.success) return c.json({ error: 'invalid_request' }, 400);
    const input = parsed.data;
    try {
      if (input.action === 'enrollment')
        return c.json(await awsEc2SetupEnrollment(c.env, input.owner, ctx));
      const binding = {
        owner: input.owner,
        credentialId: input.credentialId,
        generation: input.generation,
      };
      const service = createAwsEc2SetupService(c.env, ctx);
      switch (input.action) {
        case 'prepare':
          return c.json(createAwsEc2SetupIntent(c.env, binding, input.accountId));
        case 'instructions':
          return c.json(await service.instructions(binding, input.envelope));
        case 'validate':
          return c.json(await service.validate(binding, input.envelope));
        case 'revalidate':
          return c.json({
            verified: true,
            egressIp: await service.revalidate(binding, input.envelope, input.roleArn),
          });
        case 'put_secret':
          return c.json(
            await service.putSecret(
              binding,
              input.envelope,
              input.roleArn,
              input.previous,
              input.value
            )
          );
        case 'delete_secrets':
          await service.deleteSecrets(binding, input.envelope, input.roleArn, input.parameters);
          return c.json({ deleted: true });
      }
    } catch (error) {
      // AWS and encryption errors can include sensitive request data. Record and return only fixed codes.
      const code = error instanceof AwsSetupError ? error.code : 'byoc_aws_setup_unavailable';
      logger
        .withFields({
          action: input.action,
          code,
          errorName: error instanceof Error ? error.name : 'unknown',
        })
        .warn('AWS setup request failed');
      return c.json({ error: code }, 422);
    }
  });
}
