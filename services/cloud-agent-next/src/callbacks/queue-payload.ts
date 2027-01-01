import type { CallbackJob, CallbackQueueTraceContext } from './types.js';

// Queues allow 128,000 bytes including roughly 100 bytes of internal metadata.
export const CALLBACK_QUEUE_MAX_SERIALIZED_BYTES = 127_000;

export type CallbackJobQueueFitResult =
  | {
      status: 'ready';
      job: CallbackJob;
      serializedByteLength: number;
    }
  | {
      status: 'too-large';
      serializedByteLength: number;
      maximumByteLength: number;
    };

function jsonStringUtf8ByteLength(value: string): number {
  let byteLength = 2;

  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit === 0x22 || codeUnit === 0x5c || codeUnit === 0x08 || codeUnit === 0x09) {
      byteLength += 2;
    } else if (codeUnit === 0x0a || codeUnit === 0x0c || codeUnit === 0x0d) {
      byteLength += 2;
    } else if (codeUnit <= 0x1f) {
      byteLength += 6;
    } else if (codeUnit <= 0x7f) {
      byteLength += 1;
    } else if (codeUnit <= 0x7ff) {
      byteLength += 2;
    } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextCodeUnit = value.charCodeAt(index + 1);
      if (nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff) {
        byteLength += 4;
        index += 1;
      } else {
        byteLength += 6;
      }
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      byteLength += 6;
    } else {
      byteLength += 3;
    }
  }

  return byteLength;
}

export function serializedJsonByteLength(value: unknown, arrayEntry = false): number | undefined {
  if (value === null) return 4;

  switch (typeof value) {
    case 'string':
      return jsonStringUtf8ByteLength(value);
    case 'number':
      return Number.isFinite(value) ? String(value).length : 4;
    case 'boolean':
      return value ? 4 : 5;
    case 'undefined':
    case 'function':
    case 'symbol':
      return arrayEntry ? 4 : undefined;
    case 'bigint':
      throw new TypeError('Cannot serialize BigInt in callback job');
    case 'object': {
      if (Array.isArray(value)) {
        let byteLength = 2;
        for (let index = 0; index < value.length; index += 1) {
          if (index > 0) byteLength += 1;
          byteLength += serializedJsonByteLength(value[index], true) ?? 4;
        }
        return byteLength;
      }

      let byteLength = 2;
      let serializedEntries = 0;
      for (const [key, entryValue] of Object.entries(value)) {
        const entryByteLength = serializedJsonByteLength(entryValue);
        if (entryByteLength === undefined) continue;
        if (serializedEntries > 0) byteLength += 1;
        byteLength += jsonStringUtf8ByteLength(key) + 1 + entryByteLength;
        serializedEntries += 1;
      }
      return byteLength;
    }
  }
}

const CALLBACK_PROVENANCE_TOKEN_MAX_LENGTH = 46;

/** Worst-case bytes a queued callback's provenance token adds to the serialized job object. */
const CALLBACK_PROVENANCE_MAX_SERIALIZED_BYTES =
  (serializedJsonByteLength({ provenance: 'x'.repeat(CALLBACK_PROVENANCE_TOKEN_MAX_LENGTH) }) ??
    0) - 1;

/**
 * Bytes added after fitting: the provenance signature and, when traced, the
 * JSON-escaped trace carrier attached by the outbox repair path.
 */
export function callbackQueueEnvelopeReservedBytes(
  traceContext?: CallbackQueueTraceContext
): number {
  const traceByteLength =
    traceContext === undefined
      ? 0
      : (serializedJsonByteLength({ trace_context: traceContext }) ?? 0) - 1;
  return CALLBACK_PROVENANCE_MAX_SERIALIZED_BYTES + traceByteLength;
}

export function serializedCallbackJobByteLength(job: CallbackJob): number {
  const byteLength = serializedJsonByteLength(job);
  if (byteLength === undefined) {
    throw new TypeError('Callback job cannot be serialized as JSON');
  }
  return byteLength;
}

function utf8ByteLength(value: string): number {
  let byteLength = 0;

  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 0x7f) {
      byteLength += 1;
    } else if (codeUnit <= 0x7ff) {
      byteLength += 2;
    } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextCodeUnit = value.charCodeAt(index + 1);
      if (nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff) {
        byteLength += 4;
        index += 1;
      } else {
        byteLength += 3;
      }
    } else {
      byteLength += 3;
    }
  }

  return byteLength;
}

function omittedAssistantTextJob(job: CallbackJob, originalUtf8ByteLength: number): CallbackJob {
  const payload = { ...job.payload };
  delete payload.lastAssistantMessageText;
  return {
    ...job,
    payload: {
      ...payload,
      lastAssistantMessageTextTruncation: {
        originalUtf8ByteLength,
        retainedUtf8ByteLength: 0,
      },
    },
  };
}

function truncatedErrorMessageJob(
  job: CallbackJob,
  text: string,
  originalUtf8ByteLength: number,
  retainedUtf8ByteLength: number
): CallbackJob {
  return {
    ...job,
    payload: {
      ...job.payload,
      errorMessage: text,
      errorMessageTruncation: {
        originalUtf8ByteLength,
        retainedUtf8ByteLength,
      },
    },
  };
}

