import {execFileSync} from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';

import * as auth from '../server/auth';

export interface LoopbackServerHandle {
  server: http.Server;
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startLoopbackServer(
  handler: http.RequestListener
): Promise<LoopbackServerHandle> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address() as net.AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    server.closeAllConnections();
    if (server.listening) {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  };
  return {server, baseUrl, close};
}

export function extractCookieMap(res: Response): Record<string, string> {
  const getSetCookie = (res.headers as unknown as {getSetCookie?: () => string[]}).getSetCookie;
  const rawCookies = getSetCookie
    ? getSetCookie.call(res.headers)
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : []);
  const out: Record<string, string> = {};
  for (const raw of rawCookies) {
    const first = raw.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      out[first.slice(0, eq).trim()] = decodeURIComponent(first.slice(eq + 1).trim());
    }
  }
  return out;
}

export function mintSessionCookie(secret: string, session: auth.Session): string {
  return `${auth.SESSION_COOKIE}=${encodeURIComponent(auth.signToken(session, secret))}`;
}

export function createTemplateWikiRepo(
  dir: string,
  indexContent = '# Home\n',
  commitMessage = 'Init'
): void {
  fs.mkdirSync(dir, {recursive: true});
  const gitEnv = {...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'};
  execFileSync('git', ['init', '--template=', '-b', 'main'], {cwd: dir, env: gitEnv});
  execFileSync('git', ['config', 'user.name', 'test'], {cwd: dir, env: gitEnv});
  execFileSync('git', ['config', 'user.email', 'test@pkmn.ai'], {cwd: dir, env: gitEnv});
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], {cwd: dir, env: gitEnv});
  execFileSync('git', ['config', 'gc.auto', '0'], {cwd: dir, env: gitEnv});
  execFileSync('git', ['config', 'maintenance.auto', 'false'], {cwd: dir, env: gitEnv});
  fs.writeFileSync(path.join(dir, 'index.dj'), indexContent);
  execFileSync('git', ['add', 'index.dj'], {cwd: dir, env: gitEnv});
  execFileSync('git', ['commit', '-m', commitMessage], {cwd: dir, env: gitEnv});
}
