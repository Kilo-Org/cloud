import './style.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { createRoot } from 'react-dom/client';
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

// Keep the UTS account module and its dependencies out of the legacy bundle.
// The default (no selector) keeps the legacy device-code sign-in exactly as before.
let SidePanelApp = App;
if (
  import.meta.env.VITE_EXTENSION_UTS_TARGET === 'dev' ||
  import.meta.env.VITE_EXTENSION_UTS_TARGET === 'production'
) {
  const { UtsApp } = await import('./uts-app');
  SidePanelApp = UtsApp;
}

createRoot(root).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <SidePanelApp />
    </QueryClientProvider>
  </React.StrictMode>
);
