import * as http from 'http';
import * as net from 'net';

import polka from 'polka';

import {Database} from '../db';
import {Auth, SESSION_COOKIE, signToken} from '../server/auth';
import * as survey from '../server/survey';

const SECRET = 'survey-test-session-secret';

interface TestServer {
  db: Database;
  auth: Auth;
  baseUrl: string;
  now: number;
  close: () => Promise<void>;
}

const activeServers: TestServer[] = [];

async function startSurveyServer(opts?: {staffDiscordIds?: string[]}): Promise<TestServer> {
  const database = new Database(':memory:', {now: 1_760_000_000});
  database.syncLadders(undefined, 1_760_000_000);
  database.db.prepare("UPDATE ladders SET status = 'active'").run();
  database.syncProjectsFromYaml(
    [
      '- name: Magpie',
      '  active: 2026',
      '  arena:',
      '    owners:',
      '      open-cover: open-cover.10001',
      '- name: Foul Play',
      '  active: 2026',
      '  arena:',
      '    owners:',
      '      pmariglia: pmariglia.535629',
    ].join('\n'),
    undefined,
    1_760_000_000
  );
  database.linkDeveloperDiscord('open-cover', '100001', 'open_cover');
  database.syncDiscordMembers(
    [
      {id: '100001', username: 'open_cover'},
      {id: '100002', username: 'pmariglia'},
      {id: '100003', username: 'member_only'},
      {id: '513513270670262284', username: 'scheibo'},
    ],
    1_760_000_000
  );

  // Enter Magpie on RBY (`gen1ou20261109`) so RBY auto-locks to `Already Entered`.
  const magpie = database.getAgentBySlug('magpie')!;
  database.setAgentLadders(magpie.id, ['rby'], 1_760_000_000);
  const v1 = database.createSubmission({
    agentId: magpie.id,
    version: '1.0.0',
    package: 'bundle',
    url: 'https://example.com/magpie.tar.zst',
    sha256: 'a'.repeat(64),
    ladderIds: ['gen1ou20261109'],
    now: 1_760_000_010,
  });
  database.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_760_000_020});

  const authInstance = new Auth({
    db: database,
    config: {sessionSecret: SECRET},
  });
  const app = polka();
  authInstance.register(app);

  const handle: TestServer = {
    db: database,
    auth: authInstance,
    baseUrl: '',
    now: 1_760_000_100,
    close: async () => {},
  };

  survey.register(app, {
    db: database,
    auth: authInstance,
    staffDiscordIds: opts?.staffDiscordIds ?? ['513513270670262284'],
    now: () => handle.now,
  });

  const server = http.createServer((req, res) => {
    void (app.handler as http.RequestListener)(req, res);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;
  handle.baseUrl = `http://127.0.0.1:${addr.port}`;
  handle.close = async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    database.close();
  };
  activeServers.push(handle);
  return handle;
}

