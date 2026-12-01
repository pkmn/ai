import * as fs from 'fs';

import {describe, expect, test} from 'vitest';

import {root} from '../static/util';

describe('backups and verification', () => {
  test('systemd backup timer and service enforce schedule and inline verification', () => {
    const timer = fs.readFileSync(root('config', 'pkmn.ai-backup.timer'), 'utf8');
    const service = fs.readFileSync(root('config', 'pkmn.ai-backup.service'), 'utf8');

    expect(timer).toContain('OnCalendar=*-*-* 09:50:00 UTC');
    expect(service).toContain('/var/lib/pkmn/backups/.arena-$ts.sqlite');
    expect(service).toContain('PRAGMA quick_check;');
    expect(service).toContain('zstd -q -t "$tmp_zst"');
    expect(service).toContain('mv -f "$tmp_zst" "/var/lib/pkmn/backups/arena-$ts.sqlite.zst"');
    expect(service).toContain('-maxdepth 1 -name "arena-*.sqlite.zst" -mtime +30 -delete');
  });
});
