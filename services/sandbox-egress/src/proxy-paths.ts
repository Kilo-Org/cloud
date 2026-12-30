/** systemd gives the service this root-only volatile directory. */
export const PROXY_RUNTIME_DIR = '/run/kilo-proxy';
/** Persistent state directory that survives /run wipes across host reboots. */
export const DEFAULT_STATE_DIR = '/var/lib/kilo-proxy';

export const DEFAULT_EXPECTED_EGRESS_IP_FILE = `${PROXY_RUNTIME_DIR}/expected-egress-ip`;
export const DEFAULT_READY_FILE = `${PROXY_RUNTIME_DIR}/ready`;
export const DEFAULT_SIGNAL_MARKER_FILE = `${DEFAULT_STATE_DIR}/signal-complete`;
/**
 * Written by reconciliation after it confirms this ENI owns both addresses. The claim unit runs
 * again only because the proxy start pulls in its failed unit; the marker makes that retry skip
 * the takeover claim so it cannot take the address back from a replacement.
 */
export const DEFAULT_CLAIM_CONFIRMED_FILE = `${PROXY_RUNTIME_DIR}/claim-confirmed`;
/**
 * Written when the proxy yields .10 to another ENI. It lives on persistent storage alongside the
 * signal marker because the release updater restarts the proxy and a host reboot wipes /run; this
 * marker makes every later boot exit before the takeover claim, so a displaced proxy cannot take
 * .10 and the Elastic IP back from a healthy replacement.
 */
export const DEFAULT_CLAIM_YIELDED_FILE = `${DEFAULT_STATE_DIR}/claim-yielded`;
