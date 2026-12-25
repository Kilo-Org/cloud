export type PrChangeCoalescer = {
  recordChange(hasWorkspace: boolean): void;
  take(): { hasWorkspace: boolean } | undefined;
};

export function createPrChangeCoalescer(): PrChangeCoalescer {
  let pending = false;
  let pendingHasWorkspace = false;
  return {
    recordChange(hasWorkspace) {
      pending = true;
      if (hasWorkspace) pendingHasWorkspace = true;
    },
    take() {
      if (!pending) return undefined;
      const change = { hasWorkspace: pendingHasWorkspace };
      pending = false;
      pendingHasWorkspace = false;
      return change;
    },
  };
}
