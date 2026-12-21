import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import * as util from '../static/util';

import {bundleInlineFile} from './bundle';

const VIEWER_STYLE = fs.readFileSync(util.root('static', 'style', 'viewer.css'), 'utf8');
const RANDBATS_DIR = util.root('static', 'randbats');
const RANDBATS_FILES = fs.existsSync(RANDBATS_DIR)
  ? fs.readdirSync(RANDBATS_DIR).filter(f => f.endsWith('.json')).sort()
  : [];
const RANDBATS_FORMATS = RANDBATS_FILES.map(f => f.slice(0, -'.json'.length));

const VIEWER_SCRIPT = bundleInlineFile(util.root('static', 'ui', 'viewer.ts'));

const VIEWER_SCRIPT_HASH =
  `'sha256-${crypto.createHash('sha256').update(VIEWER_SCRIPT, 'utf8').digest('base64')}'`;

// Delivered via `<meta>` so every build pins the exact inline `VIEWER_SCRIPT` digest without
// coupling `config/nginx.conf` reloads to viewer edits or tripping WebKit's opaque-origin `'self'`
// block inside `sandbox="allow-scripts"`. Frame-level directives (`sandbox`, `frame-ancestors`)
// live in `config/nginx.conf` because browsers reject them in `<meta>`.
export const META_CSP = [
  "default-src 'none'",
  `script-src ${VIEWER_SCRIPT_HASH} ${util.SHOWDOWN_ORIGIN}`,
  `style-src 'unsafe-inline' ${util.SHOWDOWN_ORIGIN}`,
  `img-src ${util.SHOWDOWN_ORIGIN} data:`,
  `media-src ${util.SHOWDOWN_ORIGIN}`,
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export function renderPage(publicDir: string) {
  const viewerDoc = (
    <html lang='en'>
      <head>
        <meta charset='utf-8' />
        <meta name='viewport' content='width=device-width, initial-scale=1' />
        <meta name='robots' content='noindex' />
        <meta http-equiv='Content-Security-Policy' content={META_CSP} />
        <link rel='preconnect' href={util.SHOWDOWN_ORIGIN} />
        <title>Battle Viewer | pkmn.ai</title>
        <style id='viewer-style'>{VIEWER_STYLE}</style>
      </head>
      <body data-randbats={JSON.stringify(RANDBATS_FORMATS)}>
        <div className='arena-stage' id='stage'>
          <div className='battle' id='battle' />
          <button className='arena-start' id='start' type='button' hidden={true}>
            <svg viewBox='0 0 24 24' aria-hidden='true'>
              <path d='M7 5l12 7-12 7z' />
            </svg>
            Play replay
          </button>
          <p className='arena-status' id='status' role='status'>Loading battle viewer…</p>
        </div>

        <div className='arena-controls' id='controls' role='toolbar' aria-label='Playback controls'>
          <div className='arena-group'>
            <button
              type='button'
              className='arena-btn'
              data-action='start'
              aria-label='First turn'
              title='First turn'
              disabled={true}
            >
              <svg viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M5.5 6H8v12H5.5zM18.5 6L9 12l9.5 6z' />
              </svg>
            </button>
            <button
              type='button'
              className='arena-btn'
              data-action='previous'
              aria-label='Previous turn'
              title='Previous turn'
              disabled={true}
            >
              <svg viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M16 6L6.5 12l9.5 6z' />
              </svg>
            </button>
            <button
              type='button'
              className='arena-btn'
              data-action='toggle'
              id='toggle'
              aria-label='Play'
              title='Play'
              data-playing='false'
              disabled={true}
            >
              <svg className='icon-play' viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M7 5l12 7-12 7z' />
              </svg>
              <svg className='icon-pause' viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M6.5 5H10v14H6.5zm7.5 0h3.5v14H14z' />
              </svg>
            </button>
            <button
              type='button'
              className='arena-btn'
              data-action='next'
              aria-label='Next turn'
              title='Next turn'
              disabled={true}
            >
              <svg viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M8 6l9.5 6L8 18z' />
              </svg>
            </button>
            <button
              type='button'
              className='arena-btn'
              data-action='end'
              aria-label='Jump to end'
              title='Jump to end'
              disabled={true}
            >
              <svg viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M5.5 6L15 12l-9.5 6zM16 6h2.5v12H16z' />
              </svg>
            </button>
          </div>

          <p className='arena-turn' id='turn' />
          <span className='arena-live' id='live' hidden={true}>{'\u25cf'} LIVE</span>

          <div className='arena-group arena-end'>
            <button
              type='button'
              className='arena-btn'
              data-action='switch'
              aria-label='Switch viewpoint'
              title='Switch viewpoint'
              disabled={true}
            >
              <svg viewBox='0 0 24 24' aria-hidden='true'>
                <path
                  className='stroke'
                  d='M4 7.5h15M15.5 4L19 7.5 15.5 11M20 16.5H5M8.5 13L5 16.5 8.5 20'
                />
              </svg>
            </button>
            <span className='arena-speed'>
              <select id='speed' aria-label='Playback speed' disabled={true}>
                <option value='slow'>Slow</option>
                <option value='normal' selected={true}>Normal</option>
                <option value='fast'>Fast</option>
                <option value='hyperfast'>Hyperfast</option>
              </select>
              <svg viewBox='0 0 24 24' aria-hidden='true'>
                <path className='stroke' d='M6.5 9.5L12 15l5.5-5.5' />
              </svg>
            </span>
            <button
              type='button'
              className='arena-btn'
              data-action='sound'
              id='sound'
              aria-label='Sound'
              aria-pressed='false'
              title='Sound is off'
              disabled={true}
            >
              <svg className='icon-muted' viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M4 9.5v5h3.5L12 19V5L7.5 9.5z' />
                <path className='stroke' d='M15.5 9.5l5 5m0-5l-5 5' />
              </svg>
              <svg className='icon-sound' viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M4 9.5v5h3.5L12 19V5L7.5 9.5z' />
                <path
                  className='stroke'
                  d='M15 9a4.2 4.2 0 0 1 0 6m2.6-8.6a8 8 0 0 1 0 11.2'
                />
              </svg>
            </button>
          </div>
        </div>

        <div className='battle-log' id='log' aria-label='Battle log' />

        <script>{VIEWER_SCRIPT}</script>
      </body>
    </html>
  );
  util.writeFileAtomic(
    path.join(publicDir, 'arena', 'viewer', 'index.html'),
    `<!doctype html>\n${String(viewerDoc)}`
  );
  const randbatsOutDir = path.join(publicDir, 'arena', 'viewer', 'randbats');
  fs.mkdirSync(randbatsOutDir, {recursive: true});
  const keep = new Set(RANDBATS_FILES);
  for (const entry of fs.readdirSync(randbatsOutDir)) {
    if (!keep.has(entry)) fs.unlinkSync(path.join(randbatsOutDir, entry));
  }
  for (const file of RANDBATS_FILES) {
    util.copyFileAtomic(path.join(RANDBATS_DIR, file), path.join(randbatsOutDir, file));
  }
}
