import path from 'node:path';
import type { NextConfig } from 'next';

// The api origin. Read when the config is evaluated, which for `next build`
// is build time: the Docker image and Vercel must set it before building.
const apiUrl = process.env.API_URL ?? 'http://localhost:4000';
const repoRoot = path.resolve(import.meta.dirname, '../..');

const nextConfig: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: repoRoot,
  turbopack: { root: repoRoot },
  transpilePackages: ['@docchat/shared'],
  poweredByHeader: false,
  // The browser only talks to the web origin. /api/* is proxied to the api
  // service, so the session cookie stays first-party and no CORS is needed.
  rewrites: () => Promise.resolve([{ source: '/api/:path*', destination: `${apiUrl}/:path*` }]),
};

export default nextConfig;
