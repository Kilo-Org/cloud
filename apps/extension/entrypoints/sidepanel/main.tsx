import './style.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app';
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

const SidePanelApp = import.meta.env.VITE_EXTENSION_TOKEN_ISSUER === 'uts' ? UtsApp : App;

createRoot(root).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <SidePanelApp />
    </QueryClientProvider>
  </React.StrictMode>
);
