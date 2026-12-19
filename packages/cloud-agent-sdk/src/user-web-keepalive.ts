// A deterministic keepalive frame lets the Durable Object answer idle viewer
// pings with a static auto-response at the edge, without waking the hibernating
// object. `nonce` is kept for compatibility with older DO deployments and
// nonce-echoing handlers.
export const VIEWER_KEEPALIVE_NONCE = 'keepalive';
export const VIEWER_PING_MESSAGE = JSON.stringify({
  type: 'ping',
  nonce: VIEWER_KEEPALIVE_NONCE,
});
export const VIEWER_PONG_MESSAGE = JSON.stringify({
  type: 'pong',
  nonce: VIEWER_KEEPALIVE_NONCE,
});
