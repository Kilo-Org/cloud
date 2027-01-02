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
   * Withholds the platform provider from serving the mirror, independent of
   * the App Lock terms. Set when the mirror could not be deleted; cleared when
   * the mirror is cleared or a new snapshot is written.
   */
  setArtifactsProviderFenced?: (fenced: boolean) => void;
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
 * Tell the platform provider whether serving the mirror is fenced. No-op when
 * the module or the entry point is absent, such as an older module.
 */
export function setArtifactsProviderFenced(fenced: boolean): void {
  nativeModule?.setArtifactsProviderFenced?.(fenced);
}
