// Builds the static website into site/: bundles web/main.ts (Peng's own explain and reproduce
// code, for the browser) and fills the agent-loop logs from the README, so the two never drift.
import { build } from 'esbuild';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';

const readme = await readFile('README.md', 'utf8');
const block = (cmd) => {
  const start = readme.indexOf(`$ ${cmd}`);
  if (start < 0) throw new Error(`README has no log for: ${cmd}`);
  return readme.slice(start, readme.indexOf('\n```', start));
};
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

await mkdir('site', { recursive: true });
const html = (await readFile('web/index.html', 'utf8'))
  .replace('{{LOG_STOP}}', esc(block('peng agent --account C --sponsor challenge --task "run 3" --broadcast\n')))
  .replace('{{LOG_FALLBACK}}', esc(block('peng agent --account C --sponsor challenge --task "run 2" --broadcast --fallback auto')));
await writeFile('site/index.html', html);
await copyFile('web/style.css', 'site/style.css');
await build({
  entryPoints: ['web/main.ts'],
  bundle: true,
  minify: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile: 'site/app.js',
  external: ['node:*'],
  define: { 'process.env': '{}' },
  logLevel: 'warning',
});
console.log('Built site/ (index.html, style.css, app.js)');