function fitErrorMessageToQueueLimit(
  job: CallbackJob,
  text: string,
  maximumByteLength: number
):
  | { status: 'ready'; job: CallbackJob; serializedByteLength: number }
  | { status: 'too-large'; serializedByteLength: number } {
  const originalUtf8ByteLength = utf8ByteLength(text);
  const emptyTextJob = truncatedErrorMessageJob(job, '', originalUtf8ByteLength, 0);
  const emptyTextJobByteLength = serializedCallbackJobByteLength(emptyTextJob);
  if (emptyTextJobByteLength > maximumByteLength) {
    return { status: 'too-large', serializedByteLength: emptyTextJobByteLength };
  }

  let boundary = 0;
  let retainedUtf8ByteLength = 0;
  let escapedByteLength = 0;

  while (boundary < text.length) {
    const codeUnit = text.charCodeAt(boundary);
    let unitCount = 1;
    let rawByteLength: number;
    let escapedUnitByteLength: number;

    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextCodeUnit = text.charCodeAt(boundary + 1);
      if (nextCodeUnit >= 0xdc00 && nextCodeUnit <= 0xdfff) {
        unitCount = 2;
        rawByteLength = 4;
        escapedUnitByteLength = 4;
      } else {
        rawByteLength = 3;
        escapedUnitByteLength = 6;
      }
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      rawByteLength = 3;
      escapedUnitByteLength = 6;
    } else if (
      codeUnit === 0x22 ||
      codeUnit === 0x5c ||
      codeUnit === 0x08 ||
      codeUnit === 0x09 ||
      codeUnit === 0x0a ||
      codeUnit === 0x0c ||
      codeUnit === 0x0d
    ) {
      rawByteLength = 1;
      escapedUnitByteLength = 2;
    } else if (codeUnit <= 0x1f) {
      rawByteLength = 1;
      escapedUnitByteLength = 6;
    } else if (codeUnit <= 0x7f) {
      rawByteLength = 1;
      escapedUnitByteLength = 1;
    } else if (codeUnit <= 0x7ff) {
      rawByteLength = 2;
      escapedUnitByteLength = 2;
    } else {
      rawByteLength = 3;
      escapedUnitByteLength = 3;
    }

    const nextRetainedUtf8ByteLength = retainedUtf8ByteLength + rawByteLength;
    const nextEscapedByteLength = escapedByteLength + escapedUnitByteLength;
    const nextByteLength =
      emptyTextJobByteLength +
      nextEscapedByteLength +
      String(nextRetainedUtf8ByteLength).length -
      1;

    if (nextByteLength > maximumByteLength) break;

    boundary += unitCount;
    retainedUtf8ByteLength = nextRetainedUtf8ByteLength;
    escapedByteLength = nextEscapedByteLength;
  }

  return {
    status: 'ready',
    job: truncatedErrorMessageJob(
      job,
      text.slice(0, boundary),
      originalUtf8ByteLength,
      retainedUtf8ByteLength
    ),
    serializedByteLength:
      emptyTextJobByteLength + escapedByteLength + String(retainedUtf8ByteLength).length - 1,
  };
}

export function fitCallbackJobToQueueLimit(
  job: CallbackJob,
  reservedBytes = 0
): CallbackJobQueueFitResult {
  const maximumByteLength = CALLBACK_QUEUE_MAX_SERIALIZED_BYTES - reservedBytes;
  let candidateJob = job;
  let serializedByteLength = serializedCallbackJobByteLength(candidateJob);
  if (serializedByteLength <= maximumByteLength) {
    return { status: 'ready', job: candidateJob, serializedByteLength };
  }

  if (job.payload.recentActivity !== undefined) {
    const payload = { ...job.payload };
    delete payload.recentActivity;
    const withoutActivity = { ...job, payload };
    const withoutActivityByteLength = serializedCallbackJobByteLength(withoutActivity);
    if (withoutActivityByteLength <= maximumByteLength) {
      return {
        status: 'ready',
        job: withoutActivity,
        serializedByteLength: withoutActivityByteLength,
      };
    }
  }

  const assistantText = candidateJob.payload.lastAssistantMessageText;
  if (assistantText !== undefined) {
    candidateJob = omittedAssistantTextJob(candidateJob, utf8ByteLength(assistantText));
    serializedByteLength = serializedCallbackJobByteLength(candidateJob);
    if (serializedByteLength <= maximumByteLength) {
      return { status: 'ready', job: candidateJob, serializedByteLength };
    }
  }

  if (candidateJob.payload.recentActivity !== undefined) {
    const payload = { ...candidateJob.payload };
    delete payload.recentActivity;
    candidateJob = { ...candidateJob, payload };
    serializedByteLength = serializedCallbackJobByteLength(candidateJob);
    if (serializedByteLength <= maximumByteLength) {
      return { status: 'ready', job: candidateJob, serializedByteLength };
    }
  }

  const errorMessage = candidateJob.payload.errorMessage;
  if (errorMessage !== undefined) {
    const errorResult = fitErrorMessageToQueueLimit(candidateJob, errorMessage, maximumByteLength);
    if (errorResult.status === 'ready') return errorResult;
    serializedByteLength = errorResult.serializedByteLength;
  }

  return {
    status: 'too-large',
    serializedByteLength,
    maximumByteLength,
  };
}
