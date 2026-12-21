// Some image-only models accept chat completions even when OpenRouter only advertises /images.
export function isOpenRouterChatOutput(output: string): boolean {
  return output === 'text' || output === 'image';
}

export function isOpenRouterSystemOneOutput(output: string): boolean {
  return output === 'decisions';
}

/** Provider listings cover all gateway APIs, not just chat completions. */
export function isSupportedOpenRouterOutput(output: string): boolean {
  return (
    isOpenRouterChatOutput(output) ||
    isOpenRouterSystemOneOutput(output) ||
    output === 'embeddings' ||
    output === 'transcription'
  );
}
