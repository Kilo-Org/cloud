import './style.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { isReleaseBuild, extensionUtsTarget } from '@/src/shared/uts-target';
import { App } from './app';

const root = document.querySelector('#root');

if (!(root instanceof HTMLElement)) {
  throw new Error('Side panel root element was not found.');
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: false,
    },
  },
});

// A release build signs in with production UTS; only a local build consults the selector.
// An unset selector keeps the legacy device-code sign-in for local runs and the e2e suite.
// The UTS entries are imported lazily so a local legacy build leaves their modules out.
// Only the build knows whether it is a release.
let SidePanelApp = App;
const utsTarget = extensionUtsTarget();
if (utsTarget !== null) {
  if (isReleaseBuild()) {
    const { ProductionEntry } = await import('./production-entry');
    SidePanelApp = () => <ProductionEntry target={utsTarget} />;
  } else {
    const { UtsApp } = await import('./uts-app');
    SidePanelApp = () => <UtsApp target={utsTarget} />;
  }
}

createRoot(root).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <SidePanelApp />
    </QueryClientProvider>
  </React.StrictMode>
);
