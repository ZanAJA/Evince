// Transpile + minify the JSX source into the evince.js bundle that Evince.html
// loads. React / ReactDOM are provided as UMD globals by the page, so we only
// need JSX transform + minify here — no bundling of node_modules.
//
//   npm run build         one-shot build
//   npm run build -- -w   rebuild on change (watch)
import { build, context } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const options = {
  entryPoints: [resolve(root, 'evince.src.jsx')],
  outfile: resolve(root, 'evince.js'),
  bundle: false,
  // Minify whitespace + syntax but keep identifier names. The repo's smoke
  // check and debuggability rely on names like `function App` surviving.
  minifyWhitespace: true,
  minifySyntax: true,
  minifyIdentifiers: false,
  format: 'iife',
  target: ['es2019'],
  loader: { '.jsx': 'jsx' },
  jsxFactory: 'React.createElement',
  jsxFragment: 'React.Fragment',
  logLevel: 'info',
};

const watch = process.argv.includes('-w') || process.argv.includes('--watch');

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
  console.log('watching evince.src.jsx for changes...');
} else {
  await build(options);
  console.log('built evince.js');
}
