import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as util from '../static/util';
import * as shots from '../tools/shots';

describe('docs/TESTING.md shot scenario counts', () => {
  const doc = fs.readFileSync(util.root('docs', 'TESTING.md'), 'utf8');
  const scenarios = shots.buildScenarios('deadbeef');
  const sectionCount = new Set(scenarios.map(s => s.section)).size;

  test('matches section count in docs/TESTING.md', () => {
    expect(doc).toContain(`list all ${sectionCount} sections`);
    expect(doc).toContain(`**${sectionCount} Atlas Sections (`);
  });

  test('matches total scenario count in docs/TESTING.md', () => {
    expect(doc).toContain(`${scenarios.length} scenario names`);
    expect(doc).toContain(`full ${scenarios.length}-state capture`);
    expect(doc).toContain(`(${scenarios.length} states):**`);
  });
});

describe('tools/shots utilities', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-shots-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });
  test('fetchExternalAsset serves cached assets from disk', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-shots-cache-'));
    try {
      const spriteFile = path.join(
        cacheDir,
        'www.smogon.com',
        'forums',
        'media',
        'minisprites',
        'pikachu.png'
      );
      fs.mkdirSync(path.dirname(spriteFile), {recursive: true});
      const expected = await shots.encodePng({
        width: 4,
        height: 4,
        data: Buffer.alloc(4 * 4 * 4, 255),
      });
      fs.writeFileSync(spriteFile, expected);

      const hit = await shots.fetchExternalAsset(
        new URL('https://www.smogon.com/forums/media/minisprites/pikachu.png'),
        cacheDir
      );
      expect(hit?.contentType).toBe('image/png');
      expect(hit?.body.equals(expected)).toBe(true);

      const blocked = await shots.fetchExternalAsset(
        new URL('https://example.com/forums/media/minisprites/pikachu.png'),
        cacheDir
      );
      expect(blocked).toBeUndefined();
    } finally {
      fs.rmSync(cacheDir, {recursive: true, force: true});
    }
  });

  test('fetchExternalAsset rejects captive-portal HTML responses without caching', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-shots-captive-'));
    const origFetch = globalThis.fetch;
    shots.resetExternalAssetCache();
    try {
      globalThis.fetch = () => Promise.resolve(
        new Response('<!doctype html><html><body>Inflight Portal</body></html>', {
          status: 200,
          headers: {'content-type': 'text/html; charset=utf-8'},
        })
      );
      const res = await shots.fetchExternalAsset(
        new URL('https://play.pokemonshowdown.com/js/battle.js?a7'),
        cacheDir
      );
      expect(res).toBeUndefined();
      expect(
        fs.existsSync(path.join(cacheDir, 'play.pokemonshowdown.com', 'js', 'battle.js'))
      ).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      shots.resetExternalAssetCache();
      fs.rmSync(cacheDir, {recursive: true, force: true});
    }
  });

  test('fetchExternalAsset purges corrupted HTML files from disk cache', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-shots-poison-'));
    const origFetch = globalThis.fetch;
    shots.resetExternalAssetCache();
    try {
      const poisoned = path.join(cacheDir, 'play.pokemonshowdown.com', 'js', 'battle.js');
      fs.mkdirSync(path.dirname(poisoned), {recursive: true});
      fs.writeFileSync(poisoned, '<html>Captive Portal</html>', 'utf8');
      globalThis.fetch = () => Promise.reject(new TypeError('fetch failed'));

      const res = await shots.fetchExternalAsset(
        new URL('https://play.pokemonshowdown.com/js/battle.js'),
        cacheDir
      );
      expect(res).toBeUndefined();
      expect(fs.existsSync(poisoned)).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      shots.resetExternalAssetCache();
      fs.rmSync(cacheDir, {recursive: true, force: true});
    }
  });

  test('fetchExternalAsset short-circuits subsequent requests to unreachable hosts', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-shots-offline-'));
    const origFetch = globalThis.fetch;
    shots.resetExternalAssetCache();
    try {
      let calls = 0;
      globalThis.fetch = () => {
        calls++;
        return Promise.reject(new TypeError('fetch failed'));
      };
      await shots.fetchExternalAsset(
        new URL('https://www.smogon.com/forums/media/minisprites/tauros.png'),
        cacheDir
      );
      await shots.fetchExternalAsset(
        new URL('https://www.smogon.com/forums/media/minisprites/chansey.png'),
        cacheDir
      );
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
      shots.resetExternalAssetCache();
      fs.rmSync(cacheDir, {recursive: true, force: true});
    }
  });

  test('diffPngImages highlights modified pixels in red over a faded backdrop', () => {
    const baseData = Buffer.alloc(4 * 4 * 4, 200);
    const nextData = Buffer.from(baseData);
    nextData[0] = 10;
    nextData[1] = 20;
    nextData[2] = 30;
    nextData[3] = 255;

    const {image, count} = shots.diffPngImages(
      {width: 4, height: 4, data: baseData},
      {width: 4, height: 4, data: nextData}
    );
    expect(count).toBe(1);
    expect([image.data[0], image.data[1], image.data[2], image.data[3]]).toEqual([255, 0, 0, 255]);
  });

  const createModifiedShotPair = async (prefix: string) => {
    const beforeDir = path.join(tmpDir, `${prefix}-before`);
    const afterDir = path.join(tmpDir, `${prefix}-after`);
    const diffDir = path.join(tmpDir, `${prefix}-diff`);
    fs.mkdirSync(path.join(beforeDir, 'small', 'light'), {recursive: true});
    fs.mkdirSync(path.join(afterDir, 'small', 'light'), {recursive: true});

    const imgA = await shots.encodePng({width: 2, height: 2, data: Buffer.alloc(16, 120)});
    const dataB = Buffer.alloc(16, 120);
    dataB[0] = 250;
    const imgB = await shots.encodePng({width: 2, height: 2, data: dataB});

    fs.writeFileSync(path.join(beforeDir, 'small', 'light', 'home.png'), imgA);
    fs.writeFileSync(path.join(afterDir, 'small', 'light', 'home.png'), imgB);
    return {beforeDir, afterDir, diffDir};
  };

  test('compareShots returns structured pixel-diff metadata for modified images', async () => {
    const {beforeDir, afterDir, diffDir} = await createModifiedShotPair('shots-meta');
    const res = await shots.compareShots(beforeDir, afterDir, diffDir, 0);
    expect(res.same).toBe(false);
    expect(res.changes).toHaveLength(1);
    expect(res.changes[0]).toMatchObject({
      name: 'small/light/home.png',
      status: 'modified',
      pixels: 1,
      percent: 25,
    });
  });

  test('compareShots writes diff PNGs without emitting index.html inside diffDir', async () => {
    const {beforeDir, afterDir, diffDir} = await createModifiedShotPair('shots-files');
    await shots.compareShots(beforeDir, afterDir, diffDir, 0);
    expect(fs.existsSync(path.join(diffDir, 'small', 'light', 'home.png'))).toBe(true);
    expect(fs.existsSync(path.join(diffDir, 'index.html'))).toBe(false);
  });

  test('compareShots scopes sprite-animation tolerance strictly to viewer regions', async () => {
    const beforeDir = path.join(tmpDir, 'viewer-before');
    const afterDir = path.join(tmpDir, 'viewer-after');
    const diffDir = path.join(tmpDir, 'viewer-diff');
    fs.mkdirSync(path.join(beforeDir, 'desktop', 'light'), {recursive: true});
    fs.mkdirSync(path.join(afterDir, 'desktop', 'light'), {recursive: true});

    const width = 10;
    const height = 10;
    const slot = 'desktop/light/replay.png';
    const viewerRect = {x: 2, y: 2, width: 5, height: 4}; // 20 px viewer area
    const setPixel = (
      buf: Buffer,
      x: number,
      y: number,
      rgba: [number, number, number, number]
    ) => {
      const off = (y * width + x) * 4;
      buf[off] = rgba[0];
      buf[off + 1] = rgba[1];
      buf[off + 2] = rgba[2];
      buf[off + 3] = rgba[3];
    };

    const baseRaw = Buffer.alloc(width * height * 4, 120);
    for (let i = 3; i < baseRaw.length; i += 4) baseRaw[i] = 255;
    fs.writeFileSync(
      path.join(beforeDir, slot),
      await shots.encodePng({width, height, data: baseRaw})
    );
    fs.writeFileSync(
      path.join(beforeDir, 'regions.json'),
      JSON.stringify({[slot]: [viewerRect]})
    );

    // 1. Subpixel AA (<= 16 delta) + 3 moving sprite pixels (3/20 = 15% <= 25%) inside viewer pass.
    const spriteRaw = Buffer.from(baseRaw);
    setPixel(spriteRaw, 2, 2, [128, 120, 120, 255]);
    setPixel(spriteRaw, 3, 3, [250, 20, 20, 255]);
    setPixel(spriteRaw, 4, 3, [250, 20, 20, 255]);
    setPixel(spriteRaw, 5, 3, [250, 20, 20, 255]);
    fs.writeFileSync(
      path.join(afterDir, slot),
      await shots.encodePng({width, height, data: spriteRaw})
    );
    fs.writeFileSync(
      path.join(afterDir, 'regions.json'),
      JSON.stringify({[slot]: [viewerRect]})
    );

    const okRes = await shots.compareShots(beforeDir, afterDir, diffDir, 0);
    expect(okRes.same).toBe(true);
    expect(okRes.changes).toEqual([]);

    // 2. A single 1px change outside the viewer rect still fails strictly without viewer noise.
    const outsideRaw = Buffer.from(spriteRaw);
    setPixel(outsideRaw, 0, 0, [10, 10, 10, 255]);
    fs.writeFileSync(
      path.join(afterDir, slot),
      await shots.encodePng({width, height, data: outsideRaw})
    );

    const outRes = await shots.compareShots(beforeDir, afterDir, diffDir, 0);
    expect(outRes.same).toBe(false);
    expect(outRes.changes[0]).toMatchObject({name: slot, pixels: 1});

    // 3. Viewer rect geometry shift (e.g. layout pushed viewer down by 4px) fails strictly.
    fs.writeFileSync(
      path.join(afterDir, slot),
      await shots.encodePng({width, height, data: spriteRaw})
    );
    fs.writeFileSync(
      path.join(afterDir, 'regions.json'),
      JSON.stringify({[slot]: [{...viewerRect, y: viewerRect.y + 4}]})
    );
    const shiftRes = await shots.compareShots(beforeDir, afterDir, diffDir, 0);
    expect(shiftRes.same).toBe(false);
    expect(shiftRes.changes[0]?.pixels).toBe(4);

    // 4. Large change inside viewer (> 25%, e.g. 10/20 = 50% broken viewer/backdrop) fails.
    const brokenRaw = Buffer.from(baseRaw);
    for (let y = 2; y <= 3; y++) {
      for (let x = 2; x < 7; x++) {
        setPixel(brokenRaw, x, y, [255, 255, 255, 255]);
      }
    }
    fs.writeFileSync(
      path.join(afterDir, slot),
      await shots.encodePng({width, height, data: brokenRaw})
    );
    fs.writeFileSync(
      path.join(afterDir, 'regions.json'),
      JSON.stringify({[slot]: [viewerRect]})
    );
    const brokenRes = await shots.compareShots(beforeDir, afterDir, diffDir, 0);
    expect(brokenRes.same).toBe(false);
    expect(brokenRes.changes[0]?.pixels).toBe(10);
  });

  test('renderGalleryHtml covers all 7 Visual Atlas sections with unique state names', () => {
    const scenarios = shots.buildScenarios('deadbeef1234');
    expect(scenarios.length).toBeGreaterThanOrEqual(80);
    expect(shots.SECTIONS.map(s => s.title)).toEqual([
      'Static',
      'Projects',
      'Ladders',
      'Battles',
      'Tournaments',
      'Account',
      'Wiki',
    ]);
    const names = new Set(scenarios.map(s => s.name));
    expect(names.size).toBe(scenarios.length);
    for (const section of shots.SECTIONS) {
      expect(scenarios.some(s => s.section === section.id)).toBe(true);
      const titles = scenarios.filter(s => s.section === section.id).map(s => s.title);
      expect(new Set(titles).size).toBe(titles.length);
    }

    const gallery = shots.renderGalleryHtml(scenarios, {
      hasBaseline: true,
      changes: [
        {
          name: 'desktop/light/account-teams-invalid.png',
          note: '420 px (0.36%)',
          diffPath: '.shots/diff/desktop/light/account-teams-invalid.png',
          status: 'modified',
          pixels: 420,
          percent: 0.36,
        },
      ],
    });
    expect(gallery).toContain('pkmn.ai Visual Atlas');
    expect(gallery).toContain('id="atlas-data"');
    expect(gallery).toContain('All (');
    expect(gallery).not.toContain('search-input');
    expect(gallery).not.toContain('carousel-desc');
    expect(gallery).not.toContain('grid-item-desc');
    expect(gallery).toContain('data-vp="desktop" class="active"');
    expect(gallery).toContain('data-theme="light" class="active"');
    expect(gallery).toContain('data-compare="split"');
    expect(gallery).toContain('desktop/light/account-teams-invalid.png');
    expect(gallery).toContain('account-ineligible-smogon-banned');
  });

  test('filterScenarios returns all scenarios when given no filters', () => {
    const scenarios = shots.buildScenarios('deadbeef1234');
    expect(shots.filterScenarios(scenarios)).toHaveLength(scenarios.length);
    expect(shots.filterScenarios(scenarios, ['  ,  '])).toHaveLength(scenarios.length);
  });

  test('filterScenarios matches comma-separated section names', () => {
    const scenarios = shots.buildScenarios('deadbeef1234');
    const filtered = shots.filterScenarios(scenarios, ['ladders,tournaments']);
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.every(s => s.section === 'ladders' || s.section === 'tournaments')).toBe(true);
    expect(filtered.some(s => s.section === 'ladders')).toBe(true);
    expect(filtered.some(s => s.section === 'tournaments')).toBe(true);
  });

  test('filterScenarios matches repeatable filter entries case-insensitively', () => {
    const scenarios = shots.buildScenarios('deadbeef1234');
    const filtered = shots.filterScenarios(scenarios, ['HOME', 'account-teams-complete']);
    expect(filtered.map(s => s.name)).toEqual([
      'home',
      'home-signed-out',
      'home-theme-light',
      'home-theme-dark',
      'home-live-banner',
      'home-menu-open',
      'account-teams-complete',
    ]);
  });
});
