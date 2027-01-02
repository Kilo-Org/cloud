import { AWS_SETUP_UNAVAILABLE_CODE } from '@kilocode/app-shared/cloud-agent-error';
import type { Hono } from 'hono';
import { awsSetupRequestSchema } from '@kilocode/worker-utils/aws-onboarding-api';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import type { HonoContext } from '../hono-context.js';
import { logger } from '../logger.js';
import { INTERNAL_ROUTES, requireInternalApi } from '../internal-route-auth.js';
import { INTERNAL_API_KEY_HEADER, logStsRefusal } from '../internal-service-auth.js';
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
    if (
      c.env.ENVIRONMENT !== 'production' &&
      c.req.header(INTERNAL_SERVICE_AUTHORIZATION_HEADER) !== undefined &&
      c.req.header(INTERNAL_API_KEY_HEADER) !== undefined
    ) {
      // A non-production `legacy-only` guard ignores the service header, so refuse both here
      // before any body work; production's guard makes the same decision before this route.
      logStsRefusal(INTERNAL_ROUTES.byocAwsSetup.label, 400, 'mixed_credentials');
      return c.json({ error: 'invalid_request' }, 400);
    }
    const unauthorized = await requireInternalApi(c, 'byocAwsSetup');
    if (unauthorized) return unauthorized;
    c.header('Cache-Control', 'no-store');
    const ctx = requestContext(c);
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
          return c.json(await createAwsEc2SetupIntent(c.env, binding, input.accountId, ctx));
        case 'instructions':
          return c.json(await service.instructions(binding, input.envelope));
        case 'validate':
          return c.json(await service.validate(binding, input.envelope));
        case 'revalidate': {
          // The deployed web app parses this response with the legacy strict schema. Stack status
          // for the update panel has its own action, so this exchange stays at two fields.
          const { verified, egressIp } = await service.revalidate(
            binding,
            input.envelope,
            input.roleArn
          );
          return c.json({ verified, egressIp });
        }
        case 'update_instructions':
          return c.json(await service.updateInstructions(binding, input.envelope, input.roleArn));
        case 'disconnect':
          return c.json(await service.disconnect(binding, input.envelope, input.roleArn));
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
      const code = error instanceof AwsSetupError ? error.code : AWS_SETUP_UNAVAILABLE_CODE;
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
