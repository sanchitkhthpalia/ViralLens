import type { Metadata } from 'next';
import { Geist, Geist_Mono, Instrument_Serif } from 'next/font/google';
import type { ReactNode } from 'react';
import { SessionProvider } from '../components/session';
import { WakeGate } from '../components/wake-gate';
import './globals.css';

// Downloaded at build time and served from this origin: no font requests
// to third parties at runtime.
const geist = Geist({ subsets: ['latin'], variable: '--font-geist', display: 'swap' });
const geistMono = Geist_Mono({
  subsets: ['latin'],
  variable: '--font-geist-mono',
  display: 'swap',
});
const instrument = Instrument_Serif({
  subsets: ['latin'],
  weight: '400',
  variable: '--font-instrument',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'DocChat',
  description: 'Ask questions about your own documents and get answers with citations.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${geist.variable} ${geistMono.variable} ${instrument.variable}`}>
      <body>
        <WakeGate>
          <SessionProvider>{children}</SessionProvider>
        </WakeGate>
      </body>
    </html>
  );
}
