import { requireOptionalNativeModule } from 'expo';

/**
 * JS bridge to the platform artifact provider that makes the mirror browsable:
 * the iOS File Provider extension and the Android DocumentsProvider.
 *
 * The bridge is optional on two axes and both are absorbed here, so no call
 * site needs a guard. The Expo module is absent from a JS-only build and from
 * any host without a device, and the iOS domain entry point has no counterpart
 * on Android, whose provider is served in-process from `context.filesDir`.
 */

type ArtifactsProviderModule = {
  notifyArtifactsChanged: () => void;
  /** Registers the iOS File Provider domain; Android has no domain to register. */
  registerArtifactsProviderDomain?: () => void;
  /**
   * The platform provider's Biometric App Lock terms: whether the lock is on,
   * and how long the app may stay in the background before the mirror is
   * withheld, in milliseconds.
   */
  setArtifactsProviderLock?: (enabled: boolean, intervalMs: number) => void;
  /**
   * Whether this launch is showing unlocked content. The native lock store
   * starts hidden on every launch, so this is the call that lets the platform
   * provider serve the mirror.
   */
  setArtifactsProviderVisible?: (visible: boolean) => void;
  /**
   * A persisted fence that withholds the mirror from the platform provider
   * after a failed clear until a complete snapshot is applied.
   */
  setArtifactsProviderFenced?: (fenced: boolean) => void;
  /** Whether the persisted clear fence is set. */
  isArtifactsProviderFenced?: () => boolean;
};

const nativeModule = requireOptionalNativeModule<ArtifactsProviderModule>('ArtifactsProvider');

/**
 * Tell the platform provider the mirror changed, so the phone's file browser
 * re-queries the root instead of showing a stale one. No-op without the module.
 */
export function notifyArtifactsChanged(): void {
  nativeModule?.notifyArtifactsChanged();
}

/**
 * Register the iOS File Provider domain that exposes the mirror. No-op when the
 * module or the entry point is absent.
 */
export function registerArtifactsProviderDomain(): void {
  nativeModule?.registerArtifactsProviderDomain?.();
}

/**
 * Hand the platform provider the app lock's switch and background interval.
 * No-op when the module or the entry point is absent, such as an older module.
 */
export function setArtifactsProviderLock(enabled: boolean, intervalMs: number): void {
  nativeModule?.setArtifactsProviderLock?.(enabled, intervalMs);
}

/**
 * Tell the platform provider whether this launch is showing unlocked content.
 * No-op when the module or the entry point is absent, such as an older module.
 */
export function setArtifactsProviderVisible(visible: boolean): void {
  nativeModule?.setArtifactsProviderVisible?.(visible);
}

/**
 * Set or clear the persisted provider fence that withholds the mirror after a
 * failed clear. No-op when the module or the entry point is absent, such as an
 * older module.
 */
export function setArtifactsProviderFenced(fenced: boolean): void {
  nativeModule?.setArtifactsProviderFenced?.(fenced);
}

/**
 * Whether the persisted provider fence is set. Returns false when the module or
 * the entry point is absent, such as an older module.
 */
export function isArtifactsProviderFenced(): boolean {
  return nativeModule?.isArtifactsProviderFenced?.() ?? false;
}
