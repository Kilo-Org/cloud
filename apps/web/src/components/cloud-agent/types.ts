/**
 * IMPORTANT: This file should NOT import from other cloud-agent modules
 * to avoid circular dependencies. It serves as the base types file.
 */

import * as z from 'zod';
import type { Images } from '@/lib/images-schema';

/**
 * Valid mode values for cloud agent sessions.
 * Shared with webhook configuration and historical session rendering.
 */
export type AgentMode = 'architect' | 'code' | 'ask' | 'debug' | 'orchestrator';

export type ResumeConfig = {
  mode: AgentMode;
  model: string;
  envVars?: Record<string, string>;
  setupCommands?: string[];
};

export type StreamResumeConfig = {
  mode: AgentMode;
  model: string;
  envVars?: Record<string, string>;
  setupCommands?: string[];
  githubRepo: string;
};

export interface CloudMessage {
  ts: number; // Timestamp (unique ID for message)
  type: 'user' | 'assistant' | 'system';
  say?: string; // Say subtype (text, completion_result, api_req_started, etc.)
  ask?: string; // Ask subtype (tool, command, use_mcp_tool, etc.)
  text?: string;
  content?: string; // Alternative content field (stream uses both)
  partial?: boolean;
  metadata?: Record<string, unknown>;
  toolExecutions?: ToolExecution[];
  images?: Images;
}

export type MessageRole = 'user' | 'assistant' | 'system';

export interface BaseMessage {
  role: MessageRole;
  timestamp: string;
}

export interface UserMessage extends BaseMessage {
  role: 'user';
  content: string;
}

export interface AssistantMessage extends BaseMessage {
  role: 'assistant';
  content: string;
  toolExecutions?: ToolExecution[];
}

export interface SystemMessage extends BaseMessage {
  role: 'system';
  content: string;
}

export type Message = UserMessage | AssistantMessage | SystemMessage;

export interface ToolExecution {
  toolName: string; // Tool identifier (bash, read, edit, etc.)
  input: Record<string, unknown>;
  output?: string;
  error?: string;
  timestamp: string; // ISO timestamp
}

export interface SessionConfig {
  sessionId: string; // Session identifier (agent_xxx)
  repository: string; // GitHub repo (owner/repo format)
  mode: string; // Agent mode (code, architect, debug, etc.)
  model: string;
}

export interface SessionStartConfig {
  githubRepo: string;
  prompt: string;
  mode: 'architect' | 'code' | 'ask' | 'debug' | 'orchestrator';
  model: string;
  githubToken?: string;
  envVars?: Record<string, string>;
  setupCommands?: string[];
  upstreamBranch?: string;
}

export interface StoredSession {
  sessionId: string;
  repository: string;
  prompt: string;
  mode: string;
  model: string;
  status: 'active' | 'completed' | 'error';
  createdAt: string;
  updatedAt: string;
  messages: Message[];
  envVars?: Record<string, string>;
  setupCommands?: string[];
  cloudAgentSessionId?: string | null;
  /** Platform where session was created: 'cli', 'cloud-agent', 'agent-manager', or extension identifier */
  createdOnPlatform?: string | null;
}

export const ToolExecutionSchema = z.object({
  toolName: z.string(),
  input: z.record(z.string(), z.unknown()),
  output: z.string().optional(),
  error: z.string().optional(),
  timestamp: z.string(),
});
