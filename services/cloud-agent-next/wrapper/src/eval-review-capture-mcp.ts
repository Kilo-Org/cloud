#!/usr/bin/env bun
import { createInterface } from 'node:readline';
import {
  EVAL_REVIEW_CAPTURE_JSON_SCHEMA,
  EVAL_REVIEW_MCP_SERVER_NAME,
  EVAL_REVIEW_TOOL_NAME,
  validateEvalReviewCapture,
} from '../../src/shared/eval-review-capture.js';

type JsonRpcRequest = {
  jsonrpc: '2.0';
  id?: number | string | null;
  method: string;
  params?: unknown;
};

const PROTOCOL_VERSION_FALLBACK = '2024-11-05';

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id: JsonRpcRequest['id'], value: unknown): void {
  send({ jsonrpc: '2.0', id, result: value });
}

function errorResult(id: JsonRpcRequest['id'], code: number, message: string): void {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function toolError(text: string): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * The capture server makes no network call and reads no token. It accepts one
 * schema-validated review submission and returns `ok` or an actionable schema
 * error so the model can correct and resubmit. The session transcript carries
 * the accepted call to the eval worker.
 */
export function handleEvalReviewMessage(request: JsonRpcRequest): void {
  switch (request.method) {
    case 'initialize': {
      const params = request.params as { protocolVersion?: unknown } | undefined;
      const protocolVersion =
        typeof params?.protocolVersion === 'string'
          ? params.protocolVersion
          : PROTOCOL_VERSION_FALLBACK;
      result(request.id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: EVAL_REVIEW_MCP_SERVER_NAME, version: '1.0.0' },
      });
      return;
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return;
    case 'tools/list':
      result(request.id, {
        tools: [
          {
            name: EVAL_REVIEW_TOOL_NAME,
            description:
              'Submit the final structured code review findings. Validation only; no network or file write.',
            inputSchema: EVAL_REVIEW_CAPTURE_JSON_SCHEMA,
          },
        ],
      });
      return;
    case 'tools/call': {
      const call = request.params as { name?: unknown; arguments?: unknown } | undefined;
      if (!call || call.name !== EVAL_REVIEW_TOOL_NAME) {
        result(request.id, toolError('Unknown tool'));
        return;
      }
      const validation = validateEvalReviewCapture(call.arguments ?? {});
      result(request.id, {
        content: [{ type: 'text', text: JSON.stringify(validation) }],
      });
      return;
    }
    default:
      if (request.id !== undefined) {
        errorResult(request.id, -32601, `Method not found: ${request.method}`);
      }
  }
}

export async function evalReviewCaptureMain(): Promise<void> {
  const reader = createInterface({ input: process.stdin });
  reader.on('line', line => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || !('method' in parsed)) return;
    handleEvalReviewMessage(parsed as JsonRpcRequest);
  });
  await new Promise<void>(resolve => reader.on('close', resolve));
}

if (import.meta.main) {
  void evalReviewCaptureMain();
}
