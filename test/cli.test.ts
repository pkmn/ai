import * as cli from '../tools/cli';

describe('tools/cli', () => {
  test('parseLongFlags preserves negative decimal positionals when enabled', () => {
    const parsed = cli.parseLongFlags(['-3.5', '-10', '--flag'], {
      booleanFlags: ['flag'],
      allowNegativePositionals: true,
    });
    expect(parsed.positional).toEqual(['-3.5', '-10']);
    expect(parsed.flags.get('flag')).toBe('true');
  });

  test('parseLongFlags supports inline boolean true/false values', () => {
    const parsed = cli.parseLongFlags(['--a=true', '--b=true', '--b=false'], {
      booleanFlags: ['a', 'b'],
    });
    expect(parsed.flags.get('a')).toBe('true');
    expect(parsed.flags.has('b')).toBe(false);
  });

  test('parseLongFlags rejects unknown flags', () => {
    expect(() => cli.parseLongFlags(['--nope'], {booleanFlags: ['ok']})).toThrow(
      'Unknown flag "--nope"'
    );
  });

  test('parseLongFlags rejects empty string values when rejectEmptyValue is set', () => {
    expect(
      () => cli.parseLongFlags(['--count='], {valueFlags: ['count'], rejectEmptyValue: true})
    ).toThrow('Missing value for --count');
  });

  test('parseIntFlag rejects empty or whitespace-only strings', () => {
    expect(() => cli.parseIntFlag('', 'limit', {min: 0})).toThrow('Invalid --limit value:');
    expect(() => cli.parseIntFlag('   ', 'limit', {min: 0})).toThrow('Invalid --limit value:');
  });

  test('parseIntFlag enforces integer bounds', () => {
    expect(cli.parseIntFlag('42', 'limit', {min: 1, max: 100})).toBe(42);
    expect(cli.parseIntFlag(undefined, 'limit', {fallback: 10})).toBe(10);
    expect(() => cli.parseIntFlag('3.5', 'limit')).toThrow('Invalid --limit value: 3.5');
    expect(() => cli.parseIntFlag('0', 'limit', {min: 1})).toThrow('Invalid --limit value: 0');
  });

  test('parseNumberFlag rejects empty or whitespace-only strings', () => {
    expect(() => cli.parseNumberFlag('', 'ratio', {min: 0})).toThrow('Invalid --ratio value:');
    expect(() => cli.parseNumberFlag('   ', 'ratio', {min: 0})).toThrow('Invalid --ratio value:');
  });

  test('parseNumberFlag parses finite numbers within bounds', () => {
    expect(cli.parseNumberFlag('-3.5', 'delta', {min: -10, max: 10})).toBe(-3.5);
    expect(cli.parseNumberFlag(undefined, 'delta', {fallback: 1.25})).toBe(1.25);
    expect(() => cli.parseNumberFlag('Infinity', 'delta')).toThrow(
      'Invalid --delta value: Infinity'
    );
  });
});
