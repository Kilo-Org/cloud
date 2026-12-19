import { normalize, isChatEvent } from './normalizer';
import { createMemoryStorage } from './storage/memory';
import { createChatProcessor } from './chat-processor';
import { createServiceState } from './service-state';
import type { CloudAgentEvent } from './schemas';
import {
  REMOTE_MODEL_IDENTITY_MAX_LENGTH,
  REMOTE_MODEL_MAX_MODELS_PER_PROVIDER,
  type RemoteModelCatalogWireV1,
} from './remote-model-catalog';
import type { UserMessage, TextPart } from '@kilocode/app-shared/opencode';
import type {
  KiloSessionId,
  CloudAgentSessionId,
  SessionInfo,
  SessionSnapshot,
  MessageInfo,
} from './types';

/** Cast a plain string to KiloSessionId in tests. */
function kiloId(id: string): KiloSessionId {
  return id as KiloSessionId;
}

/** Cast a plain string to CloudAgentSessionId in tests. */
function cloudAgentId(id: string): CloudAgentSessionId {
  return id as CloudAgentSessionId;
}

function createTestSession() {
  const storage = createMemoryStorage();
  const chatProcessor = createChatProcessor(storage);
  const serviceState = createServiceState({ rootSessionId: 'ses-1' });

  function feedEvent(raw: CloudAgentEvent): void {
    const event = normalize(raw);
    if (!event) return;

    if (isChatEvent(event)) {
      chatProcessor.process(event);
    } else {
      serviceState.process(event);
    }
  }

  return { storage, serviceState, feedEvent };
}

function stubSessionInfo(overrides: Partial<SessionInfo> & { id: string }): SessionInfo {
  return { id: overrides.id, parentID: overrides.parentID };
}

function stubUserMessage(
  overrides: Partial<UserMessage> & { id: string; sessionID: string }
): UserMessage {
  return {
    role: 'user',
    time: { created: 0 },
    agent: 'test',
    model: { providerID: 'test', modelID: 'test' },
    ...overrides,
  };
}

function stubTextPart(
  overrides: Partial<TextPart> & { id: string; sessionID: string; messageID: string }
): TextPart {
  return {
    type: 'text',
    text: '',
    ...overrides,
  };
}

function makeSnapshot(
  info: Partial<SessionInfo> & { id: string },
  messages: Array<{ info: MessageInfo; parts: TextPart[] }> = []
): SessionSnapshot {
  return { info: stubSessionInfo(info), messages };
}

// SdkModelFixture mirrors the wire schema's model shape, so interleaved keeps
// the boolean | { field } union the schema accepts.
export type SdkModelFixture = RemoteModelCatalogWireV1['all'][number]['models'][string];

export function createSdkModel(
  providerID: string,
  id: string,
  variants: string[] = [],
  name = id
): SdkModelFixture {
  return {
    id,
    providerID,
    api: { id, url: '', npm: '' },
    name,
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: true },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 128_000, output: 16_000 },
    status: 'active' as const,
    options: {},
    headers: {},
    release_date: '',
    variants: Object.fromEntries(variants.map(variant => [variant, {}])),
  };
}

export function createSdkProvider(
  id: string,
  models: SdkModelFixture[] = [createSdkModel(id, `model-${id}`)]
) {
  return {
    id,
    name: id,
    source: 'custom' as const,
    env: [],
    options: {},
    models: Object.fromEntries(models.map(model => [model.id, model])),
  };
}

export function createWireCatalog(all: ReturnType<typeof createSdkProvider>[]) {
  return {
    all,
    default: Object.fromEntries(
      all.flatMap(provider => {
        const modelID = Object.keys(provider.models)[0];
        return modelID ? [[provider.id, modelID]] : [];
      })
    ),
    connected: all.map(provider => provider.id),
    failed: [],
    protocolVersion: 1 as const,
    truncated: false,
  };
}

export function getSerializedByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export function createCatalogWithSerializedBytes(targetBytes: number) {
  for (let count = 256; count <= 2_048; count += 64) {
    const models = Array.from({ length: count }, (_, index) =>
      createSdkModel(
        `provider-${Math.floor(index / REMOTE_MODEL_MAX_MODELS_PER_PROVIDER)}`,
        `model-${index}`,
        [],
        ''
      )
    );
    const providers = Array.from(
      { length: Math.ceil(count / REMOTE_MODEL_MAX_MODELS_PER_PROVIDER) },
      (_, providerIndex) =>
        createSdkProvider(
          `provider-${providerIndex}`,
          models.slice(
            providerIndex * REMOTE_MODEL_MAX_MODELS_PER_PROVIDER,
            (providerIndex + 1) * REMOTE_MODEL_MAX_MODELS_PER_PROVIDER
          )
        )
    );
    const catalog = createWireCatalog(providers);
    let remainingBytes = targetBytes - getSerializedByteLength(catalog);
    if (remainingBytes < 0 || remainingBytes > count * REMOTE_MODEL_IDENTITY_MAX_LENGTH) continue;

    for (const model of models) {
      const addedBytes = Math.min(remainingBytes, REMOTE_MODEL_IDENTITY_MAX_LENGTH);
      model.name = 'x'.repeat(addedBytes);
      remainingBytes -= addedBytes;
      if (remainingBytes === 0) break;
    }
    if (getSerializedByteLength(catalog) === targetBytes) return catalog;
  }
  throw new Error(`Cannot create a catalog with ${targetBytes} serialized bytes`);
}

/** ES2022-safe deferred: this package's `lib` target predates `Promise.withResolvers`. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

export {
  createTestSession,
  kiloId,
  cloudAgentId,
  stubSessionInfo,
  stubUserMessage,
  stubTextPart,
  makeSnapshot,
  deferred,
};
