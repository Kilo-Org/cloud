export const LOCAL_WEB_BASE_PORT: number;
export const LOCAL_AI_GATEWAY_BASE_PORT: number;
export const AI_GATEWAY_PATH_REWRITES: { source: string; destination: string }[];
export function resolveAiGatewayOrigin(env: Record<string, string | undefined>): string;
export function buildAiGatewayRewrites(
  env: Record<string, string | undefined>
): { source: string; destination: string }[];
