package com.kilocode.artifactsprovider

import android.content.Context
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * JS bridge for the read-only [ArtifactsDocumentsProvider].
 *
 * The mirror calls `notifyArtifactsChanged()` after a sync, so the phone's file
 * browser re-queries the root instead of showing a stale one. The app also
 * forwards Biometric App Lock's switch and visibility here, so the provider
 * withholds the mirror while the app is locked or backgrounded past the lock
 * interval — even when no JavaScript is running.
 */
class ArtifactsProviderModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ArtifactsProvider")

    Function("notifyArtifactsChanged") {
      notifyRoots(context)
    }

    Function("setArtifactsProviderLock") { enabled: Boolean, intervalMs: Double ->
      val current = context
      ArtifactsLockStore.setLock(current, enabled, intervalMs.toLong())
      notifyRoots(current)
    }

    Function("setArtifactsProviderVisible") { visible: Boolean ->
      val current = context
      ArtifactsLockStore.setVisible(current, visible)
      notifyRoots(current)
    }

    Function("setArtifactsProviderFenced") { fenced: Boolean ->
      val current = context
      if (ArtifactsLockStore.setClearFenced(current, fenced)) {
        notifyRoots(current)
      }
    }

    Function("isArtifactsProviderFenced") {
      ArtifactsLockStore.isClearFenced(context)
    }

    OnActivityEntersBackground {
      appContext.reactContext?.let { current ->
        ArtifactsLockStore.recordBackgrounded(current)
      }
    }

    OnActivityEntersForeground {
      appContext.reactContext?.let { current ->
        ArtifactsLockStore.onForeground(current)
      }
    }
  }

  private fun notifyRoots(current: Context) {
    current.contentResolver.notifyChange(ArtifactsDocumentsProvider.rootsUri(current), null)
  }

  // `AppContext` exposes only the React context. This entry point runs from a JS
  // call, so losing it means the module cannot work at all.
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()
}
