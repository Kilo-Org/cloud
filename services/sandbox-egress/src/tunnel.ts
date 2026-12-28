import { connect as connectTcp, type Socket } from 'node:net';
import type { AwsStackProxyEgressCount } from '@kilocode/worker-utils/aws-stack-proxy';
import type { EgressLease } from './egress-lease.js';

type TunnelFailure = Extract<
  AwsStackProxyEgressCount['reason'],
  'grant_unavailable' | 'upstream_connect_or_tls_failed' | 'tunnel_closed_before_response'
>;

export type TunnelConnect = (options: {
  host: string;
  port: number;
  signal: AbortSignal;
}) => Socket;

/** Pipe only the checked public address; do not resolve the hostname again. */
type Tunnel = {
  client: Socket;
  head: Buffer;
  address: string;
  lease: EgressLease;
  signal: AbortSignal;
  onFailure: (reason: TunnelFailure) => void;
  connect?: TunnelConnect;
};

export function openTransparentTunnel(input: Tunnel) {
  const { client, head, address, lease, signal, onFailure } = input;
  client.setTimeout(120_000);
  const connection = (input.connect ?? connectTcp)({ host: address, port: 443, signal });
  let connected = false;
  let responded = false;
  let failureRecorded = false;
  const fail = (reason: TunnelFailure) => {
    if (failureRecorded) return;
    failureRecorded = true;
    onFailure(reason);
  };
  const failed = () => {
    if (client.destroyed) return;
    if (!connected) fail('upstream_connect_or_tls_failed');
    else if (!responded) fail('tunnel_closed_before_response');
  };
  client.once('close', () => connection.destroy());
  const deadline = setTimeout(() => connection.destroy(new Error('Connection deadline')), 10_000);
  connection.once('error', () => {
    clearTimeout(deadline);
    failed();
    client.destroy();
  });
  connection.once('close', () => {
    clearTimeout(deadline);
    failed();
    client.destroy();
  });
  connection.setTimeout(120_000, () => connection.destroy());
  connection.once('connect', () => {
    clearTimeout(deadline);
    connected = true;
    try {
      lease.policy();
    } catch {
      fail('grant_unavailable');
      client.destroy();
      return;
    }
    if (head.length) connection.write(head);
    connection.once('data', () => {
      responded = true;
    });
    client.pipe(connection).pipe(client);
    client.resume();
  });
}
