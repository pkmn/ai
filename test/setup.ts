import {format} from 'util';

const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;
type ConsoleMethod = (typeof METHODS)[number];

const ORIGINALS: Record<ConsoleMethod, (...args: unknown[]) => void> = {
  log: console.log,
  info: console.info,
  warn: console.warn,
  error: console.error,
  debug: console.debug,
};

let unexpected: string[] = [];

export function silenceConsole(...methods: ConsoleMethod[]): void {
  for (const method of methods) {
    console[method] = () => undefined;
  }
}

beforeEach(() => {
  unexpected = [];
  for (const method of METHODS) {
    console[method] = (...args: unknown[]) => {
      unexpected.push(`console.${method}(${format(...args)})`);
    };
  }
});

afterEach(() => {
  for (const method of METHODS) {
    console[method] = ORIGINALS[method];
  }
  if (unexpected.length > 0) {
    const messages = unexpected;
    unexpected = [];
    throw new Error(`Unexpected console output in test:\n  ${messages.join('\n  ')}`);
  }
});
