import './style.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { extensionUtsTarget } from '@/src/shared/uts-target';
import { ProductionEntry } from './production-entry';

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

// Every build signs in with UTS: a local build with the local issuer, a release build with
// production. There is no legacy device-code entry and no build-time switch.
createRoot(root).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ProductionEntry target={extensionUtsTarget()} />
    </QueryClientProvider>
  </React.StrictMode>
);
