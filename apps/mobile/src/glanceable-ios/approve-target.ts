// Dependency-free leaf so the press handler, the baked layout copy, and the
// layout tests share one value without forming an import cycle.
/**
 * The Approve target the Live Activity button carries and the press handler
 * routes. `interaction.ts` re-exports it; the layouts read it through the baked
 * copy because the widget process cannot import module bindings.
 */
export const GLANCEABLE_APPROVE_TARGET = 'approve';
