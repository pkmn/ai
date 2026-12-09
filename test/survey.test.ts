import * as http from 'http';
import * as net from 'net';

import polka from 'polka';

import {Database} from '../db';
import {Auth, SESSION_COOKIE, signToken} from '../server/auth';
import * as survey from '../server/survey';
import * as surveyUi from '../static/ui/survey';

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
    server.closeAllConnections();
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
  test('redirects /arena/survey to /arena/survey/', async () => {
    const srv = await startSurveyServer();
    const res = await fetch(`${srv.baseUrl}/arena/survey`, {redirect: 'manual'});
    expect(res.status).toBe(301);
    expect(res.headers.get('location')).toBe('/arena/survey/');
  });

  test('renders Discord sign-in prompt on /arena/survey/ when signed out', async () => {
    const srv = await startSurveyServer();
    const res = await fetch(`${srv.baseUrl}/arena/survey/`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('/auth/discord?return_to=%2Farena%2Fsurvey%2F');
    expect(body).toContain('Sign in with Discord');
    expect(body).not.toContain('id="pane-results"');
    expect(body).not.toContain('id="pane-form"');
  });

  test('returns 401 on /arena/survey.json when signed out', async () => {
    const srv = await startSurveyServer();
    const res = await fetch(`${srv.baseUrl}/arena/survey.json`);
    expect(res.status).toBe(401);
  });

  test('returns generic 403 HTML page for non-guild Discord visitors', async () => {
    const srv = await startSurveyServer();
    const outsiderCookie = makeCookie({discord: {id: '999999', username: 'outsider'}});
    const res = await fetch(`${srv.baseUrl}/arena/survey/`, {
      headers: {Cookie: outsiderCookie},
    });
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain('403');
    expect(body).not.toContain('not currently a member');
  });

  test('returns 403 on /arena/survey/index.json for non-guild Discord visitors', async () => {
    const srv = await startSurveyServer();
    const outsiderCookie = makeCookie({discord: {id: '999999', username: 'outsider'}});
    const res = await fetch(`${srv.baseUrl}/arena/survey/index.json`, {
      headers: {Cookie: outsiderCookie},
    });
    expect(res.status).toBe(403);
  });

  test('renders empty zero-respondent state on HTML', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const res = await fetch(`${srv.baseUrl}/arena/survey/`, {
      headers: {Cookie: memberCookie},
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('0 respondents');
  });

  test('returns zero respondentCount on /arena/survey.json when empty', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const res = await fetch(`${srv.baseUrl}/arena/survey.json`, {
      headers: {Cookie: memberCookie},
    });
    expect(res.status).toBe(200);
    const json = await res.json() as {
      results: survey.ResultsSummary;
      response?: unknown;
    };
    expect(json.results.respondentCount).toBe(0);
    expect(json.response).toBeUndefined();
  });

  test('auto-locks entered ladder formats via linked Discord ID', async () => {
    const srv = await startSurveyServer();
    const openCoverCookie = makeCookie({discord: {id: '100001', username: 'open_cover'}});
    const res = await fetch(`${srv.baseUrl}/arena/survey/`, {
      headers: {Cookie: openCoverCookie},
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Already Entered');
    expect(html).toContain('(Magpie)');
    expect(html).toContain('href="/arena/ladders/rby/"');
    expect(html).not.toContain('id="pane-responses"');
    expect(html).not.toContain('Staff');
  });

  test('auto-locks scheduled tournament format entries', async () => {
    const srv = await startSurveyServer();
    const magpie = srv.db.getAgentBySlug('magpie')!;
    const v1 = srv.db.getVersionsForAgent(magpie.id)[0];
    srv.db.upsertTournament({
      id: 'tour-bss-1',
      name: 'Champions BSS Open',
      format: 'gen9championsbssregma',
      version: '0.11.0',
      gamesPerMatchup: 10,
      parallelTables: 1,
      hardware: 'Mac mini M4',
      status: 'scheduled',
      startsAt: 1_760_100_000,
    });
    srv.db.upsertTournamentEntrant({
      tournamentId: 'tour-bss-1',
      agentId: magpie.id,
      versionId: v1.id,
      seed: 1,
    });

    const openCoverCookie = makeCookie({discord: {id: '100001', username: 'open_cover'}});
    const res = await fetch(`${srv.baseUrl}/arena/survey.json`, {
      headers: {Cookie: openCoverCookie},
    });
    expect(res.status).toBe(200);
    const json = await res.json() as {enteredFormats: string[]};
    expect(json.enteredFormats).toEqual(['rby', 'bss']);
  });

  test('resolves linked project via GitHub cookie fallback', async () => {
    const srv = await startSurveyServer();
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
    const res = await fetch(`${srv.baseUrl}/arena/survey.json`, {
      headers: {Cookie: ghFallbackCookie},
    });
    expect(res.status).toBe(200);
    const json = await res.json() as {
      project?: {slug: string; name: string};
      enteredFormats: string[];
      responses?: unknown;
    };
    expect(json.project).toEqual({slug: 'foul-play', name: 'Foul Play'});
    expect(json.enteredFormats).toEqual(['sv']);
    expect(json.responses).toBeUndefined();
  });

  test('saves POST /api/survey while enforcing locked entered formats', async () => {
    const srv = await startSurveyServer();
    const openCoverCookie = makeCookie({discord: {id: '100001', username: 'open_cover'}});
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {
        Cookie: openCoverCookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        picks: {
          rby: {level: 'none', mods: ['blitz', 'limited']},
          gsc: {level: 'interested', mods: ['limited']},
          bss: {level: 'none', mods: ['draft']},
        },
        notes: '  RBY Limited sounds great  ',
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json() as {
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
    expect(data.ok).toBe(true);
    expect(data.responses).toBeUndefined();
    expect(data.response.picks).toEqual({
      rby: {level: 'entered', mods: ['blitz', 'limited']},
      gsc: {level: 'interested', mods: ['limited']},
    });
    expect(data.response.notes).toBe('RBY Limited sounds great');
    expect(data.response.createdAt).toBe(1_760_000_100);
    expect(data.results.respondentCount).toBe(1);
    expect(data.results.formats.find(f => f.id === 'rby')).toMatchObject({
      entered: 1, support: 0, interested: 0, total: 1, blitz: 1, teambuilding: 0, limited: 1,
    });
  });

  test('orders modifiers with Team-building second after Blitz', () => {
    expect(survey.MODIFIERS.map(m => ({id: m.id, label: m.label}))).toEqual([
      {id: 'blitz', label: 'Blitz'},
      {id: 'teambuilding', label: 'Team-building'},
      {id: 'draft', label: 'Draft'},
      {id: 'limited', label: 'Limited'},
    ]);
  });

  test('renders modifier descriptions in survey key', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const html = await (
      await fetch(`${srv.baseUrl}/arena/survey/`, {headers: {Cookie: memberCookie}})
    ).text();
    expect(html).toContain('tight turn (~1s) and total clocks (~10s)');
    expect(html).toContain(
      'per-match in randomly generated <a href="/glossary/#conmeta">conmetas</a>'
    );
    expect(html).toContain('per-match snake draft');
    expect(html).toContain('minimal bundle size and hardware constraints');
  });

  test('stores teambuilding modifier in canonical order on POST /api/survey', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: memberCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        picks: {
          sv: {level: 'support', mods: ['limited', 'teambuilding', 'blitz', 'draft']},
        },
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json() as {
      response: {picks: Record<string, {level: string; mods: string[]}>};
      results: survey.ResultsSummary;
    };
    expect(data.response.picks.sv).toEqual({
      level: 'support',
      mods: ['blitz', 'teambuilding', 'draft', 'limited'],
    });
    expect(data.results.formats.find(f => f.id === 'sv')).toMatchObject({
      support: 1,
      total: 1,
      blitz: 1,
      teambuilding: 1,
      draft: 1,
      limited: 1,
    });
  });

  test('aggregates legacy stored responses lacking teambuilding with zero count', () => {
    const results = survey.buildResults([
      {
        discordId: '100003',
        discordUsername: 'member_only',
        responsesJson: JSON.stringify({sv: {level: 'interested', mods: ['blitz', 'draft']}}),
        notes: '',
        createdAt: 1_760_000_000,
        updatedAt: 1_760_000_000,
      },
    ]);
    expect(results.formats.find(f => f.id === 'sv')).toMatchObject({
      interested: 1,
      total: 1,
      blitz: 1,
      teambuilding: 0,
      draft: 1,
      limited: 0,
    });
  });

  test('preserves createdAt when editing an existing survey response', async () => {
    const srv = await startSurveyServer();
    const openCoverCookie = makeCookie({discord: {id: '100001', username: 'open_cover'}});
    await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: openCoverCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        picks: {gsc: {level: 'interested', mods: ['limited']}},
        notes: 'Initial note',
      }),
    });

    srv.now = 1_760_000_500;
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: openCoverCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({
        picks: {
          rby: {level: 'entered', mods: ['blitz']},
          gsc: {level: 'support', mods: []},
        },
        notes: 'Edited note',
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json() as {
      response: {createdAt: number; updatedAt: number; notes: string};
      results: survey.ResultsSummary;
    };
    expect(data.response.createdAt).toBe(1_760_000_100);
    expect(data.response.updatedAt).toBe(1_760_000_500);
    expect(data.response.notes).toBe('Edited note');
    expect(data.results.respondentCount).toBe(1);
    expect(data.results.formats.find(f => f.id === 'gsc')).toMatchObject({
      support: 1,
      interested: 0,
      limited: 0,
    });
  });

  test('falls back retired entered picks to support when rendering form', async () => {
    const srv = await startSurveyServer();
    srv.db.upsertSurveyResponse({
      discordId: '100003',
      discordUsername: 'member_only',
      responsesJson: JSON.stringify({gsc: {level: 'entered', mods: ['limited']}}),
      notes: '',
      now: 1_760_000_100,
    });
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const res = await fetch(`${srv.baseUrl}/arena/survey/`, {
      headers: {Cookie: memberCookie},
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('"gsc":{"level":"support","mods":["limited"]}');
  });

  test('escapes closing script tags in embedded survey-data JSON', async () => {
    const srv = await startSurveyServer();
    srv.db.upsertSurveyResponse({
      discordId: '100003',
      discordUsername: 'member_only',
      responsesJson: JSON.stringify({gsc: {level: 'interested', mods: []}}),
      notes: '</script><script>alert(1)</script>',
      now: 1_760_000_100,
    });
    const staffCookie = makeCookie({
      discord: {id: '513513270670262284', username: 'scheibo'},
    });
    const html = await (
      await fetch(`${srv.baseUrl}/arena/survey/`, {headers: {Cookie: staffCookie}})
    ).text();
    expect(html).not.toContain('</script><script>alert(1)');
    expect(html).toContain('\\u003c/script>');
  });

  test('rejects unauthenticated POST /api/survey with 401', async () => {
    const srv = await startSurveyServer();
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({picks: {}}),
    });
    expect(res.status).toBe(401);
  });

  test('rejects non-guild POST /api/survey with 403', async () => {
    const srv = await startSurveyServer();
    const outsiderCookie = makeCookie({discord: {id: '999999', username: 'outsider'}});
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: outsiderCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({picks: {}}),
    });
    expect(res.status).toBe(403);
  });

  test('rejects cross-site Sec-Fetch-Site POST /api/survey with 403', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {
        Cookie: memberCookie,
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({picks: {}}),
    });
    expect(res.status).toBe(403);
  });

  test('rejects cross-origin Origin header on POST /api/survey with 403', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {
        Cookie: memberCookie,
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({picks: {}}),
    });
    expect(res.status).toBe(403);
  });

  test('rejects malformed JSON on POST /api/survey with 400', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: memberCookie, 'Content-Type': 'application/json'},
      body: '{not-valid-json',
    });
    expect(res.status).toBe(400);
  });

  test('rejects oversized POST /api/survey body with 413', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: memberCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({picks: {}, notes: 'a'.repeat(40 * 1024)}),
    });
    expect(res.status).toBe(413);
  });

  test('rejects spoofed entered level on non-locked formats with 400', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: memberCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({picks: {rby: {level: 'entered', mods: []}}}),
    });
    expect(res.status).toBe(400);
  });

  test('rejects unknown format IDs on POST /api/survey with 400', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: memberCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({picks: {unknown_fmt: {level: 'interested', mods: []}}}),
    });
    expect(res.status).toBe(400);
  });

  test('rejects invalid modifiers on POST /api/survey with 400', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: memberCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({picks: {gsc: {level: 'interested', mods: ['turbo']}}}),
    });
    expect(res.status).toBe(400);
  });

  test('rejects oversized notes on POST /api/survey with 400', async () => {
    const srv = await startSurveyServer();
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const res = await fetch(`${srv.baseUrl}/api/survey`, {
      method: 'POST',
      headers: {Cookie: memberCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({picks: {}, notes: 'x'.repeat(survey.MAX_NOTES_LENGTH + 1)}),
    });
    expect(res.status).toBe(400);
  });

  test('hides individual responses from regular guild members', async () => {
    const srv = await startSurveyServer();
    srv.db.upsertSurveyResponse({
      discordId: '100001',
      discordUsername: 'open_cover',
      responsesJson: JSON.stringify({rby: {level: 'entered', mods: ['limited']}}),
      notes: 'Secret staff note',
      now: 1_760_000_100,
    });
    const memberCookie = makeCookie({discord: {id: '100003', username: 'member_only'}});
    const html = await (
      await fetch(`${srv.baseUrl}/arena/survey/`, {headers: {Cookie: memberCookie}})
    ).text();
    expect(html).not.toContain('Secret staff note');
    expect(html).not.toContain('id="pane-responses"');
  });

  test('exposes individual responses to Discord staff', async () => {
    const srv = await startSurveyServer();
    srv.db.upsertSurveyResponse({
      discordId: '100001',
      discordUsername: 'open_cover',
      responsesJson: JSON.stringify({rby: {level: 'entered', mods: ['limited']}}),
      notes: 'Secret staff note',
      now: 1_760_000_100,
    });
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
  });

  test('exposes individual responses to GitHub admins', async () => {
    const srv = await startSurveyServer();
    srv.db.upsertSurveyResponse({
      discordId: '100001',
      discordUsername: 'open_cover',
      responsesJson: JSON.stringify({rby: {level: 'entered', mods: ['limited']}}),
      notes: 'Secret staff note',
      now: 1_760_000_100,
    });
    const ghAdminCookie = makeCookie({
      github: {id: 1, login: 'scheibo'},
      discord: {id: '100003', username: 'member_only'},
    });
    const ghAdminJson = await (
      await fetch(`${srv.baseUrl}/arena/survey.json`, {headers: {Cookie: ghAdminCookie}})
    ).json() as {responses?: survey.AdminResponseItem[]};
    expect(ghAdminJson.responses).toHaveLength(1);
  });

  test('renders notes inside the response cell below selections', () => {
    const html = String(surveyUi.renderSurveyResponsesRows({
      responses: [{
        discordId: '100001',
        discordUsername: 'open_cover',
        project: {slug: 'magpie', name: 'Magpie'},
        picks: {rby: {level: 'entered', mods: ['blitz']}},
        notes: 'Line one\nLine two',
        createdAt: 1,
        updatedAt: 1,
      }],
      formats: [{id: 'rby', name: 'RBY'}],
      modifiers: [{id: 'blitz', label: 'Blitz'}],
      filter: 'all',
    }));
    expect(html.match(/<td\b/g)).toHaveLength(3);
    expect(html).toContain('class="resp-list"');
    expect(html).toContain('<p class="resp-notes">Line one\nLine two</p>');
  });

  test('omits notes block when a response has no notes', () => {
    const html = String(surveyUi.renderSurveyResponsesRows({
      responses: [{
        discordId: '100001',
        discordUsername: 'open_cover',
        picks: {rby: {level: 'interested', mods: []}},
        notes: '',
        createdAt: 1,
        updatedAt: 1,
      }],
      formats: [{id: 'rby', name: 'RBY'}],
      modifiers: [],
      filter: 'all',
    }));
    expect(html).toContain('resp-proj-empty');
    expect(html).not.toContain('resp-notes');
  });
});
