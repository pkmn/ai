import * as fs from 'fs';

import * as util from '../static/util';
import {buildScenarios} from '../tools/shots';

describe('docs/TESTING.md shot scenario counts', () => {
  const doc = fs.readFileSync(util.root('docs', 'TESTING.md'), 'utf8');
  const scenarios = buildScenarios('deadbeef');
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
