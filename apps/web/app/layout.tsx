import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { Providers } from './providers';

export const metadata: Metadata = {
  title: 'FieldSync',
  description: 'Field service tickets that work offline.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: 0, background: '#f6f7f9' }}>
        <main style={{ maxWidth: 760, margin: '0 auto', padding: 16 }}>
          <Providers>{children}</Providers>
        </main>
      </body>
    </html>
  );
}
