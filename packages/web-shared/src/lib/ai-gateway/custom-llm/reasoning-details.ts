import type { ReasoningFormat } from './format';

export enum ReasoningDetailType {
  Summary = 'reasoning.summary',
  Encrypted = 'reasoning.encrypted',
  Text = 'reasoning.text',
}

/** Fields every reasoning detail may include. */
interface CommonReasoningDetail {
  id?: string | null;
  format?: ReasoningFormat | null;
  index?: number;
}

export interface ReasoningDetailSummary extends CommonReasoningDetail {
  type: ReasoningDetailType.Summary;
  summary: string;
}

export interface ReasoningDetailEncrypted extends CommonReasoningDetail {
  type: ReasoningDetailType.Encrypted;
  data: string;
}

export interface ReasoningDetailText extends CommonReasoningDetail {
  type: ReasoningDetailType.Text;
  text?: string | null;
  signature?: string | null;
}

export type ReasoningDetailUnion =
  | ReasoningDetailSummary
  | ReasoningDetailEncrypted
  | ReasoningDetailText;
