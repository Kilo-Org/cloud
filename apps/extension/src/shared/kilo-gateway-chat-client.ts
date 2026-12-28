import type {
  BuiltinGatewayToolName,
  KiloBrowserToolName,
  RemoteMcpAgentToolName,
} from './agent-conversation';

export type WebMcpGatewayToolName = string & { readonly __webMcpToolName: unique symbol };

export type KiloGatewayToolName =
  | BuiltinGatewayToolName
  | KiloBrowserToolName
  | RemoteMcpAgentToolName
  | WebMcpGatewayToolName;

export type KiloGatewayChatContentPart =
  | {
      readonly text: string;
      readonly type: 'text';
    }
  | {
      readonly image_url: {
        readonly url: string;
      };
      readonly type: 'image_url';
    };

export interface KiloGatewayChatMessage {
  readonly content?: KiloGatewayChatContentPart[] | string | null;
  readonly reasoning_details?: readonly unknown[];
  readonly role: 'assistant' | 'system' | 'tool' | 'user';
  readonly tool_call_id?: string;
  readonly tool_calls?: KiloGatewayChatToolCall[];
}

export interface KiloGatewayChatToolCall {
  readonly function: {
    readonly arguments: string;
    readonly name: KiloGatewayToolName;
  };
  readonly id: string;
  readonly type: 'function';
}

export interface KiloGatewayToolDefinition {
  readonly function: {
    readonly description: string;
    readonly name: KiloGatewayToolName;
    readonly parameters: Record<string, unknown>;
  };
  readonly type: 'function';
}

export interface KiloGatewayToolCallRequest {
  readonly arguments: Record<string, unknown>;
  readonly id: string;
  readonly name: KiloGatewayToolName;
}

export interface KiloGatewayChatCompletion {
  readonly content?: string;
  /** The last non-null finish_reason the stream reported, verbatim. */
  readonly finishReason?: string;
  readonly reasoning?: string;
  readonly reasoningDetails?: readonly unknown[];
  readonly toolCalls: KiloGatewayToolCallRequest[];
  readonly usage?: {
    readonly costUsd?: number;
    readonly promptTokens: number;
  };
}