function makeCookie(payload: {
  github?: {id: number; login: string};
  discord?: {id: string; username: string};
}): string {
  const token = signToken(
    {...payload, exp: Math.floor(Date.now() / 1000) + 3600},
    SECRET
  );
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}`;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
});

describe('server/survey', () => {
  test('redirects /arena/survey and gates signed-out and non-guild visitors', async () => {
    const srv = await startSurveyServer();

    const redir = await fetch(`${srv.baseUrl}/arena/survey`, {redirect: 'manual'});
    expect(redir.status).toBe(301);
    expect(redir.headers.get('location')).toBe('/arena/survey/');

    const signedOutHtml = await fetch(`${srv.baseUrl}/arena/survey/`);
    expect(signedOutHtml.status).toBe(200);
    const outBody = await signedOutHtml.text();
    expect(outBody).toContain('/auth/discord?return_to=%2Farena%2Fsurvey%2F');
    expect(outBody).toContain('Sign in with Discord');
    expect(outBody).not.toContain('id="pane-results"');
    expect(outBody).not.toContain('id="pane-form"');

    const signedOutJson = await fetch(`${srv.baseUrl}/arena/survey.json`);
    expect(signedOutJson.status).toBe(401);

    const outsiderCookie = makeCookie({discord: {id: '999999', username: 'outsider'}});
    const forbiddenHtml = await fetch(`${srv.baseUrl}/arena/survey/`, {
      headers: {Cookie: outsiderCookie},
    });
    expect(forbiddenHtml.status).toBe(403);
    const forbiddenBody = await forbiddenHtml.text();
    expect(forbiddenBody).toContain('403');
    expect(forbiddenBody).not.toContain('not currently a member');

    const forbiddenJson = await fetch(`${srv.baseUrl}/arena/survey/index.json`, {
      headers: {Cookie: outsiderCookie},
    });
    expect(forbiddenJson.status).toBe(403);
  });

  test('auto-locks entered formats via Discord or GitHub cookie and supports edits', async () => {
    const srv = await startSurveyServer();

    // open_cover is linked via developers.discord_id -> Magpie (active on RBY).
    const openCoverCookie = makeCookie({discord: {id: '100001', username: 'open_cover'}});
    const pageRes = await fetch(`${srv.baseUrl}/arena/survey/`, {
      headers: {Cookie: openCoverCookie},
    });
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain('Already Entered');
    expect(html).toContain('(Magpie)');
    expect(html).toContain('href="/arena/ladders/rby/"');
    expect(html).not.toContain('id="pane-responses"');
    expect(html).not.toContain('Staff');

    // Submit with modifiers on locked RBY plus GSC interested and notes.
    const post1 = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {
        Cookie: openCoverCookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        picks: {
          rby: {level: 'none', mods: ['blitz', 'limited']}, // locked -> forced to 'entered'
          gsc: {level: 'interested', mods: ['limited']},
          bss: {level: 'none', mods: ['draft']}, // cleared because level is 'none'
        },
        notes: '  RBY Limited sounds great  ',
      }),
    });
    expect(post1.status).toBe(200);
    const data1 = await post1.json() as {
      ok: boolean;
      response: {
        picks: Record<string, {level: string; mods: string[]}>;
        notes: string;
        createdAt: number;
        updatedAt: number;
      };
      results: survey.ResultsSummary;
      responses?: unknown;
    };
    expect(data1.ok).toBe(true);
    expect(data1.responses).toBeUndefined();
    expect(data1.response.picks).toEqual({
      rby: {level: 'entered', mods: ['blitz', 'limited']},
      gsc: {level: 'interested', mods: ['limited']},
    });
    expect(data1.response.notes).toBe('RBY Limited sounds great');
    expect(data1.response.createdAt).toBe(1_760_000_100);
    expect(data1.results.respondentCount).toBe(1);
    const rbyAgg = data1.results.formats.find(f => f.id === 'rby')!;
    expect(rbyAgg).toMatchObject({
      entered: 1, support: 0, interested: 0, total: 1, blitz: 1, limited: 1,
    });

    // Edit response later: created_at preserved, updated_at advances.
    srv.now = 1_760_000_500;
    const post2 = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {
        Cookie: openCoverCookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        picks: {
          rby: {level: 'entered', mods: ['blitz']},
          gsc: {level: 'support', mods: []},
        },
        notes: 'Edited note',
      }),
    });
    expect(post2.status).toBe(200);
    const data2 = await post2.json() as {
      response: {createdAt: number; updatedAt: number; notes: string};
      results: survey.ResultsSummary;
    };
    expect(data2.response.createdAt).toBe(1_760_000_100);
    expect(data2.response.updatedAt).toBe(1_760_000_500);
    expect(data2.response.notes).toBe('Edited note');
    expect(data2.results.respondentCount).toBe(1);
    expect(data2.results.formats.find(f => f.id === 'gsc')).toMatchObject({
      support: 1,
      interested: 0,
      limited: 0,
    });

    // GitHub fallback: pmariglia has no linked discord_id in DB, but cookie carries GH login.
    const foulPlay = srv.db.getAgentBySlug('foul-play')!;
    srv.db.setAgentLadders(foulPlay.id, ['sv'], 1_760_000_000);
    const fpv = srv.db.createSubmission({
      agentId: foulPlay.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://example.com/fp.tar.zst',
      sha256: 'b'.repeat(64),
      ladderIds: ['gen9ou20261109'],
      now: 1_760_000_030,
    });
    srv.db.applySubmissionStatus({versionId: fpv.id, smokeStatus: 'passed', now: 1_760_000_040});

    const ghFallbackCookie = makeCookie({
      github: {id: 2, login: 'pmariglia'},
      discord: {id: '100002', username: 'pmariglia'},
    });
    const fpJsonRes = await fetch(`${srv.baseUrl}/arena/survey.json`, {
      headers: {Cookie: ghFallbackCookie},
    });
    expect(fpJsonRes.status).toBe(200);
    const fpJson = await fpJsonRes.json() as {
      project?: {slug: string; name: string};
      enteredFormats: string[];
      responses?: unknown;
    };
    expect(fpJson.project).toEqual({slug: 'foul-play', name: 'Foul Play'});
    expect(fpJson.enteredFormats).toEqual(['sv']);
    expect(fpJson.responses).toBeUndefined();
  });

  test('validates POST /api/survey strictly and enforces CSRF and auth boundaries', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});

    // Unauthenticated POST -> 401
    const unauth = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({picks: {}}),
    });
    expect(unauth.status).toBe(401);

    // Cross-site request -> 403
    const csrf = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {
        Cookie: memberCookie,
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({picks: {}}),
    });
    expect(csrf.status).toBe(403);

    // Spoofing 'entered' on non-locked format -> 400
    const spoof = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: memberCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({picks: {rby: {level: 'entered', mods: []}}}),
    });
    expect(spoof.status).toBe(400);

    // Unknown format -> 400
    const badFmt = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: memberCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({picks: {unknown_fmt: {level: 'interested', mods: []}}}),
    });
    expect(badFmt.status).toBe(400);

    // Invalid modifier -> 400
    const badMod = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: memberCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({picks: {gsc: {level: 'interested', mods: ['turbo']}}}),
    });
    expect(badMod.status).toBe(400);

    // Oversized notes -> 400
    const longNotes = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: memberCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({picks: {}, notes: 'x'.repeat(survey.MAX_NOTES_LENGTH + 1)}),
    });
    expect(longNotes.status).toBe(400);
  });

  test('exposes individual responses only to GitHub admins or Discord staff', async () => {
    const srv = await startSurveyServer();
    srv.db.upsertSurveyResponse({
      discordId: '100001',
      discordUsername: 'open_cover',
      responsesJson: JSON.stringify({rby: {level: 'entered', mods: ['limited']}}),
      notes: 'Secret staff note',
      now: 1_760_000_100,
    });

    // Regular member cannot see individual responses in HTML or JSON.
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const memberHtml = await (
      await fetch(`${srv.baseUrl}/arena/survey/`, {headers: {Cookie: memberCookie}})
    ).text();
    expect(memberHtml).not.toContain('Secret staff note');
    expect(memberHtml).not.toContain('id="pane-responses"');

    // Discord staff ID sees Responses tab and JSON without needing GitHub in cookie.
    const staffDiscordCookie = makeCookie({
      discord: {id: '513513270670262284', username: 'scheibo'},
    });
    const staffHtml = await (
      await fetch(`${srv.baseUrl}/arena/survey/`, {headers: {Cookie: staffDiscordCookie}})
    ).text();
    expect(staffHtml).toContain('id="pane-responses"');
    expect(staffHtml).toContain('Secret staff note');
    expect(staffHtml).not.toContain('(admin view)');

    const staffJson = await (
      await fetch(`${srv.baseUrl}/arena/survey.json`, {headers: {Cookie: staffDiscordCookie}})
    ).json() as {responses?: survey.AdminResponseItem[]};
    expect(staffJson.responses).toHaveLength(1);
    expect(staffJson.responses![0]).toMatchObject({
      discordId: '100001',
      discordUsername: 'open_cover',
      project: {slug: 'magpie', name: 'Magpie'},
      notes: 'Secret staff note',
    });

    // GitHub admin with any guild Discord ID also sees Responses.
    const ghAdminCookie = makeCookie({
      github: {id: 1, login: 'scheibo'},
      discord: {id: '100003', username: 'member_only'},
    });
    const ghAdminJson = await (
      await fetch(`${srv.baseUrl}/arena/survey.json`, {headers: {Cookie: ghAdminCookie}})
    ).json() as {responses?: survey.AdminResponseItem[]};
    expect(ghAdminJson.responses).toHaveLength(1);
  });
});
