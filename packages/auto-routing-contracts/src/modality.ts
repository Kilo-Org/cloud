export const INPUT_MODALITY_VOCABULARY = ['text', 'image', 'file', 'audio', 'video'] as const;
export type InputModality = (typeof INPUT_MODALITY_VOCABULARY)[number];
// Enforced against `model_stats.input_modalities`; other required modalities are ignored.
const enforcedInputModalities = ['image', 'file'] as const satisfies readonly InputModality[];
export type EnforcedInputModality = (typeof enforcedInputModalities)[number];
export const ENFORCED_INPUT_MODALITIES: ReadonlyArray<InputModality> = enforcedInputModalities;
export const isEnforcedInputModality = (modality: string): modality is EnforcedInputModality =>
  (ENFORCED_INPUT_MODALITIES as readonly string[]).includes(modality);
