export const STS_CANARY_WEB_ROUTE_PATH: '/api/internal/sts-canary';
export const STS_CANARY_WEB_METADATA_PATH: `/.well-known/oauth-protected-resource${typeof STS_CANARY_WEB_ROUTE_PATH}`;
export const STS_CANARY_WEB_METADATA_DESTINATION: `${typeof STS_CANARY_WEB_ROUTE_PATH}/metadata`;
