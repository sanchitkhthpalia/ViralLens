// Bundles a Node service for production.
// Usage: node scripts/build-node.mjs name=path/to/entry.ts [name=...]
// Workspace packages (@docchat/*) are bundled in, because they export
// TypeScript source. npm packages stay external and load from node_modules,
// so native modules (onnxruntime, later) keep working.
import process from 'node:process';
import { build } from 'esbuild';

const entryPoints = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [name, path] = arg.split('=');
    if (!name || !path) {
      throw new Error(`Expected name=path, got "${arg}"`);
    }
    return [name, path];
  }),
);

const externalNpmPackages = {
  name: 'external-npm-packages',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.path.startsWith('@docchat/')) {
        return undefined;
      }
      return { path: args.path, external: true };
    });
  },
};

await build({
  entryPoints,
  outdir: 'dist',
  bundle: true,
  // Separate chunks keep dynamic imports lazy (the in-process worker).
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  logLevel: 'info',
  plugins: [externalNpmPackages],
});
