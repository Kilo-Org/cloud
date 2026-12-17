import './style.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { extensionUtsTarget } from '@/src/shared/uts-target';
import { UtsApp } from './uts-app';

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

// Every build signs in with UTS: local builds use the local issuer, release builds use production.
// There is no legacy device-code entry and no build-time switch.
createRoot(root).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <UtsApp target={extensionUtsTarget()} />
    </QueryClientProvider>
  </React.StrictMode>
);
