import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import * as esbuild from 'esbuild';

import * as util from '../static/util';

export interface ClientAssetManifest {
  files: Record<string, string>;
  inline: {
    earlyTheme: string;
    chrome: string;
  };
}

const INLINE_ENTRIES = new Set(['client-early-theme', 'client-chrome']);
const ASSET_RETAIN_MILLIS = 14 * 86_400 * 1000;
const BUNDLES = new Map<string, string>();
const manifestCache = new Map<string, {mtimeMs: number; manifest: ClientAssetManifest}>();

export function escapeInlineScript(code: string): string {
  return code
    .replace(/<\/script/gi, '<\\/script')
    .replace(/<!--/g, '<\\!--');
}

function compileEntryPath(entryPath: string): string {
  const result = esbuild.buildSync({
    absWorkingDir: util.ROOT,
    entryPoints: [entryPath],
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
  return result.outputFiles[0]?.text ?? '';
}

function compileClientEntry(entryName: string): string {
  return compileEntryPath(util.root('static', 'ui', `${entryName}.ts`));
}

export function bundleInlineFile(entryPath: string): string {
  const existing = BUNDLES.get(entryPath);
  if (existing !== undefined) return existing;
  const bundled = escapeInlineScript(compileEntryPath(entryPath));
  BUNDLES.set(entryPath, bundled);
  return bundled;
}

export function bundleClient(entryName: string): string {
  const existing = BUNDLES.get(entryName);
  if (existing !== undefined) return existing;
  const bundled = escapeInlineScript(compileClientEntry(entryName));
  BUNDLES.set(entryName, bundled);
  return bundled;
}

export function buildClientAssets(
  publicDir = util.root('public'),
  nowMillis = Date.now()
): ClientAssetManifest {
  const uiDir = util.root('static', 'ui');
  const assetsDir = path.join(publicDir, 'assets');
  fs.mkdirSync(assetsDir, {recursive: true});

  const entries = fs.readdirSync(uiDir)
    .filter(f => f.startsWith('client-') && f.endsWith('.ts'))
    .map(f => f.slice(0, -'.ts'.length))
    .sort();

  const files: Record<string, string> = {};
  const keepFiles = new Set<string>(['manifest.json']);
  let earlyTheme = '';
  let chrome = '';
  const nowDate = new Date(nowMillis);

  for (const entry of entries) {
    const code = compileClientEntry(entry);
    if (entry === 'client-early-theme') {
      earlyTheme = escapeInlineScript(code);
      continue;
    }
    if (entry === 'client-chrome') {
      chrome = escapeInlineScript(code);
      continue;
    }
    if (INLINE_ENTRIES.has(entry)) continue;
    const hash = crypto.createHash('sha256').update(code).digest('hex').slice(0, 8);
    const fileName = `${entry}.${hash}.js`;
    const filePath = path.join(assetsDir, fileName);
    if (!fs.existsSync(filePath)) {
      util.writeFileAtomic(filePath, code);
    } else {
      fs.utimesSync(filePath, nowDate, nowDate);
    }
    keepFiles.add(fileName);
    files[entry] = `/assets/${fileName}`;
  }

  const cutoffMillis = nowMillis - ASSET_RETAIN_MILLIS;
  for (const existing of fs.readdirSync(assetsDir)) {
    if (keepFiles.has(existing)) continue;
    const fullPath = path.join(assetsDir, existing);
    if (/^client-[a-z0-9-]+\.[0-9a-f]{8}\.js$/.test(existing)) {
      try {
        if (fs.statSync(fullPath).mtimeMs >= cutoffMillis) continue;
      } catch {}
    }
    fs.rmSync(fullPath, {force: true});
  }

  const manifest: ClientAssetManifest = {
    files,
    inline: {earlyTheme, chrome},
  };
  util.writeFileAtomic(
    path.join(assetsDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`
  );
  return manifest;
}

function loadManifest(publicDir: string): ClientAssetManifest | undefined {
  const manifestPath = path.join(publicDir, 'assets', 'manifest.json');
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(manifestPath).mtimeMs;
  } catch {
    return undefined;
  }
  const cached = manifestCache.get(manifestPath);
  if (cached?.mtimeMs === mtimeMs) return cached.manifest;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ClientAssetManifest;
    manifestCache.set(manifestPath, {mtimeMs, manifest});
    return manifest;
  } catch {
    return undefined;
  }
}

export function getInlineChromeScripts(
  publicDir = util.root('public')
): {earlyTheme: string; chrome: string} {
  const manifest = loadManifest(publicDir);
  if (manifest?.inline?.earlyTheme && manifest.inline.chrome) {
    return manifest.inline;
  }
  return {
    earlyTheme: bundleClient('client-early-theme'),
    chrome: bundleClient('client-chrome'),
  };
}

export function renderClientScript(
  entryName: string,
  publicDir = util.root('public')
): util.Html {
  const href = loadManifest(publicDir)?.files[entryName];
  if (href) {
    return util.raw(`<script defer src="${util.escapeHtml(href)}"></script>`);
  }
  return util.raw(`<script>${bundleClient(entryName)}</script>`);
}
