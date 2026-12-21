/**
 * Test-only: a loopback port that is free on both IPv4 and IPv6.
 *
 * The candidate range sits below Linux's ephemeral range so a port returned to
 * the OS is not immediately reassigned to a server opened on port 0.
 */

type LoopbackHost = '127.0.0.1' | '::1';

const CLOSED_PORT_MIN = 10_000;
const CLOSED_PORT_SPAN = 10_000;
const CLOSED_PORT_ATTEMPTS = 50;

function tryListen(hostname: LoopbackHost, port: number) {
  try {
    return Bun.listen({ hostname, port, socket: { data() {} } });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EADDRINUSE') return null;
    throw error;
  }
}

export function closedLoopbackPort(): number {
  for (let attempt = 0; attempt < CLOSED_PORT_ATTEMPTS; attempt += 1) {
    const port = CLOSED_PORT_MIN + Math.floor(Math.random() * CLOSED_PORT_SPAN);
    const ipv4 = tryListen('127.0.0.1', port);
    if (ipv4 === null) continue;
    let ipv6: ReturnType<typeof tryListen>;
    try {
      ipv6 = tryListen('::1', port);
    } catch (error) {
      ipv4.stop(true);
      throw error;
    }
    if (ipv6 === null) {
      ipv4.stop(true);
      continue;
    }
    ipv6.stop(true);
    ipv4.stop(true);
    return port;
  }
  throw new Error('Could not reserve the same port on both loopback addresses');
}
