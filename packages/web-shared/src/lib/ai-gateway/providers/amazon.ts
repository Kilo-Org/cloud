export function isErgoModel(model: string) {
  return model.startsWith('ergo-') || model.includes('/ergo-');
}
