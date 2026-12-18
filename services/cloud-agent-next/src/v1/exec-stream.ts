import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import type { V1Auth } from './auth.js';
import type { V1WorkspaceControl } from './workspace-peer.js';

const CAPACITY_WAIT_TIMEOUT_MS = 30_000;

export function streamExec(
  control: Pick<V1WorkspaceControl, 'readWorkspaceProcessOutput'>,
  auth: Pick<V1Auth, 'previewCredential' | 'revalidate'>,
  pid: string,
  headers: Record<string, string> = {}
): Response {
  const encoder = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
    async start(controller) {
      const hasCapacity = () => {
        const desired = controller.desiredSize;
        return desired === null || desired > 0;
      };
      const send = (frame: unknown) => {
        if (!cancelled) controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
      };
      let from = 0;
      let lastCheck = Date.now();
      const authorized = async () => {
        if (cancelled) return false;
        if (Date.now() - lastCheck >= 5_000 || Date.now() >= auth.previewCredential.exp * 1000) {
          lastCheck = Date.now();
          if (!(await auth.revalidate().catch(() => false))) {
            logControlDiagnostic(
              'cloud_agent_sandbox_v1_stream_terminated',
              { route: 'exec', reason: 'credential_revoked' },
              'warn'
            );
            send({ type: 'exit', exitCode: null, error: 'unauthorized' });
            return false;
          }
        }
        return !cancelled;
      };
      // The producer waits for the client to take a frame before paging more output, so a
      // client that stops reading cannot grow the Worker's buffer without bound.
      const waitForCapacity = async (): Promise<boolean> => {
        const startedAt = Date.now();
        while (!cancelled) {
          if (hasCapacity()) return true;
          if (!(await authorized())) return false;
          // The client can resume reading while revalidation is in flight, so check again
          // before treating the stream as stalled.
          if (hasCapacity()) return true;
          if (Date.now() - startedAt >= CAPACITY_WAIT_TIMEOUT_MS) {
            logControlDiagnostic(
              'cloud_agent_sandbox_v1_stream_terminated',
              { route: 'exec', reason: 'client_stalled' },
              'warn'
            );
            send({ type: 'exit', exitCode: null, error: 'stream_unavailable' });
            return false;
          }
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        return false;
      };
      send({ type: 'start', pid });
      // A heartbeat is a liveness signal for a client that is reading; while the stream is
      // full it would only grow the same buffer the producer is holding back.
      const heartbeat = setInterval(() => {
        if (hasCapacity()) send({ type: 'heartbeat' });
      }, 15_000);
      try {
        const drain = async () => {
          if (!(await waitForCapacity())) return null;
          const output = await control.readWorkspaceProcessOutput({
            processId: pid,
            fromSeq: from,
            maxBytes: 1024 * 1024,
          });
          if (!(await authorized())) return null;
          if (!output.ok) throw new Error('Process output unavailable');
          const previous = from;
          for (const chunk of output.chunks) {
            if (chunk.seq < from) continue;
            if (!(await waitForCapacity())) return null;
            // The wait can outlast the authorization window this page was read under, so
            // recheck it before the retained output leaves the Worker.
            if (!(await authorized())) return null;
            if (chunk.seq > from) {
              send({ type: 'gap', fromSeq: from, toSeq: chunk.seq - 1, reason: 'ring_trim' });
            }
            send({ type: 'output', ...chunk, encoding: 'base64' });
            from = chunk.seq + 1;
          }
          return { progressed: from > previous, process: output.process };
        };
        while (await authorized()) {
          const page = await drain();
          if (page === null) return;
          let record = page.process;
          if (record === null || record.status === 'lost') {
            throw new Error('Process result unavailable');
          }
          if (record.status === 'exited') {
            for (;;) {
              const more = await drain();
              if (more === null) return;
              record = more.process;
              if (record === null || record.status === 'lost') {
                throw new Error('Process result unavailable');
              }
              if (!more.progressed) break;
            }
            if (from < record.lastSeq || record.error === 'output_drain_timeout') {
              throw new Error('Terminal output is incomplete');
            }
            send({
              type: 'exit',
              exitCode: record.exitCode,
              ...(record.signal == null ? {} : { signal: record.signal }),
              timedOut: record.timedOut,
            });
            break;
          }
          if (page.progressed) continue;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      } catch {
        logControlDiagnostic(
          'cloud_agent_sandbox_v1_stream_terminated',
          { route: 'exec', reason: 'stream_unavailable' },
          'warn'
        );
        send({ type: 'exit', exitCode: null, error: 'stream_unavailable' });
      } finally {
        clearInterval(heartbeat);
        if (!cancelled) controller.close();
      }
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', ...headers },
  });
}
