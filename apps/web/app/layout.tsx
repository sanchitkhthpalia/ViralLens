import type { Metadata } from 'next';
import { Inter, Source_Serif_4 } from 'next/font/google';
import type { ReactNode } from 'react';
import { SessionProvider } from '../components/session';
import { WakeGate } from '../components/wake-gate';
import './globals.css';

// Downloaded at build time and served from this origin: no font requests
// to third parties at runtime.
const inter = Inter({ subsets: ['latin'], variable: '--font-inter', display: 'swap' });
const sourceSerif = Source_Serif_4({
  subsets: ['latin'],
  variable: '--font-source-serif',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'DocChat',
  description: 'Ask questions about your own documents and get answers with citations.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${inter.variable} ${sourceSerif.variable}`}>
      <body>
        <WakeGate>
          <SessionProvider>{children}</SessionProvider>
        </WakeGate>
      </body>
    </html>
  );
}
