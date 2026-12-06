import * as esbuild from 'esbuild';

import * as util from '../static/util';

// Bundles a browser entrypoint under `static/ui/` once per process into a minified IIFE string
// safe for inline `<script>` embedding. Injects `static/dom.ts` so shared `.tsx` UI components
// compile with the exact same `h`/`Fragment` runtime in both Node SSR and the browser.
const BUNDLES = new Map<string, string>();

export function escapeInlineScript(code: string): string {
  return code
    .replace(/<\/script/gi, '<\\/script')
    .replace(/<!--/g, '<\\!--');
}

export function bundleClient(entryName: string): string {
  const existing = BUNDLES.get(entryName);
  if (existing !== undefined) return existing;
  const result = esbuild.buildSync({
    absWorkingDir: util.ROOT,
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
  const bundled = escapeInlineScript(result.outputFiles[0]?.text ?? '');
  BUNDLES.set(entryName, bundled);
  return bundled;
}
