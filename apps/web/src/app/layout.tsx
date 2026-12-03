import type { Metadata, Viewport } from 'next';
import { Inter, Roboto_Mono, JetBrains_Mono } from 'next/font/google';
import Script from 'next/script';
import './globals.css';
import { PostHogProvider } from '../components/PostHogProvider';
import { Providers } from '../components/Providers';
import { isAdminStepUpEnabled } from '@kilocode/web-shared/lib/config.server';
import { servesUtsBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-signin-ramp';
import { headers } from 'next/headers';
import { DataLayerProvider } from '../components/DataLayerProvider';
import { ImpactIdentify } from '@/components/ImpactIdentify';
import { StagingEnvironmentBanner } from '@/components/shared/StagingEnvironmentBanner';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { smartAppBannerItunes } from '@/lib/smart-app-banner';

const inter = Inter({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-sans-loaded',
});

const mono = Roboto_Mono({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-mono-loaded',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-jetbrains',
});

const isStagingEnvironment = process.env.VERCEL_TARGET_ENV === 'staging';
const stagingFavicon = '/kilo-v1-STAGING.svg';

export const metadata: Metadata = {
  title: 'Kilo Code - Open source AI agent VS Code extension',
  description:
    'Write code more efficiently by generating code, automating tasks, and providing suggestions',
  metadataBase: new URL(APP_URL),
  openGraph: {
    type: 'website',
    url: APP_URL,
    title: 'Kilo Code - Open source AI agent VS Code extension',
    description:
      'Write code more efficiently by generating code, automating tasks, and providing suggestions',
    siteName: 'Kilo Code',
    locale: 'en_US',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Kilo Code - Open source AI agent VS Code extension',
    description:
      'Write code more efficiently by generating code, automating tasks, and providing suggestions',
  },
  icons: {
    icon: isStagingEnvironment
      ? [{ url: stagingFavicon, type: 'image/svg+xml' }]
      : process.env.NODE_ENV !== 'production'
        ? [{ url: '/kilo-v1-DEV.svg', type: 'image/svg+xml' }]
        : [
            { url: '/favicon.ico', sizes: '48x48', type: 'image/x-icon' },
            { url: '/favicon/favicon.svg', type: 'image/svg+xml' },
          ],
    apple: {
      url: '/favicon/apple-touch-icon.png',
      sizes: '180x180',
      type: 'image/png',
    },
    shortcut: { url: isStagingEnvironment ? stagingFavicon : '/favicon.ico' },
    other: [
      {
        rel: 'manifest',
        url: '/site.webmanifest',
      },
      ...(isStagingEnvironment
        ? []
        : [
            {
              rel: 'icon',
              type: 'image/png',
              sizes: '192x192',
              url: '/favicon/android-chrome-192x192.png',
            },
            {
              rel: 'icon',
              type: 'image/png',
              sizes: '512x512',
              url: '/favicon/android-chrome-512x512.png',
            },
          ]),
    ],
  },
  itunes: smartAppBannerItunes(),
  other: {
    _foundr: 'e63f9874cd5c7caaf51e42c7309aee22',
  },
};

export const viewport: Viewport = {
  themeColor: '#617A91',
  width: 'device-width',
  initialScale: 1,
};

/**
 * Root layout component
 * This is a server component that wraps the entire application
 */
export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const browserSessions: 'uts' | 'nextauth' = (await servesUtsBrowserSignIn(
    (await headers()).get('cookie')
  ))
    ? 'uts'
    : 'nextauth';
  return (
    <html
      suppressHydrationWarning
      lang="en"
      className={`${inter.variable} ${mono.variable} ${jetbrainsMono.variable} font-sans antialiased`}
    >
      <head />
      <body>
        {isStagingEnvironment ? <StagingEnvironmentBanner /> : null}
        <Providers
          stepUpEnabled={isAdminStepUpEnabled()}
          browserSessions={browserSessions}
        >
          <DataLayerProvider />
          <ImpactIdentify />
          <PostHogProvider>{children}</PostHogProvider>
        </Providers>

        {process.env.NEXT_PUBLIC_GTM_ID && (
          <Script
            id="google-tag-manager"
            src="/api/marketing-tags/gtm"
            strategy="afterInteractive"
          />
        )}

        {process.env.NEXT_PUBLIC_IMPACT_UTT_ID && (
          <Script id="impact-utt" src="/api/marketing-tags/impact" strategy="beforeInteractive" />
        )}
      </body>
    </html>
  );
}
