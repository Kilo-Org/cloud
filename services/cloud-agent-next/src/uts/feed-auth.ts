import {
  stsFeedAuthFromEnv,
  type StsFeedEnv,
  type UserBearerEnv,
  type UtsFeedBinding,
} from '@kilocode/worker-uts-auth';

export type CloudAgentFeedEnv = StsFeedEnv & {
  ENVIRONMENT?: string;
  UTS_FEED?: UtsFeedBinding;
};

export function cloudAgentFeedEnv(env: CloudAgentFeedEnv): UserBearerEnv {
  return {
    environment: env.ENVIRONMENT,
    feed: env.UTS_FEED,
    feedAuth: stsFeedAuthFromEnv(env, env.ENVIRONMENT, 'cloud-agent-next'),
  };
}
