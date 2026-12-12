import path from 'node:path';
import type { NextConfig } from 'next';

// The api origin. Read when the config is evaluated, which for `next build`
// is build time: the Docker image and Vercel must set it before building.
const apiUrl = process.env.API_URL ?? 'http://localhost:4000';
const repoRoot = path.resolve(import.meta.dirname, '../..');
// The self-hosted Next server buffers proxied request bodies and cuts them
// off at 10 MB by default, which a multipart upload of a file just under the
// api's limit already exceeds. Allow the api's file limit plus 1 MB of
// multipart overhead, so the api is the one that rejects large files, with a
// message the UI can show. Also read at build time.
const maxFileSizeMb = Number(process.env.MAX_FILE_SIZE_MB ?? '10');

const nextConfig: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: repoRoot,
  turbopack: {
    root: repoRoot,
    // pdf.js's modern build calls APIs that only the newest browsers have
    // (Uint8Array.prototype.toHex, Map.prototype.getOrInsertComputed), so
    // opening a citation crashed the page in Chrome 134. The legacy build
    // supports Chrome 125+ and Safari 18; these are react-pdf's documented
    // aliases. The worker path in components/chat/pdf-view.tsx matches.
    resolveAlias: {
      'pdfjs-dist': 'pdfjs-dist/legacy/build/pdf.mjs',
      'pdfjs-dist/web/pdf_viewer.mjs': 'pdfjs-dist/legacy/web/pdf_viewer.mjs',
    },
  },
  transpilePackages: ['@docchat/shared'],
  poweredByHeader: false,
  experimental: {
    proxyClientMaxBodySize: `${maxFileSizeMb + 1}mb`,
  },
  // The browser only talks to the web origin. /api/* is proxied to the api
  // service, so the session cookie stays first-party and no CORS is needed.
  rewrites: () => Promise.resolve([{ source: '/api/:path*', destination: `${apiUrl}/:path*` }]),
};

export default nextConfig;
