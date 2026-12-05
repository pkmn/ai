import * as esbuild from 'esbuild';

import * as util from '../static/util';

// Bundles a browser entrypoint under `static/ui/` once at module load into a minified IIFE string
// safe for inline `<script>` embedding. Injects `static/dom.ts` so shared `.tsx` UI components
// compile with the exact same `h`/`Fragment` runtime in both Node SSR and the browser.
export function bundleClient(entryName: string): string {
  const result = esbuild.buildSync({
    entryPoints: [util.root('static', 'ui', `${entryName}.ts`)],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['es2021'],
    minify: true,
    write: false,
    jsx: 'transform',
    jsxFactory: 'h',
    jsxFragment: 'Fragment',
    inject: [util.root('static', 'dom.ts')],
  });
  const code = result.outputFiles[0]?.text ?? '';
  return code
    .replace(/<\/script/gi, '<\\/script')
    .replace(/<!--/g, '<\\!--');
}
