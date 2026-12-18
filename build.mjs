import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, 'dist');
fs.mkdirSync(DIST, { recursive: true });

const uiBundle = await esbuild.build({
  entryPoints: [path.join(__dirname, 'public', 'mcp-entry.js')],
  bundle: true,
  write: false,
  format: 'iife',
  target: ['es2022'],
  minify: true,
  plugins: [
    {
      name: 'web-root-paths',
      setup(build) {
        build.onResolve({ filter: /^\/vendor\/marked\.esm\.js$/ }, () => ({
          path: path.join(__dirname, 'node_modules', 'marked', 'lib', 'marked.esm.js'),
        }));
        build.onResolve({ filter: /^\/core\.js$/ }, () => ({
          path: path.join(__dirname, 'public', 'core.js'),
        }));
      },
    },
  ],
});

const js = uiBundle.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const css = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8').replace(/<\/style>/gi, '<\\/style>');
const htmlTemplate = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');

const html = htmlTemplate
  .replace('<link rel="stylesheet" href="/style.css" />', () => `<style>${css}</style>`)
  .replace('<script type="module" src="/web-entry.js"></script>', () => `<script>${js}</script>`);

if (!html.includes('<style>') || !html.includes('<script>')) {
  throw new Error('Failed to inline CSS/JS into app.html');
}

const htmlOut = path.join(DIST, 'app.html');
fs.writeFileSync(htmlOut, html);

const serverOut = path.join(DIST, 'mcp-server.cjs');
await esbuild.build({
  entryPoints: [path.join(__dirname, 'mcp-server.mjs')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: ['node18'],
  outfile: serverOut,
  minify: false,
});

const kb = (p) => `${(fs.statSync(p).size / 1024).toFixed(1)} KB`;
console.log(`Built ${htmlOut} (${kb(htmlOut)})`);
console.log(`Built ${serverOut} (${kb(serverOut)})`);
