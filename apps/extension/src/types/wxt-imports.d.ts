// Type-only declarations for the WXT auto-imports the extension reads.
// When `wxt prepare` has run, `.wxt/types` declares the same module.
// These declarations keep standalone tsc working before WXT generates that module.
declare module '#imports' {
  export { browser } from 'wxt/browser';
  export type { Browser } from 'wxt/browser';
  export { storage } from 'wxt/utils/storage';
  export type {
    WxtStorage,
    WxtStorageItem,
    StorageArea,
    StorageItemKey,
    StorageAreaChanges,
    MigrationError,
  } from 'wxt/utils/storage';
  export { getAppConfig, useAppConfig } from 'wxt/utils/app-config';
  export { ContentScriptContext } from 'wxt/utils/content-script-context';
  export type { WxtWindowEventMap } from 'wxt/utils/content-script-context';
  export { createIframeUi } from 'wxt/utils/content-script-ui/iframe';
  export type {
    IframeContentScriptUi,
    IframeContentScriptUiOptions,
  } from 'wxt/utils/content-script-ui/iframe';
  export { createIntegratedUi } from 'wxt/utils/content-script-ui/integrated';
  export type {
    IntegratedContentScriptUi,
    IntegratedContentScriptUiOptions,
  } from 'wxt/utils/content-script-ui/integrated';
  export { createShadowRootUi } from 'wxt/utils/content-script-ui/shadow-root';
  export type {
    ShadowRootContentScriptUi,
    ShadowRootContentScriptUiOptions,
  } from 'wxt/utils/content-script-ui/shadow-root';
  export type {
    ContentScriptUi,
    ContentScriptUiOptions,
    ContentScriptOverlayAlignment,
    ContentScriptAppendMode,
    ContentScriptInlinePositioningOptions,
    ContentScriptOverlayPositioningOptions,
    ContentScriptModalPositioningOptions,
    ContentScriptPositioningOptions,
    ContentScriptAnchoredOptions,
    AutoMountOptions,
    StopAutoMount,
    AutoMount,
  } from 'wxt/utils/content-script-ui/types';
  export { defineAppConfig } from 'wxt/utils/define-app-config';
  export type { WxtAppConfig } from 'wxt/utils/define-app-config';
  export { defineBackground } from 'wxt/utils/define-background';
  export { defineContentScript } from 'wxt/utils/define-content-script';
  export { defineUnlistedScript } from 'wxt/utils/define-unlisted-script';
  export { defineWxtPlugin } from 'wxt/utils/define-wxt-plugin';
  export { injectScript } from 'wxt/utils/inject-script';
  export type { ScriptPublicPath, InjectScriptOptions } from 'wxt/utils/inject-script';
  export { InvalidMatchPattern, MatchPattern } from 'wxt/utils/match-patterns';
  export { useState, useCallback, useMemo, useEffect, useRef, useContext, useReducer } from 'react';
  export { fakeBrowser } from 'wxt/testing';
}
