import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { resolveRuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';
import { WEBHOOK_BOT_TYPE } from '@kilocode/uts-contracts';
import {
  getWorkerDb,
  findRegisteredWebhookTrigger,
  findUserForToken,
  organizationExists,
  ensureBotUserForOrg,
  isDirectOrgMember,
  type WorkerDb,
} from '../db/queries.js';
import { logger } from '../util/logger.js';
import { readSecret, type WebhookSecretsSelection } from '../secrets.js';

export type TokenMintingEnv = WebhookSecretsSelection & {
  HYPERDRIVE: { connectionString: string };
  NEXTAUTH_SECRET?: SecretsStoreSecret | string; // Same secret used by kilocode-backend
  ENVIRONMENT: string;
};

type MintTokenParams = {
  executionUserId?: string | null;
  userId?: string | null;
  orgId?: string | null;
  triggerId: string;
};

type MintTokenResult = {
  token: string;
  userId: string;
  isBot: boolean;
};

export class CreatorExecutionAuthorizationError extends Error {}
export class PersonalExecutionAuthorizationError extends Error {}

export function getTokenMintingService(env: TokenMintingEnv): TokenMintingService {
  return new TokenMintingService(env);
}

/**
 * Service for minting short-lived API tokens for webhook processing.
 *
 * Uses Hyperdrive to access the database directly instead of calling
 * the kilocode-backend HTTP endpoint.
 */
export class TokenMintingService {
  private db: WorkerDb | null = null;
  private jwtSecret: string | null = null;

  constructor(private env: TokenMintingEnv) {}

  private getDb(): WorkerDb {
    if (!this.db) {
      this.db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    }
    return this.db;
  }

  private async getJwtSecret(): Promise<string> {
    if (!this.jwtSecret) {
      this.jwtSecret = await readSecret(this.env, 'NEXTAUTH_SECRET');
    }
    return this.jwtSecret;
  }

  async mintToken(params: MintTokenParams): Promise<MintTokenResult> {
    const db = this.getDb();

    if (params.executionUserId != null) {
      if (!params.orgId || params.userId || !params.executionUserId) {
        throw new CreatorExecutionAuthorizationError(
          'Creator execution requires an organization trigger'
        );
      }
      if (!(await organizationExists(db, params.orgId))) {
        throw new CreatorExecutionAuthorizationError(
          'Creator execution organization not found or deleted'
        );
      }
      const registered = await findRegisteredWebhookTrigger(db, {
        triggerId: params.triggerId,
        orgId: params.orgId,
      });
      if (!registered) {
        throw new CreatorExecutionAuthorizationError('Creator execution trigger is not registered');
      }
      if (
        registered.execution_user_id !== null &&
        registered.execution_user_id !== params.executionUserId
      ) {
        throw new CreatorExecutionAuthorizationError(
          'Creator execution trigger is registered to another user'
        );
      }
      const user = await findUserForToken(db, params.executionUserId);
      if (!user) {
        throw new CreatorExecutionAuthorizationError('Creator execution user not found');
      }
      if (user.blocked_at || user.blocked_reason) {
        throw new CreatorExecutionAuthorizationError(
          'Creator execution user is blocked or deleted'
        );
      }
      if (!(await isDirectOrgMember(db, params.orgId, user.id))) {
        throw new CreatorExecutionAuthorizationError(
          'Creator execution user is no longer a direct organization member'
        );
      }
      const token = await this.signToken({
        kiloUserId: user.id,
        apiTokenPepper: user.api_token_pepper,
        organizationId: params.orgId,
        internalApiUse: true,
        createdOnPlatform: 'webhook',
      });
      return { token, userId: user.id, isBot: false };
    }

    if (params.userId) {
      logger.info('Token minting: lookup personal user', { userId: params.userId });
      const registered = await findRegisteredWebhookTrigger(db, {
        triggerId: params.triggerId,
        userId: params.userId,
      });
      if (!registered || registered.execution_user_id !== null) {
        throw new PersonalExecutionAuthorizationError(`Trigger not found: ${params.triggerId}`);
      }
      const user = await findUserForToken(db, params.userId);

      if (!user) {
        throw new PersonalExecutionAuthorizationError(`User not found: ${params.userId}`);
      }

      if (user.blocked_at || user.blocked_reason) {
        throw new PersonalExecutionAuthorizationError('User is blocked');
      }

      const token = await this.signToken({
        kiloUserId: user.id,
        apiTokenPepper: user.api_token_pepper,
        internalApiUse: true,
        createdOnPlatform: 'webhook',
      });

      logger.debug('Token minted for personal trigger', {
        triggerId: params.triggerId,
        userId: user.id,
      });

      return {
        token,
        userId: user.id,
        isBot: false,
      };
    } else if (params.orgId) {
      logger.info('Token minting: checking org exists', { orgId: params.orgId });
      const orgExists = await organizationExists(db, params.orgId);
      if (!orgExists) {
        throw new Error(`Organization not found: ${params.orgId}`);
      }

      const registered = await findRegisteredWebhookTrigger(db, {
        triggerId: params.triggerId,
        orgId: params.orgId,
      });
      if (!registered || registered.execution_user_id !== null) {
        throw new Error(`Webhook trigger not registered: ${params.triggerId}`);
      }

      logger.info('Token minting: ensuring bot user', { orgId: params.orgId });
      const botUser = await ensureBotUserForOrg(db, params.orgId);
      if (botUser.blocked_at || botUser.blocked_reason) {
        throw new Error('Webhook bot user is blocked');
      }

      const token = await this.signToken({
        kiloUserId: botUser.id,
        apiTokenPepper: botUser.api_token_pepper,
        botId: WEBHOOK_BOT_TYPE,
        organizationId: params.orgId,
        internalApiUse: true,
        createdOnPlatform: 'webhook',
      });

      logger.debug('Token minted for org trigger', {
        triggerId: params.triggerId,
        orgId: params.orgId,
        botId: botUser.id,
      });

      return {
        token,
        userId: botUser.id,
        isBot: true,
      };
    } else {
      throw new Error('Either userId or orgId must be provided');
    }
  }

  private async signToken(payload: {
    kiloUserId: string;
    apiTokenPepper: string | null;
    botId?: string;
    organizationId?: string;
    internalApiUse: boolean;
    createdOnPlatform: string;
  }): Promise<string> {
    const jwtSecret = await this.getJwtSecret();

    const { token } = await signModernKiloToken({
      userId: payload.kiloUserId,
      pepper: payload.apiTokenPepper,
      secret: jwtSecret,
      expiresInSeconds: 60 * 60,
      env: resolveRuntimeEnvironment(this.env.ENVIRONMENT),
      audience: CLOUD_AGENT_NEXT_AUDIENCE,
      tokenPurpose: 'internal-service',
      credentialExchange: false,
      extra: {
        botId: payload.botId,
        organizationId: payload.organizationId,
        internalApiUse: payload.internalApiUse,
        createdOnPlatform: payload.createdOnPlatform,
        runtimeAdmission: {
          source: 'automation',
          authorizationUserId: payload.kiloUserId,
          authorizationPepper: payload.apiTokenPepper,
        },
      },
    });
    return token;
  }
}
