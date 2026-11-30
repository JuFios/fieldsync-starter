import type { Metadata, Viewport } from 'next';
import { Inter } from 'next/font/google';
import type { ReactNode } from 'react';
import { Providers } from './_session/providers';
import './globals.css';

// Downloaded at build time and served with the app's own files (Next.js "Font Optimization"): the
// browser asks nothing of Google, and the service worker keeps the font for offline use.
const inter = Inter({ subsets: ['latin'], display: 'swap', variable: '--font-inter' });

export const metadata: Metadata = {
  title: 'FieldSync',
  description: 'Field service tickets that work offline.',
  // A file of `public/` under a fixed URL, so the service worker can precache it (next.config.mjs); the
  // `app/icon` file convention adds a build hash to the URL, which a precached copy would not match.
  icons: { icon: { url: '/icon.svg', type: 'image/svg+xml' } },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#fafafa',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={inter.variable}>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
