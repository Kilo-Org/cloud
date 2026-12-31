import nativeModelContract from './native-model-contract.json';
import { type NativeRequest, type NativeToolCall, type NativeToolResult } from './native-request';

/**
 * Mirrors of the shared on-device contract. Native modules mirror the same
 * JSON file; the contract test keeps all three platforms in step.
 */
export const NATIVE_MODEL_STATUS = nativeModelContract.statuses as {
  readonly [K in keyof typeof nativeModelContract.statuses]: K;
};
export type NativeModelStatus = keyof typeof NATIVE_MODEL_STATUS;
export const NATIVE_REASON_CODES = nativeModelContract.reasons as {
  readonly [K in keyof typeof nativeModelContract.reasons]: K;
};
export type NativeReason = keyof typeof NATIVE_REASON_CODES;
export const NATIVE_AVAILABILITY_KEYS = nativeModelContract.availability;

export type NativeModelEvent =
  | { readonly id: string; readonly kind: 'delta'; readonly text: string }
  /**
   * The model asked for tools. The generation waits until `resume` answers every call.
   * `inputTokens` is present only when the native budget describes this exact request input.
   */
  | {
      readonly id: string;
      readonly kind: 'toolCalls';
      readonly calls: readonly NativeToolCall[];
      readonly inputTokens?: number;
      readonly inputKey?: string;
    }
  | {
      readonly id: string;
      readonly kind: 'done';
      readonly stop: string;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly usageSource: 'reported' | 'counted' | 'unavailable';
    }
  | { readonly id: string; readonly kind: 'error'; readonly reason: string };

/** The JavaScript shape shared by the Apple and Android inference modules. */
export type NativeModelBridge<TAvailability> = {
  readonly availability: () => Promise<TAvailability>;
  readonly generate: (request: NativeRequest) => Promise<void>;
  readonly cancel: (id: string) => Promise<void>;
  readonly countTokens?: (request: NativeRequest) => Promise<number>;
  /** Answers the calls a waiting generation asked for. That generation then streams on. */
  readonly resume?: (id: string, results: readonly NativeToolResult[]) => Promise<void>;
  readonly addListener: (
    eventName: 'onModelEvent',
    listener: (event: NativeModelEvent) => void
  ) => { remove: () => void };
};
