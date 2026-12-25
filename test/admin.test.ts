import {execFileSync} from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import polka from 'polka';

import {ALL_SLOTS, COOLDOWN_SECONDS, Database, FAILED_SMOKE_WINDOW_SECONDS} from '../db';
import * as admin from '../server/admin';
import * as arena from '../server/arena';
import * as auth from '../server/auth';
import {bundleClient} from '../server/bundle';
import type * as discord from '../server/discord';
import * as ratings from '../server/ratings';
import * as system from '../server/system';
import * as wiki from '../server/wiki';
import {runPkmnCli} from '../tools/pkmn';

const AUTH_CFG: auth.Config = {
  sessionSecret: 'test-admin-session-secret',
  github: {
    clientId: 'gh-client-id',
    clientSecret: 'gh-client-secret',
  },
};

const PROJECTS_YAML = `
- name: 0 ERROR
  active: 2026
  arena:
    owners:
      scheibo: pre.10544
- name: Foul Play
  active: 2026
  arena:
    owners:
      pmariglia: pmariglia.535629
- name: Newcomer
  active: 2026
  arena:
    owners:
      rookie: rookie.999999
`;

const SHA_A = '8f4ac91e0000000000000000000000000000000000000000000000008f4ac91e';
const SHA_B = '2b1904fa0000000000000000000000000000000000000000000000002b1904fa';

describe('/admin dashboard & API', () => {
  let db: Database;
  let server: http.Server;
  let currentApp: polka.Polka | undefined;
  let baseUrl: string;
  let now: number;
  let arenaHandle: arena.Handle;
  let adminHandle: admin.Handle;
  let traffic: system.TrafficTracker;
  let discordRoleMembers: Map<number, discord.AgentDiscordMember[]>;
  const ARENA_SECRET = 'test-admin-arena-secret';

  // Reuse a single listening TCP socket across sequential tests so rapid ephemeral-port churn +
  // `closeAllConnections()` never trips macOS loopback TIME_WAIT ETIMEDOUT.
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (!currentApp) {
        res.statusCode = 503;
        res.end('No active test app');
        return;
      }
      void currentApp.handler(req as polka.Request, res);
    });
    server.keepAliveTimeout = 65_000;
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as {port: number};
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    currentApp = undefined;
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  });

  const cookieFor = (login: string, id = 1001) => {
    const token = auth.signToken(
      {github: {id, login}, exp: Math.floor(Date.now() / 1000) + 3600},
      AUTH_CFG.sessionSecret
    );
    return `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}`;
  };

  beforeEach(() => {
    now = 1_760_000_000;
    db = new Database(':memory:');
    db.syncLadders(undefined, now);
    db.db.prepare("DELETE FROM ladders WHERE id = 'gen9championsvgc2026regmd'").run();
    db.db.prepare("UPDATE ladders SET status = 'active'").run();
    db.syncProjectsFromYaml(PROJECTS_YAML, undefined, now);
    db.setAgentLadders('0-error', ['rby', 'adv'], now);
    db.setAgentLadders('foul-play', ALL_SLOTS, now);
    db.linkDeveloperDiscord('scheibo', '513513270670262284', 'scheibo');
    db.syncDiscordMembers([{id: '513513270670262284', username: 'scheibo'}], now);

    const authHandler = new auth.Auth({config: AUTH_CFG, db});
    const app = polka();
    traffic = new system.TrafficTracker(() => now);
    app.use(traffic.middleware());
    authHandler.register(app);
    let notifyHb: (immediate?: boolean) => void = () => {};
    let notifyQueue: (immediate?: boolean) => void = () => {};
    arenaHandle = arena.register(app, {
      db,
      auth: authHandler,
      arenaSecret: ARENA_SECRET,
      now: () => now,
      onHeartbeat: info => notifyHb(info.transition),
      onDiagnosticLive: (_payload, transition) => notifyQueue(transition),
      onUpdate: reason => {
        if (reason === 'submission-status') notifyQueue(true);
        if (reason === 'match-complete') notifyHb(true);
      },
    });
    const vpsMonitor = new system.VpsHostMonitor({
      dbPath: db.dbPath,
      traffic,
      now: () => now,
    });
    discordRoleMembers = new Map();
    adminHandle = admin.register(app, {
      db,
      auth: authHandler,
      arena: arenaHandle,
      vpsMonitor,
      getDiscordRoleMembers: () => discordRoleMembers,
      now: () => now,
    });
    notifyHb = immediate => adminHandle.notifyHeartbeat(immediate);
    notifyQueue = immediate => adminHandle.notifySmokeQueue(immediate);
    currentApp = app;
  });

  afterEach(() => {
    currentApp = undefined;
    adminHandle.close();
    arenaHandle.close();
    db.close();
  });

  test('redirects unauthenticated /admin HTML requests to GitHub login', async () => {
    const anonHtml = await fetch(`${baseUrl}/admin/`, {redirect: 'manual'});
    expect(anonHtml.status).toBe(302);
    expect(anonHtml.headers.get('location')).toBe('/auth/github?return_to=%2Fadmin%2F');
  });

  test('returns 401 on unauthenticated /admin.json requests', async () => {
    const anonJson = await fetch(`${baseUrl}/admin.json`);
    expect(anonJson.status).toBe(401);
  });

  test('blocks non-admin authenticated users with 403 across /admin endpoints', async () => {
    const nonAdminHtml = await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('pmariglia', 2002)},
    });
    expect(nonAdminHtml.status).toBe(403);

    const nonAdminJson = await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: cookieFor('pmariglia', 2002)},
    });
    expect(nonAdminJson.status).toBe(403);

    const nonAdminPost = await fetch(`${baseUrl}/api/admin/agents/newcomer/ladders`, {
      method: 'POST',
      headers: {
        Cookie: cookieFor('pmariglia', 2002),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({slot: 'rby', qualified: true}),
    });
    expect(nonAdminPost.status).toBe(403);
  });

  test('blocks cross-site admin mutation requests with 403', async () => {
    const res = await fetch(`${baseUrl}/api/admin/agents/newcomer/ladders`, {
      method: 'POST',
      headers: {
        Cookie: cookieFor('scheibo'),
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({slot: 'rby', qualified: true}),
    });
    expect(res.status).toBe(403);
  });

  test('renders noindex HTML dashboard for authenticated admins', async () => {
    const htmlRes = await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    });
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('Admin | pkmn.ai');
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain('0 ERROR');
    expect(html).toContain('Foul Play');
    expect(html).toContain('Newcomer');
    expect(html).toContain('https://discord.com/users/513513270670262284');
    expect(html).toContain('@scheibo');
    expect(html).toContain('No Discord linked');
    expect(html).not.toContain('Champion');
    expect(html).not.toContain('Challenger');
    expect(html).not.toContain('Needs Attention');
  });

  test('embeds win probability chart hover script on /admin/', async () => {
    const htmlRes = await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    });
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toMatch(/<script defer src="\/assets\/client-admin\.[0-9a-f]{8}\.js"><\/script>/);
    expect(bundleClient('client-admin')).toContain('__pkmnAiChartHover');
  });

  test('renders role-inferred Discord links distinctly and deduplicates linked ones', async () => {
    const zero = db.getAgentBySlug('0-error')!;
    const foulPlay = db.getAgentBySlug('foul-play')!;
    discordRoleMembers = new Map([
      [
        zero.id,
        [
          // Already manually linked on 0 ERROR — must not be duplicated as subtle/inferred.
          {discordId: '513513270670262284', discordUsername: 'scheibo'},
          // Unlinked co-owner holding 🤖 0 ERROR role — rendered alongside linked blue account.
          {discordId: '999000111222333444', discordUsername: 'coauthor_role'},
        ],
      ],
      [
        foulPlay.id,
        [
          // Foul Play has no manually linked developer — rendered only as subtle inferred link.
          {discordId: '283674461268344832', discordUsername: 'pmariglia'},
        ],
      ],
    ]);

    const htmlRes = await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    });
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();

    // Manually linked @scheibo appears once as a standard link (never duplicated as inferred).
    const scheiboMatches = html.match(/https:\/\/discord\.com\/users\/513513270670262284/g) ?? [];
    expect(scheiboMatches).toHaveLength(1);
    expect(html).not.toMatch(
      /href="https:\/\/discord\.com\/users\/513513270670262284"[^>]*discord-inferred/
    );

    // Role-inferred @coauthor_role and @pmariglia render as subtle discord-inferred links.
    expect(html).toMatch(
      /href="https:\/\/discord\.com\/users\/999000111222333444"[^>]*class="subtle discord-inferred"/
    );
    expect(html).toContain('@coauthor_role');
    expect(html).toMatch(
      /href="https:\/\/discord\.com\/users\/283674461268344832"[^>]*class="subtle discord-inferred"/
    );
    expect(html).toContain('@pmariglia');
    expect(html).toContain('Matched via 🤖 project role (not manually linked; no system DMs)');

    // Newcomer still has neither linked nor role-inferred Discord.
    expect(html).toContain('No Discord linked (rookie)');

    // /admin.json exposes discordRoleMembers per project.
    const snap = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).json() as admin.AdminSnapshot;
    const fpSnap = snap.agents.find(a => a.agent.slug === 'foul-play')!;
    expect(fpSnap.discordRoleMembers).toEqual([
      {discordId: '283674461268344832', discordUsername: 'pmariglia'},
    ]);
  });

  test('serves matching /admin.json alongside /admin/index.json snapshots', async () => {
    const j1 = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).json() as admin.AdminSnapshot;
    const j2 = await (await fetch(`${baseUrl}/admin/index.json`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).json() as admin.AdminSnapshot;
    expect({...j1, system: undefined}).toEqual({...j2, system: undefined});
    expect(j1.system.vps.hostname).toBe(j2.system.vps.hostname);
    expect(j1.system.vps.load.cpus).toBeGreaterThan(0);
    expect(j1.admin).toBe('scheibo');
    expect(j1.health.discordMemberCount).toBe(1);
    expect(j1.ladders).toHaveLength(5);
    expect(j1.agents.map(a => a.agent.slug)).toEqual(['0-error', 'foul-play', 'newcomer']);
  });

  test('shows eligible project count in /admin Entrants hovertext', async () => {
    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(html).toContain('title="0 ranked of 0 active entries (2 eligible)"');
    expect(html).toContain('title="0 ranked of 0 active entries (1 eligible)"');
    expect(html).not.toMatch(/\(min \d+ projects\)/);

    db.db.prepare("UPDATE developers SET smogon_standing = 'bad' WHERE github_login = 'pmariglia'")
      .run();
    const afterBadSmogon = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(afterBadSmogon).not.toContain('title="0 ranked of 0 active entries (2 eligible)"');
    expect(afterBadSmogon).toContain('title="0 ranked of 0 active entries (1 eligible)"');
    expect(afterBadSmogon).toContain('title="0 ranked of 0 active entries (0 eligible)"');
  });

  test('toggles per-ladder eligibility via admin API', async () => {
    const enableRes = await fetch(`${baseUrl}/api/admin/agents/newcomer/ladders`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({slot: 'vgc', qualified: true}),
    });
    expect(enableRes.status).toBe(200);
    const enableData = await enableRes.json() as {
      qualifiedLadders: string[];
      submissionStatus: {label: string; canSubmit: boolean};
    };
    expect(enableData.qualifiedLadders).toEqual(['vgc']);
    expect(enableData.submissionStatus.label).toBe('Eligible');
  });

  test('refunds submission cooldown via admin API', async () => {
    const zero = db.getAgentBySlug('0-error')!;
    const v1 = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA_A,
      ladderIds: ['gen1ou20261109'],
      now,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now + 5});
    now += 10;
    const partialStatus = db.computeAgentSubmissionStatus(zero.id, now);
    expect(partialStatus.label).toBe('Eligible');
    expect(partialStatus.nextEligibleAt).toBeDefined();
    expect(partialStatus.reason).toContain('14-day cooldown active on RBY');

    const adminHtml = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(adminHtml).toContain('RBY: 14d cooldown.');
    expect(adminHtml).toContain('data-action="refund"');

    const refundRes = await fetch(`${baseUrl}/api/admin/agents/0-error/refund-cooldown`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: '{}',
    });
    expect(refundRes.status).toBe(200);
    expect(db.getAgentById(zero.id)?.cooldownRefundedAt).toBe(now);
    expect(db.computeAgentSubmissionStatus(zero.id, now + 1).nextEligibleAt).toBeUndefined();
  });

  test('disables 3/24h smoke-test rate limit via admin API', async () => {
    const zero = db.getAgentBySlug('0-error')!;
    for (let i = 1; i <= 3; i++) {
      const v = db.createSubmission({
        agentId: zero.id,
        version: `0.1.${i}`,
        package: 'bundle',
        url: `https://github.com/pkmn/0-error-0.1.${i}.tar.zst`,
        sha256: SHA_A,
        ladderIds: ['gen1ou20261109'],
        now: now + i * 10,
      });
      db.applySubmissionStatus({
        versionId: v.id,
        smokeStatus: 'failed',
        smokeError: 'boom',
        now: now + i * 10 + 5,
      });
    }
    now += 100;
    expect(db.computeAgentSubmissionStatus(zero.id, now).canSubmit).toBe(false);

    const res = await fetch(`${baseUrl}/api/admin/agents/0-error/smoke-limit`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({unlimited: true}),
    });
    expect(res.status).toBe(200);
    const data = await res.json() as {
      ok: boolean;
      agent: {unlimitedSmokeTests: boolean};
      submissionStatus: {label: string; canSubmit: boolean; nextEligibleAt?: number};
    };
    expect(data.ok).toBe(true);
    expect(data.agent.unlimitedSmokeTests).toBe(true);
    expect(data.submissionStatus).toEqual({label: 'Eligible', canSubmit: true});
    expect(db.getAgentById(zero.id)?.unlimitedSmokeTests).toBe(true);
  });

  test('re-enables 3/24h smoke-test rate limit via admin API', async () => {
    const zero = db.getAgentBySlug('0-error')!;
    db.setUnlimitedSmokeTests('0-error', true, now);
    const res = await fetch(`${baseUrl}/api/admin/agents/0-error/smoke-limit`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({unlimited: false}),
    });
    expect(res.status).toBe(200);
    const data = await res.json() as {agent: {unlimitedSmokeTests: boolean}};
    expect(data.agent.unlimitedSmokeTests).toBe(false);
    expect(db.getAgentById(zero.id)?.unlimitedSmokeTests).toBe(false);
  });

  test('rejects invalid smoke-limit admin API payloads with 400 or 404', async () => {
    const adminCookie = cookieFor('scheibo');
    const badBody = await fetch(`${baseUrl}/api/admin/agents/0-error/smoke-limit`, {
      method: 'POST',
      headers: {Cookie: adminCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({unlimited: 'yes'}),
    });
    expect(badBody.status).toBe(400);

    const missingAgent = await fetch(`${baseUrl}/api/admin/agents/nope/smoke-limit`, {
      method: 'POST',
      headers: {Cookie: adminCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({unlimited: true}),
    });
    expect(missingAgent.status).toBe(404);

    db.db.prepare("UPDATE agents SET status = 'disabled' WHERE slug = 'newcomer'").run();
    const disabledAgent = await fetch(`${baseUrl}/api/admin/agents/newcomer/smoke-limit`, {
      method: 'POST',
      headers: {Cookie: adminCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({unlimited: true}),
    });
    expect(disabledAgent.status).toBe(400);
  });

  test('renders 3/24h smoke-limit toggle buttons on /admin dashboard', async () => {
    db.setUnlimitedSmokeTests('foul-play', true, now);
    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(html).toContain('data-action="smoke-limit"');
    expect(html).toContain('>Limited</button>');
    expect(html).toContain('>Unlimited</button>');
    expect(html).not.toContain('3/24h limit disabled.');

    const snap = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).json() as admin.AdminSnapshot;
    const fp = snap.agents.find(a => a.agent.slug === 'foul-play')!;
    const zero = snap.agents.find(a => a.agent.slug === '0-error')!;
    expect(fp.agent.unlimitedSmokeTests).toBe(true);
    expect(zero.agent.unlimitedSmokeTests).toBe(false);
  });

  test('groups eligibility action buttons inside .status-actions on /admin', async () => {
    const zero = db.getAgentBySlug('0-error')!;
    const v1 = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA_A,
      ladderIds: ['gen1ou20261109'],
      now,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now + 5});
    now += 10;

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    const rowMatch = /<tr[^>]*data-agent-row="0-error"[\s\S]*?<\/tr>/.exec(html);
    expect(rowMatch).not.toBeNull();
    const actionsMatch = /<span class="status-actions">([\s\S]*?)<\/span>/.exec(rowMatch![0]);
    expect(actionsMatch).not.toBeNull();
    expect(actionsMatch![1]).toContain('data-action="refund"');
    expect(actionsMatch![1]).toContain('data-action="smoke-limit"');
  });

  test('exposes exact eligibility timestamps in /admin tooltips and /admin.json', async () => {
    const zero = db.getAgentBySlug('0-error')!;
    const rbyActivateAt = now + 5;
    const v1 = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA_A,
      ladderIds: ['gen1ou20261109'],
      now,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: rbyActivateAt});

    // Submit a second ladder later so RBY and ADV have distinct exact cooldown expiry epochs.
    const advActivateAt = now + 125;
    const v2 = db.createSubmission({
      agentId: zero.id,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.1.0.tar.zst',
      sha256: SHA_B,
      ladderIds: ['gen3ou20261109'],
      now: now + 120,
    });
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: advActivateAt});

    // Also submit a shared multi-ladder version for foul-play so same-timestamp ladders group.
    const fp = db.getAgentBySlug('foul-play')!;
    const fpActivateAt = now + 205;
    const fpVer = db.createSubmission({
      agentId: fp.id,
      version: '2.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp-2.0.0.tar.zst',
      sha256: SHA_A,
      ladderIds: ['gen3ou20261109', 'gen9ou20261109'],
      now: now + 200,
    });
    db.applySubmissionStatus({versionId: fpVer.id, smokeStatus: 'passed', now: fpActivateAt});

    now += 300;
    const rbyEligibleAt = rbyActivateAt + COOLDOWN_SECONDS;
    const advEligibleAt = advActivateAt + COOLDOWN_SECONDS;
    const fpEligibleAt = fpActivateAt + COOLDOWN_SECONDS;

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();

    const zeroRow = /<tr[^>]*data-agent-row="0-error"[\s\S]*?<\/tr>/.exec(html)?.[0] ?? '';
    const zeroDetailStart = html.indexOf('data-detail-for="0-error"');
    const fpRowStart = html.indexOf('data-agent-row="foul-play"');
    const zeroDetail = html.slice(zeroDetailStart, fpRowStart);
    const fpRow = /<tr[^>]*data-agent-row="foul-play"[\s\S]*?<\/tr>/.exec(html)?.[0] ?? '';

    // 1. Multi-ladder distinct cooldowns list per-ladder epochs soonest-first on status-reason
    //    and Refund button, plus per-version timestamps on active chips and detail panel rows.
    expect(zeroRow).toContain(
      'data-title-tmpl="14-day cooldown active on RBY (14d), ADV (14d).\n' +
      'RBY (1.0.0): eligible {0}\nADV (1.1.0): eligible {1}" ' +
      `data-title-epochs="${rbyEligibleAt},${advEligibleAt}"`
    );
    expect(zeroRow).toContain(
      'data-title-tmpl="Waive cooldown\nRBY (1.0.0): eligible {0}\nADV (1.1.0): eligible {1}" ' +
      `data-title-epochs="${rbyEligibleAt},${advEligibleAt}"`
    );
    expect(zeroRow).toContain(
      'data-title-tmpl="RBY 1.0.0 (0 matches) · Reupload eligible {0}" ' +
      `data-title-epochs="${rbyEligibleAt}"`
    );
    expect(zeroRow).toContain(
      'data-title-tmpl="ADV 1.1.0 (0 matches) · Reupload eligible {0}" ' +
      `data-title-epochs="${advEligibleAt}"`
    );
    expect(zeroDetail).toContain(
      `data-title-tmpl="Reupload eligible {0}" data-title-epochs="${rbyEligibleAt}"`
    );
    expect(zeroDetail).toContain(
      'data-title-tmpl="Activated {0} · Reupload eligible {1}" ' +
      `data-title-epochs="${rbyActivateAt},${rbyEligibleAt}"`
    );

    // 2. Shared version across multiple ladders groups onto a single timestamp line.
    expect(fpRow).toContain(
      'data-title-tmpl="14-day cooldown active on ADV, SV (14d remaining after 2.0.0).\n' +
      `ADV, SV (2.0.0): eligible {0}" data-title-epochs="${fpEligibleAt}"`
    );
    expect(fpRow).toContain(
      'data-title-tmpl="Waive cooldown (ADV, SV eligible {0})" ' +
      `data-title-epochs="${fpEligibleAt}"`
    );

    // 3. /admin.json exposes per-ladder nextEligibleAt epochs.
    const snap = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).json() as admin.AdminSnapshot;
    const zeroSnap = snap.agents.find(a => a.agent.slug === '0-error')!;
    const byId = new Map(zeroSnap.ladderStatuses.map(l => [l.ladderId, l]));
    expect(byId.get('gen1ou20261109')?.nextEligibleAt).toBe(rbyEligibleAt);
    expect(byId.get('gen3ou20261109')?.nextEligibleAt).toBe(advEligibleAt);

    // 4. Mutation API returns ladderStatuses alongside submissionStatus for live tooltip updates.
    const toggleRes = await fetch(`${baseUrl}/api/admin/agents/0-error/ladders`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({slot: 'sv', qualified: true}),
    });
    expect(toggleRes.status).toBe(200);
    const toggleData = await toggleRes.json() as {
      ladderStatuses: Array<{ladderId: string; nextEligibleAt?: number}>;
    };
    const toggleById = new Map(toggleData.ladderStatuses.map(l => [l.ladderId, l]));
    expect(toggleById.get('gen1ou20261109')?.nextEligibleAt).toBe(rbyEligibleAt);
    expect(toggleById.get('gen3ou20261109')?.nextEligibleAt).toBe(advEligibleAt);
  });

  test('exposes exact retry timestamp tooltip for 3/24h smoke limit on /admin', async () => {
    const zero = db.getAgentBySlug('0-error')!;
    const firstFailedAt = now + 17;
    for (let i = 0; i < 3; i++) {
      const submittedAt = firstFailedAt + i * 10;
      const v = db.createSubmission({
        agentId: zero.id,
        version: `0.2.${i}`,
        package: 'bundle',
        url: `https://github.com/pkmn/0-error-0.2.${i}.tar.zst`,
        sha256: SHA_A,
        ladderIds: ['gen1ou20261109'],
        now: submittedAt,
      });
      db.applySubmissionStatus({
        versionId: v.id,
        smokeStatus: 'failed',
        smokeError: 'boom',
        now: submittedAt + 5,
      });
    }
    now += 100;
    const retryAt = firstFailedAt + FAILED_SMOKE_WINDOW_SECONDS;

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    const zeroRow = /<tr[^>]*data-agent-row="0-error"[\s\S]*?<\/tr>/.exec(html)?.[0] ?? '';
    expect(zeroRow).toContain(
      'data-title-tmpl="Waive 24h diagnostic limit (eligible {0})" ' +
      `data-title-epochs="${retryAt}"`
    );
    expect(zeroRow).toContain('Eligible: {1}"');
    expect(zeroRow).toContain(`,${retryAt}"`);
    expect(zeroRow).toContain('data-refund-targets="[{&quot;target&quot;:&quot;smoke&quot;');
  });

  test('shows sibling-version cooldown timestamps on /admin version pills', async () => {
    const zero = db.getAgentBySlug('0-error')!;
    const v1 = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA_A,
      ladderIds: ['gen1ou20261109'],
      now,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now + 5});
    db.db.prepare(
      'UPDATE ladder_entries SET ranked_at = ?, se = 20 WHERE ladder_id = ? AND version_id = ?'
    ).run(now + 10, 'gen1ou20261109', v1.id);

    // Activate a second version on RBY after the first cooldown expires so both 1.0.0 and 1.1.0
    // are active together while 1.1.0 owns the 14-day cooldown.
    now += COOLDOWN_SECONDS + 100;
    const v2 = db.createSubmission({
      agentId: zero.id,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.1.0.tar.zst',
      sha256: SHA_B,
      ladderIds: ['gen1ou20261109'],
      now,
    });
    const v2ActivateAt = now + 5;
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: v2ActivateAt});
    now += 10;
    const v2EligibleAt = v2ActivateAt + COOLDOWN_SECONDS;

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    const zeroRow = /<tr[^>]*data-agent-row="0-error"[\s\S]*?<\/tr>/.exec(html)?.[0] ?? '';
    expect(zeroRow).toContain(
      'data-title-tmpl="RBY 1.0.0 (0 matches) · Reupload eligible {0} (after 1.1.0)" ' +
      `data-title-epochs="${v2EligibleAt}"`
    );
    expect(zeroRow).toContain(
      'data-title-tmpl="RBY 1.1.0 (0 matches) · Reupload eligible {0}" ' +
      `data-title-epochs="${v2EligibleAt}"`
    );
  });

  test('shows 24h retry timestamps on /admin version pills when diagnostic limit is hit',
    async () => {
      const zero = db.getAgentBySlug('0-error')!;
      const v1 = db.createSubmission({
        agentId: zero.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
        sha256: SHA_A,
        ladderIds: ['gen1ou20261109'],
        now,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now + 5});
      const firstFailedAt = now + 20;
      for (let i = 0; i < 3; i++) {
        const vf = db.createSubmission({
          agentId: zero.id,
          version: `1.2.${i}`,
          package: 'bundle',
          url: `https://github.com/pkmn/0-error-1.2.${i}.tar.zst`,
          sha256: SHA_A,
          ladderIds: ['gen3ou20261109'],
          now: firstFailedAt + i * 10,
        });
        db.applySubmissionStatus({
          versionId: vf.id,
          smokeStatus: 'failed',
          smokeError: 'boom',
          now: firstFailedAt + i * 10 + 5,
        });
      }
      now = firstFailedAt + 100;
      const retryAt = firstFailedAt + FAILED_SMOKE_WINDOW_SECONDS;

      const html = await (await fetch(`${baseUrl}/admin/`, {
        headers: {Cookie: cookieFor('scheibo')},
      })).text();
      const zeroRow = /<tr[^>]*data-agent-row="0-error"[\s\S]*?<\/tr>/.exec(html)?.[0] ?? '';
      expect(zeroRow).toContain(
        'data-title-tmpl="RBY 1.0.0 (0 matches) · Retry eligible {0}" ' +
        `data-title-epochs="${retryAt}"`
      );
    });

  test('rejects invalid or unqualified refund-cooldown targets with 400', async () => {
    const badRes = await fetch(`${baseUrl}/api/admin/agents/0-error/refund-cooldown`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({target: 'bogus'}),
    });
    expect(badRes.status).toBe(400);

    const unqualRes = await fetch(`${baseUrl}/api/admin/agents/0-error/refund-cooldown`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({target: 'vgc'}),
    });
    expect(unqualRes.status).toBe(400);
  });

  test('refunds a single ladder cooldown via admin API without waiving other ladders',
    async () => {
      const zero = db.getAgentBySlug('0-error')!;
      const v1 = db.createSubmission({
        agentId: zero.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
        sha256: SHA_A,
        ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
        now,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now + 5});
      now += 10;

      const rbyRes = await fetch(`${baseUrl}/api/admin/agents/0-error/refund-cooldown`, {
        method: 'POST',
        headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
        body: JSON.stringify({target: 'RBY'}),
      });
      expect(rbyRes.status).toBe(200);
      const rbyData = await rbyRes.json() as {
        ladderStatuses: Array<{slot: string; nextEligibleAt?: number}>;
      };
      const bySlot = new Map(rbyData.ladderStatuses.map(l => [l.slot, l]));
      expect(bySlot.get('rby')?.nextEligibleAt).toBeUndefined();
      expect(bySlot.get('adv')?.nextEligibleAt).toBeDefined();
    });

  test('refunds 24h diagnostic limit via admin API without waiving ladder cooldowns',
    async () => {
      const zero = db.getAgentBySlug('0-error')!;
      const v1 = db.createSubmission({
        agentId: zero.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
        sha256: SHA_A,
        ladderIds: ['gen1ou20261109'],
        now,
      });
      const v1ActivateAt = now + 5;
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: v1ActivateAt});
      for (let i = 0; i < 3; i++) {
        const vf = db.createSubmission({
          agentId: zero.id,
          version: `1.1.${i}`,
          package: 'bundle',
          url: `https://github.com/pkmn/0-error-1.1.${i}.tar.zst`,
          sha256: SHA_B,
          ladderIds: ['gen3ou20261109'],
          now: now + 20 + i * 10,
        });
        db.applySubmissionStatus({
          versionId: vf.id,
          smokeStatus: 'failed',
          smokeError: 'boom',
          now: now + 25 + i * 10,
        });
      }
      now += 100;

      const smokeRes = await fetch(`${baseUrl}/api/admin/agents/0-error/refund-cooldown`, {
        method: 'POST',
        headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
        body: JSON.stringify({target: 'smoke'}),
      });
      expect(smokeRes.status).toBe(200);
      const smokeData = await smokeRes.json() as {
        ladderStatuses: Array<{slot: string; canSubmit: boolean; nextEligibleAt?: number}>;
      };
      const bySlot = new Map(smokeData.ladderStatuses.map(l => [l.slot, l]));
      expect(bySlot.get('adv')?.canSubmit).toBe(true);
      expect(bySlot.get('rby')?.nextEligibleAt).toBe(v1ActivateAt + COOLDOWN_SECONDS);
    });

  test('omits .status-actions for disabled projects without eligibility buttons', async () => {
    db.db.prepare("UPDATE agents SET status = 'disabled' WHERE slug = 'newcomer'").run();
    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    const rowMatch = /<tr[^>]*data-agent-row="newcomer"[\s\S]*?<\/tr>/.exec(html);
    expect(rowMatch).not.toBeNull();
    expect(rowMatch![0]).not.toContain('class="status-actions"');
  });

  test('quarantines then unquarantines a version via admin API', async () => {
    const adminCookie = cookieFor('scheibo');
    const zero = db.getAgentBySlug('0-error')!;
    const v1 = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA_A,
      ladderIds: ['gen1ou20261109'],
      now,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now + 5});

    const qRes = await fetch(`${baseUrl}/api/admin/versions/0-error/1.0.0/quarantine`, {
      method: 'POST',
      headers: {Cookie: adminCookie, 'Content-Type': 'application/json'},
      body: JSON.stringify({reason: 'Turn timeout loop'}),
    });
    expect(qRes.status).toBe(200);
    expect(db.getVersionById(v1.id)?.smokeStatus).toBe('quarantined');
    expect(db.getVersionById(v1.id)?.smokeError).toBe('Turn timeout loop');

    const uqRes = await fetch(`${baseUrl}/api/admin/versions/0-error/1.0.0/unquarantine`, {
      method: 'POST',
      headers: {Cookie: adminCookie, 'Content-Type': 'application/json'},
      body: '{}',
    });
    expect(uqRes.status).toBe(200);
    expect(db.getVersionById(v1.id)?.smokeStatus).toBe('passed');
  });

  test('retires a non-anchor entry while rejecting anchor retirement with 400', async () => {
    const adminCookie = cookieFor('scheibo');
    const zero = db.getAgentBySlug('0-error')!;
    const v1 = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA_A,
      ladderIds: ['gen1ou20261109'],
      now,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now + 5});
    db.setLadderAnchor('gen1ou20261109', '0-error', '1.0.0', now + 6);
    db.refundCooldown('0-error', now + 10);
    db.db.prepare(
      'UPDATE ladder_entries SET ranked_at = ?, matches = 25, se = 20 WHERE version_id = ?'
    ).run(now + 10, v1.id);
    const v2 = db.createSubmission({
      agentId: zero.id,
      version: '1.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.1.0.tar.zst',
      sha256: SHA_B,
      ladderIds: ['gen1ou20261109'],
      now: now + 12,
    });
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: now + 15});

    const retireAnchorRes = await fetch(
      `${baseUrl}/api/admin/ladders/gen1ou20261109/entries/0-error/1.0.0/retire`,
      {method: 'POST', headers: {Cookie: adminCookie, 'Content-Type': 'application/json'}}
    );
    expect(retireAnchorRes.status).toBe(400);

    const retireRes = await fetch(
      `${baseUrl}/api/admin/ladders/gen1ou20261109/entries/0-error/1.1.0/retire`,
      {method: 'POST', headers: {Cookie: adminCookie, 'Content-Type': 'application/json'}}
    );
    expect(retireRes.status).toBe(200);
    expect(db.getAgentLadders(zero.id)).toEqual(['rby', 'adv']);
    const v2Role = db.db.prepare(
      'SELECT role FROM ladder_entries WHERE ladder_id = ? AND version_id = ?'
    ).get('gen1ou20261109', v2.id) as {role: string};
    expect(v2Role.role).toBe('retired');
  });

  test('pkmn retire CLI retires an active entry on a specific ladder', async () => {
    const fp = db.getAgentBySlug('foul-play')!;
    const v1 = db.createSubmission({
      agentId: fp.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp-1.0.0.tar.zst',
      sha256: SHA_A,
      ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
      now,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now + 5});

    const logs: string[] = [];
    await runPkmnCli(['retire', 'gen1ou20261109', 'foul-play', '1.0.0'], {
      db,
      now: now + 10,
      log: line => logs.push(line),
    });
    expect(logs[0]).toContain('Retired foul-play version 1.0.0 on gen1ou20261109');
    const active = db.getActiveEntriesForAgent(fp.id);
    expect(active.map(e => e.ladderId)).toEqual(['gen3ou20261109']);
  });

  test(
    'streams heartbeat Arena telemetry over /api/admin/stream without leaking to /api/live.json',
    async () => {
      const GIB = 1024 ** 3;
      const arenaSys: system.ArenaSystemInfo = {
        collectedAt: now,
        hostname: 'arena-mini',
        platform: 'Darwin 24.6.0 (arm64)',
        nodeVersion: 'v22.21.0',
        load: {
          load1: 2.1,
          load5: 1.9,
          load15: 1.7,
          cpus: 14,
          uptimeSeconds: 86400 * 5,
          processUptimeSeconds: 7200,
        },
        memory: {
          totalBytes: 64 * GIB,
          usedBytes: 18 * GIB,
          availableBytes: 46 * GIB,
          swapTotalBytes: 0,
          swapUsedBytes: 0,
          processRssBytes: 120 * 1024 * 1024,
          pressure: 'normal',
        },
        disks: [
          {
            mount: '/',
            label: 'Internal',
            mounted: true,
            totalBytes: 460 * GIB,
            usedBytes: 100 * GIB,
            availableBytes: 360 * GIB,
            ioBytesPerSecond: 2 * 1024 * 1024,
            iops: 40,
          },
          {
            mount: '/Volumes/Archive',
            label: 'Archive',
            mounted: false,
          },
        ],
        network: {
          iface: 'en0',
          rxBytesPerSecond: 12000,
          txBytesPerSecond: 8000,
          rxErrors: 0,
          txErrors: 0,
          internal: {target: 'VPS tunnel', ok: true, rttMillis: 19, checkedAt: now},
          external: {target: 'ghcr.io', ok: true, rttMillis: 38, checkedAt: now},
        },
        updates: {pending: 1, rebootRequired: true, checkedAt: now, summary: 'macOS 15.5'},
        backups: {
          lastBackupAt: now - 3600,
          lastBackupBytes: 3 * 1024 * 1024,
          backupCount: 10,
          lastArchiveUploadAt: now - 3500,
        },
        database: {dbBytes: 8 * 1024 * 1024, walBytes: 512 * 1024},
        outboxPending: 2,
        daemonErrors: 0,
        podmanState: 'running',
      };

      // Unauthenticated and non-admin SSE connections are blocked.
      expect((await fetch(`${baseUrl}/api/admin/stream`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/admin/stream`, {
        headers: {Cookie: cookieFor('pmariglia', 2002)},
      })).status).toBe(403);

      // Connect admin SSE stream and verify live broadcast upon heartbeat.
      const ctrl = new AbortController();
      const streamRes = await fetch(`${baseUrl}/api/admin/stream`, {
        headers: {Cookie: cookieFor('scheibo')},
        signal: ctrl.signal,
      });
      expect(streamRes.status).toBe(200);
      const reader = streamRes.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      const readNextEvent = async (): Promise<Record<string, unknown>> => {
        for (;;) {
          const idx = buf.indexOf('\n\n');
          if (idx !== -1) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = chunk.split('\n').find(l => l.startsWith('data: '));
            if (dataLine) return JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
          }
          const {value, done} = await reader.read();
          if (done) throw new Error('SSE stream ended unexpectedly');
          buf += decoder.decode(value, {stream: true});
        }
      };

      const initialEvent = await readNextEvent();
      expect(initialEvent.arena).toBeUndefined();
      expect(initialEvent.vps).toBeDefined();

      // Send Arena heartbeat with system payload.
      now += 15;
      const hbRes = await fetch(`${baseUrl}/api/arena/heartbeat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ARENA_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({idle: true, system: arenaSys}),
      });
      expect(hbRes.status).toBe(200);

      const updatedEvent = await readNextEvent();
      expect(updatedEvent.lastHeartbeatAt).toBe(now);
      expect((updatedEvent.arena as system.ArenaSystemInfo).hostname).toBe('arena-mini');
      expect(String(updatedEvent.cardsHtml)).toContain('/Volumes/Archive');
      expect(String(updatedEvent.cardsHtml)).toContain('UNMOUNTED');
      ctrl.abort();

      // Verify /admin HTML highlights degraded Arena metrics in-place inside the System card.
      const html = await (await fetch(`${baseUrl}/admin/`, {
        headers: {Cookie: cookieFor('scheibo')},
      })).text();
      expect(html).toContain('id="system"');
      expect(html).not.toContain('sys-card-crit');
      expect(html).toContain('UNMOUNTED');
      expect(html).toContain('Outbox 2');
      expect(html).toContain('Reboot required');
      expect(html).not.toContain('Needs Attention');

      // Verify public /api/live.json does NOT leak internal Arena system metrics.
      const liveText = await (await fetch(`${baseUrl}/api/live.json`)).text();
      expect(liveText).not.toContain('arena-mini');
      expect(liveText).not.toContain('/Volumes/Archive');
    }
  );

  const makeAuditArenaSys = (audit: system.TelemetryAuditStatus): system.ArenaSystemInfo => ({
    collectedAt: now,
    hostname: 'arena-mini',
    platform: 'Darwin 25.0.0 (arm64)',
    nodeVersion: 'v22.21.0',
    load: {load1: 1.0, load5: 1.0, load15: 1.0, cpus: 10, uptimeSeconds: 1000,
      processUptimeSeconds: 1000},
    memory: {totalBytes: 16e9, usedBytes: 8e9, availableBytes: 8e9, swapTotalBytes: 0,
      swapUsedBytes: 0, processRssBytes: 1e8},
    disks: [{mount: '/', label: 'Internal', mounted: true, totalBytes: 256e9, usedBytes: 64e9,
      availableBytes: 192e9}],
    network: {},
    backups: {backupCount: 5, checkedAt: now},
    audit,
    outboxPending: 0,
    daemonErrors: 0,
  });

  test('renders clean Arena audit summary in /admin Arena card', async () => {
    const hbRes = await fetch(`${baseUrl}/api/arena/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ARENA_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        idle: true,
        system: makeAuditArenaSys({completedAt: now - 59, gamesScanned: 201, flags: []}),
      }),
    });
    expect(hbRes.status).toBe(200);

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(html).toContain('<dt>Audit</dt>');
    expect(html).toContain(
      '<span class="yes">201 battles</span> · ' +
      '<span id="admin-audit-age" class="muted">59s ago</span>'
    );
    expect(html).not.toContain('sys-card sys-wide');
    expect(html).not.toContain('24h util');
  });

  test('renders archiveErrorAt age with failure tooltip in /admin Arena backups', async () => {
    const errAt = now - 14 * 60;
    const hbRes = await fetch(`${baseUrl}/api/arena/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ARENA_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        idle: true,
        system: {
          ...makeAuditArenaSys({completedAt: now - 30, gamesScanned: 10, flags: []}),
          backups: {
            lastBackupAt: now - 3600,
            backupCount: 5,
            archiveError: 'gcloud rsync failed',
            archiveErrorAt: errAt,
            checkedAt: now,
          },
        },
      }),
    });
    expect(hbRes.status).toBe(200);

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(html).toContain('gcloud rsync failed');
    expect(html).toContain('(14m ago)');
    expect(html).toContain(`data-title-tmpl="Failed {0}" data-title-epochs="${errAt}"`);
    expect(html).toContain('Failed: {1}');
  });

  test('renders independent GCS status on pkmn.ai vs Arena cards in /admin', async () => {
    const vpsSyncAt = now - 2 * 3600;
    const arenaSyncAt = now - 5 * 3600;
    const vpsErrAt = now - 12 * 60;
    const hbRes = await fetch(`${baseUrl}/api/arena/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ARENA_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        idle: true,
        system: {
          ...makeAuditArenaSys({completedAt: now - 30, gamesScanned: 10, flags: []}),
          backups: {
            lastBackupAt: now - 5 * 3600,
            backupCount: 10,
            lastArchiveUploadAt: arenaSyncAt,
            checkedAt: now,
          },
          vpsBackup: {
            lastArchiveUploadAt: vpsSyncAt,
            archiveError: 'VPS backup pull timed out',
            archiveErrorAt: vpsErrAt,
          },
        },
      }),
    });
    expect(hbRes.status).toBe(200);

    const jsonRes = await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: cookieFor('scheibo')},
    });
    const doc = await jsonRes.json() as {
      system: {
        vps: {backups: {lastArchiveUploadAt?: number; archiveError?: string}};
        arena?: {backups: {lastArchiveUploadAt?: number; archiveError?: string}};
      };
    };
    expect(doc.system.vps.backups.lastArchiveUploadAt).toBe(vpsSyncAt);
    expect(doc.system.vps.backups.archiveError).toBe('VPS backup pull timed out');
    expect(doc.system.arena?.backups.lastArchiveUploadAt).toBe(arenaSyncAt);
    expect(doc.system.arena?.backups.archiveError).toBeUndefined();

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    const vpsCardEnd = html.indexOf('<span class="sys-title">Arena</span>');
    expect(vpsCardEnd).toBeGreaterThan(0);
    const vpsCard = html.slice(0, vpsCardEnd);
    const arenaCard = html.slice(vpsCardEnd);
    expect(vpsCard).toContain('GCS 2h ago');
    expect(vpsCard).toContain('VPS backup pull timed out');
    expect(arenaCard).toContain('GCS 5h ago');
    expect(arenaCard).not.toContain('VPS backup pull timed out');
  });

  test('renders muted GCS pending on pkmn.ai card before first Arena heartbeat', async () => {
    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    const vpsCardEnd = html.indexOf('<span class="sys-title">Arena</span>');
    expect(vpsCardEnd).toBeGreaterThan(0);
    const vpsCard = html.slice(0, vpsCardEnd);
    expect(vpsCard).toContain('<span class="muted">GCS pending</span>');
    expect(vpsCard).not.toContain('GCS none');
  });

  test('renders flagged Audit card below /admin System host cards', async () => {
    const hbRes = await fetch(`${baseUrl}/api/arena/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ARENA_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        idle: true,
        system: makeAuditArenaSys({
          completedAt: now - 300,
          gamesScanned: 410,
          flags: [{
            versionId: 7,
            slug: '0-error',
            version: '1.0.0',
            ladderId: 'gen1ou20261109',
            severity: 'high',
            summary: 'telemetry anomaly',
            detail: 'flagged across 25 battles',
            games: 25,
          }],
        }),
      }),
    });
    expect(hbRes.status).toBe(200);

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(html).toContain('<dt>Audit</dt>');
    expect(html).toContain(
      '<span class="no">410 battles</span> · ' +
      '<span id="admin-audit-age" class="muted">5m ago</span>'
    );
    expect(html).toContain('<span class="sys-title">Audit</span>');
    expect(html).toContain('<th class="num">Battles</th>');
    expect(html).not.toContain('Telemetry Audit');
    expect(html).not.toContain('1 flag');
    expect(html).toContain('telemetry anomaly');
    expect(html).toContain('title="flagged across 25 battles"');
    expect(html).toContain(
      '<a href="/projects/0-error/?v=1.0.0#gen1ou20261109" class="subtle">0 ERROR</a>'
    );
  });

  test('falls back to audit flag slug when agent is not in DB', async () => {
    const hbRes = await fetch(`${baseUrl}/api/arena/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ARENA_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        idle: true,
        system: makeAuditArenaSys({
          completedAt: now - 300,
          gamesScanned: 410,
          flags: [{
            versionId: 99,
            slug: 'ghost-agent',
            version: '0.1.0',
            ladderId: 'gen1ou20261109',
            severity: 'warn',
            summary: 'telemetry anomaly',
            games: 12,
          }],
        }),
      }),
    });
    expect(hbRes.status).toBe(200);

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(html).toContain(
      '<a href="/projects/ghost-agent/?v=0.1.0#gen1ou20261109" class="subtle">ghost-agent</a>'
    );
  });

  test('renders Pools row after Errors before Backups on pkmn.ai card', async () => {
    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    const vpsCardEnd = html.indexOf('<span class="sys-title">Arena</span>');
    const vpsCard = html.slice(0, vpsCardEnd);
    const errorsIdx = vpsCard.indexOf('<dt>Errors</dt>');
    const poolsIdx = vpsCard.indexOf('<dt>Pools</dt>');
    const backupsIdx = vpsCard.indexOf('<dt>Backups</dt>');
    expect(errorsIdx).toBeGreaterThan(0);
    expect(poolsIdx).toBeGreaterThan(errorsIdx);
    expect(backupsIdx).toBeGreaterThan(poolsIdx);
    expect(vpsCard).toContain('vgc.bot');
    expect(vpsCard).toContain('teams');
    expect(vpsCard).not.toContain('Reddit');
  });

  test('renders Audit card when Arena audit reports an error', async () => {
    const hbRes = await fetch(`${baseUrl}/api/arena/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ARENA_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        idle: true,
        system: makeAuditArenaSys({
          completedAt: now - 60,
          gamesScanned: 0,
          flags: [],
          error: 'audit script exited 1',
        }),
      }),
    });
    expect(hbRes.status).toBe(200);

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(html).toContain('<span class="sys-title">Audit</span>');
    expect(html).toContain('audit script exited 1');
  });

  test(
    'exposes diagnostics, /info dots, CPU/faults, staged discard via /admin endpoints',
    async () => {
      const adminCookie = cookieFor('scheibo');
      const nonAdminCookie = cookieFor('pmariglia', 2002);
      const zero = db.getAgentBySlug('0-error')!;
      const fp = db.getAgentBySlug('foul-play')!;

      const v1 = db.createSubmission({
        agentId: zero.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
        sha256: SHA_A,
        ladderIds: ['gen1ou20261109'],
        now,
      });
      db.applySubmissionStatus({
        versionId: v1.id,
        smokeStatus: 'passed',
        smokeDurationMillis: 12000,
        smokeInitMillis: 180,
        smokeTurnMillis: 45,
        smokePeakRam: 512,
        diagnostics: [{
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          turns: 14,
          endReason: 'win',
          durationMillis: 12000,
          battleLog: '|turn|1\n|ai|p1|{"win":0.62}\n|win|0 ERROR',
          p1Stderr: 'p1 ok',
          p2Stderr: 'p2 ok',
          p1CpuCores: 3.2,
          p2CpuCores: 3.1,
          p1PeakRam: 512,
          p2PeakRam: 490,
          infoStatus: 'full',
        }],
        now: now + 5,
      });

      const fpV1 = db.createSubmission({
        agentId: fp.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pmariglia/fp-1.0.0.tar.zst',
        sha256: SHA_B,
        ladderIds: ['gen1ou20261109'],
        now,
      });
      db.applySubmissionStatus({
        versionId: fpV1.id,
        smokeStatus: 'passed',
        diagnostics: [{
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          turns: 10,
          endReason: 'win',
          durationMillis: 8000,
          battleLog: '|turn|1\n|win|Foul Play',
          p1Stderr: 'fp p1 stderr',
          infoStatus: 'none',
        }],
        now: now + 5,
      });

      // Record a match with CPU + invalid-choice forfeit + protocol errors.
      db.recordCompletedMatch({
        match: {
          id: 'gen1ou-0000001',
          ladderId: 'gen1ou20261109',
          p1VersionId: v1.id,
          p2VersionId: fpV1.id,
          seed: '1,2,3,4',
          category: 'LW',
          games: [
            {
              gameNumber: 1,
              seed: '1,2,3,4',
              outcome: 'L',
              turns: 8,
              endReason: 'invalid-choice',
              p1: {peakRam: 512, bankSeconds: 100, meanTurnMillis: 50, cpuCores: 4.8},
              p2: {peakRam: 256, bankSeconds: 120, meanTurnMillis: 40, cpuCores: 1.5},
            },
            {
              gameNumber: 2,
              seed: '1,2,3,4',
              outcome: 'W',
              turns: 18,
              endReason: 'win',
              p1: {peakRam: 640, bankSeconds: 110, meanTurnMillis: 60, cpuCores: 4.8},
              p2: {peakRam: 300, bankSeconds: 130, meanTurnMillis: 45, cpuCores: 1.5},
            },
          ],
          p1Errors: {
            invalidCantMove: 2,
            invalidCantSwitch: 1,
            invalidTarget: 0,
            invalidOther: 0,
            unavailableChoices: 3,
          },
          completedAt: now + 20,
        },
      });

      // Settle v1, refund cooldown, and stage v2 for 0-error.
      now += 30;
      db.refundCooldown('0-error', now);
      db.db.prepare(
        'UPDATE ladder_entries SET ranked_at = ?, matches = 25, se = 20 WHERE version_id = ?'
      ).run(now, v1.id);
      const staged = db.createSubmission({
        agentId: zero.id,
        version: '1.1.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.1.0.tar.zst',
        sha256: SHA_B,
        ladderIds: ['gen1ou20261109'],
        now: now + 5,
      });
      db.applySubmissionStatus({
        versionId: staged.id,
        smokeStatus: 'staged',
        smokeDurationMillis: 9500,
        smokeInitMillis: 140,
        smokeTurnMillis: 32,
        smokePeakRam: 420,
        diagnostics: [{
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          turns: 12,
          endReason: 'win',
          durationMillis: 9500,
          battleLog: '|turn|1\n|ai|p1|{"win":0.58}\n|win|0 ERROR',
          p1Stderr: 'staged p1 stderr',
          p2Stderr: 'staged p2 stderr',
          p1CpuCores: 2.9,
          p2CpuCores: 2.8,
          p1PeakRam: 420,
          p2PeakRam: 410,
          infoStatus: 'partial',
        }],
        now: now + 10,
      });
      const stagedDiag = db.getSmokeDiagnosticsForVersion(staged.id)[0];

      // 1. HTML renders /info dots, CPU telemetry, invalid-choice + proto err, staged state, links.
      const html = await (await fetch(`${baseUrl}/admin/`, {
        headers: {Cookie: adminCookie},
      })).text();
      expect(html).toContain('class="info-dot full yes"');
      expect(html).toContain('class="info-dot partial yes"');
      expect(html).toContain('class="info-dot none muted"');
      expect(html).toContain('4.8 CPU');
      expect(html).toContain('Invalid choice: 1');
      expect(html).toContain('Can&#39;t move: 2');
      expect(html).toContain('Can&#39;t switch: 1');
      expect(html).toContain('<span class="no">1</span>');
      const stagedChipPrefix =
        '<span class="chip chip-warn" ' +
        'title="Staged version 1.1.0 awaiting owner activation or discard">' +
        '1.1.0<span class="info-dot partial yes"';
      expect(html).toContain(stagedChipPrefix);
      expect(html).toContain('PASS</span> <span class="warn">(staged)</span>');
      expect(html).toContain('data-action="discard"');
      expect(html).toContain(`/api/admin/diagnostics/${stagedDiag.id}/stderr`);
      expect(html).toContain(`/api/admin/diagnostics/${stagedDiag.id}/log?download=1`);

      // 2. /admin.json includes stagedCount, entry CPU/faults, and version diagnostic summaries.
      const snap = await (await fetch(`${baseUrl}/admin.json`, {
        headers: {Cookie: adminCookie},
      })).json() as admin.AdminSnapshot;
      expect(snap.health.stagedCount).toBe(1);
      const zeroSnap = snap.agents.find(a => a.agent.slug === '0-error')!;
      expect(zeroSnap.entries[0].meanCpuCores).toBeCloseTo(4.8, 5);
      expect(zeroSnap.entries[0].invalidChoices).toBe(1);
      expect(zeroSnap.entries[0].invalidCantMove).toBe(2);
      expect(zeroSnap.entries[0].smokeInfoStatus).toBe('full');
      const stagedVer = zeroSnap.versions.find(v => v.id === staged.id)!;
      expect(stagedVer.smokeStatus).toBe('staged');
      expect(stagedVer.smokeInfoStatus).toBe('partial');
      expect(stagedVer.diagnostics).toHaveLength(1);

      // 3. Diagnostic log/stderr endpoints enforce admin auth and serve JSON / attachments.
      expect((await fetch(`${baseUrl}/api/admin/diagnostics/${stagedDiag.id}/log`)).status).toBe(
        401
      );
      expect((await fetch(`${baseUrl}/api/admin/diagnostics/${stagedDiag.id}/log`, {
        headers: {Cookie: nonAdminCookie},
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/admin/diagnostics/${stagedDiag.id}/stderr`, {
        headers: {Cookie: nonAdminCookie},
      })).status).toBe(403);

      const logJson = await (await fetch(`${baseUrl}/api/admin/diagnostics/${stagedDiag.id}/log`, {
        headers: {Cookie: adminCookie},
      })).json() as {
        id: number;
        lines: string[];
        p1Lines: string[];
        p2Lines: string[];
        p1CpuCores?: number;
      };
      expect(logJson.id).toBe(stagedDiag.id);
      expect(logJson.lines).toContain('|ai|p1|{"win":0.58}');
      expect(logJson.p1Lines).toContain('|ai|p1|{"win":0.58}');
      expect(logJson.p2Lines).toContain('|ai|p1|{"win":0.58}');
      expect(logJson.p1CpuCores).toBe(2.9);

      const logDownload = await fetch(
        `${baseUrl}/api/admin/diagnostics/${stagedDiag.id}/log?download=1`,
        {headers: {Cookie: adminCookie}}
      );
      expect(logDownload.status).toBe(200);
      expect(logDownload.headers.get('content-disposition')).toContain('0-error-1.1.0-gen1ou.log');
      expect(await logDownload.text()).toContain('|win|0 ERROR');

      const stderrRes = await fetch(
        `${baseUrl}/api/admin/diagnostics/${stagedDiag.id}/stderr`,
        {headers: {Cookie: adminCookie}}
      );
      expect(stderrRes.status).toBe(200);
      const stderrText = await stderrRes.text();
      expect(stderrText).toContain('staged p1 stderr');
      expect(stderrText).toContain('staged p2 stderr');

      // 4. Discard endpoint enforces admin + CSRF, transitions staged -> discarded, frees label.
      expect((await fetch(`${baseUrl}/api/admin/versions/${staged.id}/discard`, {
        method: 'POST',
        headers: {Cookie: nonAdminCookie, 'Content-Type': 'application/json'},
      })).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/admin/versions/${staged.id}/discard`, {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'cross-site',
        },
      })).status).toBe(403);

      const discardRes = await fetch(`${baseUrl}/api/admin/versions/${staged.id}/discard`, {
        method: 'POST',
        headers: {Cookie: adminCookie, 'Content-Type': 'application/json'},
      });
      expect(discardRes.status).toBe(200);
      expect(db.getVersionById(staged.id)?.smokeStatus).toBe('discarded');
      expect(db.isVersionClaimed(zero.id, '1.1.0')).toBe(false);

      // Re-discarding a non-staged version fails with 409.
      const againRes = await fetch(`${baseUrl}/api/admin/versions/${staged.id}/discard`, {
        method: 'POST',
        headers: {Cookie: adminCookie, 'Content-Type': 'application/json'},
      });
      expect(againRes.status).toBe(409);

      const afterHtml = await (await fetch(`${baseUrl}/admin/`, {
        headers: {Cookie: adminCookie},
      })).text();
      expect(afterHtml).toContain('Discarded');
      expect(afterHtml).not.toContain(stagedChipPrefix);
    }
  );

  test(
    'renders /info orbs on Entered pills, tournament sub-table, and /admin.json',
    async () => {
      const adminCookie = cookieFor('scheibo');
      const zero = db.getAgentBySlug('0-error')!;
      const newcomer = db.getAgentBySlug('newcomer')!;
      db.setAgentLadders('newcomer', ['rby'], now);

      const activeSub = db.createSubmission({
        agentId: zero.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
        sha256: SHA_A,
        ladderIds: ['gen1ou20261109'],
        now,
      });
      db.applySubmissionStatus({
        versionId: activeSub.id,
        smokeStatus: 'passed',
        diagnostics: [{
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          turns: 10,
          endReason: 'win',
          durationMillis: 5000,
          battleLog: '|turn|1\n|ai|p1|{"win":0.6}\n|win|0 ERROR',
          infoStatus: 'full',
        }],
        now: now + 1,
      });

      db.refundCooldown('0-error', now + 2);
      db.db.prepare(
        'UPDATE ladder_entries SET ranked_at = ?, matches = 25, se = 20 WHERE version_id = ?'
      ).run(now + 2, activeSub.id);
      const stagedSub = db.createSubmission({
        agentId: zero.id,
        version: '1.1.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/0-error-1.1.0.tar.zst',
        sha256: SHA_B,
        ladderIds: ['gen1ou20261109'],
        now: now + 2,
      });
      db.applySubmissionStatus({
        versionId: stagedSub.id,
        smokeStatus: 'staged',
        diagnostics: [{
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          turns: 10,
          endReason: 'win',
          durationMillis: 5000,
          battleLog: '|turn|1\n|ai|p1|{"win":0.5}\n|win|0 ERROR',
          infoStatus: 'partial',
        }],
        now: now + 3,
      });

      const qSub = db.createSubmission({
        agentId: newcomer.id,
        version: '0.9.0',
        package: 'bundle',
        url: 'https://github.com/rookie/newcomer-0.9.0.tar.zst',
        sha256: SHA_A,
        ladderIds: ['gen1ou20261109'],
        now: now + 4,
      });
      db.applySubmissionStatus({
        versionId: qSub.id,
        smokeStatus: 'passed',
        diagnostics: [{
          ladderId: 'gen1ou20261109',
          format: 'gen1ou',
          turns: 8,
          endReason: 'win',
          durationMillis: 4000,
          battleLog: '|turn|1\n|win|Newcomer',
          infoStatus: 'none',
        }],
        now: now + 5,
      });
      db.quarantineVersion('newcomer', '0.9.0', 'Spot check', now + 6);

      db.upsertTournament({
        id: 't-orb',
        name: 'Tournament #9',
        format: 'gen9ou',
        version: '0.11.0',
        startsAt: now + 86_400,
        status: 'scheduled',
        gamesPerMatchup: 4,
        parallelTables: 2,
        hardware: 'L4',
      });
      const tSub = db.createSubmission({
        agentId: newcomer.id,
        version: '0.9.1',
        package: 'oci',
        url: 'ghcr.io/rookie/newcomer:0.9.1',
        sha256: SHA_B,
        ladderIds: [],
        tournamentIds: ['t-orb'],
        now: now + 7,
      });
      db.applySubmissionStatus({
        versionId: tSub.id,
        smokeStatus: 'passed',
        diagnostics: [{
          tournamentId: 't-orb',
          format: 'gen9ou',
          turns: 10,
          endReason: 'win',
          durationMillis: 5000,
          battleLog: '|turn|1\n|ai|p1|{"win":0.5}\n|win|Newcomer',
          infoStatus: 'partial',
        }],
        now: now + 8,
      });

      const html = await (await fetch(`${baseUrl}/admin/`, {
        headers: {Cookie: adminCookie},
      })).text();
      expect(html).toContain('RBY 1.0.0<span class="info-dot full yes"');
      expect(html).toContain('1.1.0<span class="info-dot partial yes"');
      expect(html).toContain('RBY 0.9.0 [Q]<span class="info-dot none muted"');
      expect(html).toContain('Tournament #9<span class="info-dot partial yes"');
      expect(html).toContain('<code>0.9.1</code><span class="info-dot partial yes"');

      const snap = await (await fetch(`${baseUrl}/admin.json`, {
        headers: {Cookie: adminCookie},
      })).json() as admin.AdminSnapshot;
      const newcomerSnap = snap.agents.find(a => a.agent.slug === 'newcomer')!;
      expect(newcomerSnap.tournaments[0].smokeInfoStatus).toBe('partial');
    }
  );

  test('/admin SSE script invokes pkmnTime.localize instead of removed helper', async () => {
    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(html).toContain('pkmnTime');
    expect(html).toContain('.localize(');
    expect(html).not.toContain('localizeTimestamps(');
  });

  test('HEAD /api/admin/stream closes with private no-store without leaking client', async () => {
    const res = await fetch(`${baseUrl}/api/admin/stream`, {
      method: 'HEAD',
      headers: {Cookie: cookieFor('scheibo')},
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('private, no-store, no-transform');
    expect(adminHandle.getAdminStreamCount()).toBe(0);
  });

  test('hides Projects pager at <= 25 rows and server-side paginates past 25', async () => {
    const cookie = cookieFor('scheibo');
    const smallHtml = await (await fetch(`${baseUrl}/admin/`, {headers: {Cookie: cookie}})).text();
    expect(smallHtml).toContain('class="pager hide" id="projects-pager"');

    // Insert 25 additional agents (28 total) so Projects spans 2 pages of 25.
    const insertAgent = db.db.prepare(
      `INSERT INTO agents (slug, name, status, updated_at)
       VALUES (?, ?, 'pending', ?)`
    );
    for (let i = 1; i <= 25; i++) {
      const num = String(i).padStart(2, '0');
      insertAgent.run(`z-agent-${num}`, `Z Agent ${num}`, now);
    }

    const html = await (await fetch(`${baseUrl}/admin/`, {headers: {Cookie: cookie}})).text();
    expect(html).toContain('Projects (<span id="projects-total">28</span>)');
    expect(html).toContain('class="pager" id="projects-pager"');
    expect(html).toContain('Page 1 of 2 (28 projects)');
    expect(html).toContain('Z Agent 22');
    expect(html).not.toContain('Z Agent 23');

    const snapshot = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: cookie},
    })).json() as admin.AdminSnapshot;
    expect(snapshot.agents).toHaveLength(25);
    expect(snapshot.totalAgents).toBe(28);

    const p2Res = await fetch(`${baseUrl}/api/admin/projects.json?page=2&limit=25`, {
      headers: {Cookie: cookie},
    });
    expect(p2Res.status).toBe(200);
    const p2 = await p2Res.json() as {
      page: number;
      pageSize: number;
      total: number;
      totalPages: number;
      hasPrev: boolean;
      hasNext: boolean;
      projects: admin.AdminAgentItem[];
      rowsHtml: string;
    };
    expect(p2.page).toBe(2);
    expect(p2.pageSize).toBe(25);
    expect(p2.total).toBe(28);
    expect(p2.totalPages).toBe(2);
    expect(p2.hasPrev).toBe(true);
    expect(p2.hasNext).toBe(false);
    expect(p2.projects.map(p => p.agent.slug)).toEqual(['z-agent-23', 'z-agent-24', 'z-agent-25']);
    expect(p2.rowsHtml).toContain('Z Agent 23');
    expect(p2.rowsHtml).toContain('Z Agent 25');
    expect(p2.rowsHtml).toContain('data-detail-for="z-agent-23"');

    const badPage = await fetch(`${baseUrl}/api/admin/projects.json?page=0`, {
      headers: {Cookie: cookie},
    });
    expect(badPage.status).toBe(400);
    const badLimit = await fetch(`${baseUrl}/api/admin/projects.json?limit=500`, {
      headers: {Cookie: cookie},
    });
    expect(badLimit.status).toBe(400);
  });

  test('enforces auth, admin role, or CSRF rejection across all admin routes',
    async () => {
      const nonAdminCookie = cookieFor('pmariglia', 2002);
      const adminCookie = cookieFor('scheibo');
      const postEndpoints = [
        {path: '/api/admin/agents/newcomer/ladders', body: {slot: 'rby', qualified: true}},
        {path: '/api/admin/agents/newcomer/refund-cooldown', body: {}},
        {path: '/api/admin/agents/newcomer/smoke-limit', body: {unlimited: true}},
        {
          path: '/api/admin/agents/foul-play/pools/gen9championsvgc2026regmc/wipe',
          body: {},
        },
        {path: '/api/admin/versions/1/discard', body: {}},
        {path: '/api/admin/versions/1/wipe', body: {}},
        {path: '/api/admin/versions/0-error/1.0/quarantine', body: {reason: 'test'}},
        {path: '/api/admin/versions/0-error/1.0/unquarantine', body: {}},
        {path: '/api/admin/ladders/gen1ou20261109/entries/0-error/1.0/retire', body: {}},
        {path: '/api/admin/ladders/weights', body: {weights: {gen1ou20261109: 100}}},
        {path: '/api/admin/ladders/gen1ou20261109/agent-weights', body: {clearAll: true}},
        {path: '/api/admin/ladders/gen1ou20261109/status', body: {status: 'settling'}},
      ];
      for (const ep of postEndpoints) {
        const unauth = await fetch(`${baseUrl}${ep.path}`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(ep.body),
        });
        expect(unauth.status).toBe(401);

        const nonAdmin = await fetch(`${baseUrl}${ep.path}`, {
          method: 'POST',
          headers: {Cookie: nonAdminCookie, 'Content-Type': 'application/json'},
          body: JSON.stringify(ep.body),
        });
        expect(nonAdmin.status).toBe(403);

        const csrf = await fetch(`${baseUrl}${ep.path}`, {
          method: 'POST',
          headers: {
            Cookie: adminCookie,
            'Content-Type': 'application/json',
            'Sec-Fetch-Site': 'cross-site',
          },
          body: JSON.stringify(ep.body),
        });
        expect(csrf.status).toBe(403);
      }

      const getEndpoints = [
        '/admin/index.json',
        '/api/admin/stream',
        '/api/admin/projects.json',
        '/api/admin/wiki-edits.json',
        '/api/admin/diagnostics/1/log',
        '/api/admin/diagnostics/1/stderr',
      ];
      for (const ep of getEndpoints) {
        expect((await fetch(`${baseUrl}${ep}`)).status).toBe(401);
        expect((await fetch(`${baseUrl}${ep}`, {headers: {Cookie: nonAdminCookie}})).status)
          .toBe(403);
      }
    });

  test('wipes an upcoming unplayed version via admin API while blocking live-ladder versions',
    async () => {
      const adminCookie = cookieFor('scheibo');
      db.db.prepare("UPDATE ladders SET status = 'upcoming' WHERE id = 'gen3ou20261109'").run();
      const a1 = db.getAgentBySlug('0-error')!;
      const a2 = db.getAgentBySlug('foul-play')!;
      const a3 = db.getAgentBySlug('newcomer')!;
      db.setAgentLadders('newcomer', ['rby'], now);
      const vUpcoming = db.createSubmission({
        agentId: a1.id,
        version: '0.1',
        package: 'bundle',
        url: 'https://example.com/0-error-0.1.tar.zst',
        sha256: SHA_A,
        ladderIds: ['gen3ou20261109'],
        now,
      });
      const vLiveUnplayed = db.createSubmission({
        agentId: a2.id,
        version: '1.0',
        package: 'bundle',
        url: 'https://example.com/fp-1.0.tar.zst',
        sha256: SHA_B,
        ladderIds: ['gen1ou20261109'],
        now,
      });
      const vStaged = db.createSubmission({
        agentId: a3.id,
        version: '0.2',
        package: 'bundle',
        url: 'https://example.com/newcomer-0.2.tar.zst',
        sha256: SHA_A,
        ladderIds: ['gen1ou20261109'],
        now,
      });
      db.applySubmissionStatus({versionId: vUpcoming.id, smokeStatus: 'passed', now: now + 10});
      db.applySubmissionStatus({versionId: vLiveUnplayed.id, smokeStatus: 'passed', now: now + 10});
      db.applySubmissionStatus({versionId: vStaged.id, smokeStatus: 'staged', now: now + 10});

      const htmlRes = await fetch(`${baseUrl}/admin`, {headers: {Cookie: adminCookie}});
      const html = await htmlRes.text();
      expect(html).toContain(`data-action="wipe" data-version-id="${vUpcoming.id}"`);
      expect(html).toContain(`data-action="wipe" data-version-id="${vStaged.id}"`);
      expect(html).not.toContain(`data-action="wipe" data-version-id="${vLiveUnplayed.id}"`);

      const blocked = await fetch(`${baseUrl}/api/admin/versions/${vLiveUnplayed.id}/wipe`, {
        method: 'POST',
        headers: {Cookie: adminCookie, 'Content-Type': 'application/json'},
        body: '{}',
      });
      expect(blocked.status).toBe(409);
      expect(db.getVersionById(vLiveUnplayed.id)).toBeDefined();

      const okUpcoming = await fetch(`${baseUrl}/api/admin/versions/${vUpcoming.id}/wipe`, {
        method: 'POST',
        headers: {Cookie: adminCookie, 'Content-Type': 'application/json'},
        body: '{}',
      });
      expect(okUpcoming.status).toBe(200);
      expect(db.getVersionById(vUpcoming.id)).toBeUndefined();

      const okStaged = await fetch(`${baseUrl}/api/admin/versions/${vStaged.id}/wipe`, {
        method: 'POST',
        headers: {Cookie: adminCookie, 'Content-Type': 'application/json'},
        body: '{}',
      });
      expect(okStaged.status).toBe(200);
      expect(db.getVersionById(vStaged.id)).toBeUndefined();
    });

  test('renders saved-pool Wipe button only when pools ladder is upcoming without active teams',
    async () => {
      const adminCookie = cookieFor('scheibo');
      const vgcId = 'gen9championsvgc2026regmc';
      const fp = db.getAgentBySlug('foul-play')!;
      const teams = Array.from({length: 20}, (_, i) => `Team${i + 1}|`);
      db.replaceSavedTeams(vgcId, fp.id, teams, now);

      const activeHtml = await (await fetch(`${baseUrl}/admin`, {
        headers: {Cookie: adminCookie},
      })).text();
      expect(activeHtml).toContain('VGC (Reg M-C): 20/20 teams (saved)');
      expect(activeHtml).not.toContain('data-action="wipe-pool"');

      db.db.prepare("UPDATE ladders SET status = 'upcoming' WHERE id = ?").run(vgcId);
      const upcomingHtml = await (await fetch(`${baseUrl}/admin`, {
        headers: {Cookie: adminCookie},
      })).text();
      expect(upcomingHtml).toContain('VGC (Reg M-C): 20/20 teams (saved)');
      expect(upcomingHtml).toContain(
        `data-action="wipe-pool" data-agent="foul-play" data-ladder="${vgcId}"`
      );
    });

  test('wipes upcoming saved pool teams via admin API', async () => {
    const adminCookie = cookieFor('scheibo');
    const vgcId = 'gen9championsvgc2026regmc';
    const fp = db.getAgentBySlug('foul-play')!;
    const teams = Array.from({length: 20}, (_, i) => `Team${i + 1}|`);
    db.db.prepare("UPDATE ladders SET status = 'upcoming' WHERE id = ?").run(vgcId);
    db.replaceSavedTeams(vgcId, fp.id, teams, now);

    const res = await fetch(`${baseUrl}/api/admin/agents/foul-play/pools/${vgcId}/wipe`, {
      method: 'POST',
      headers: {Cookie: adminCookie, 'Content-Type': 'application/json'},
      body: '{}',
    });
    expect(res.status).toBe(200);
    const data = await res.json() as {ok: boolean; wipedCount: number; ladderId: string};
    expect(data).toMatchObject({ok: true, wipedCount: 20, ladderId: vgcId});
    expect(db.getTeamsForAgentLadder(vgcId, fp.id)).toEqual([]);
  });

  test('rejects admin API pool wipe on an active ladder with 409', async () => {
    const adminCookie = cookieFor('scheibo');
    const vgcId = 'gen9championsvgc2026regmc';
    const fp = db.getAgentBySlug('foul-play')!;
    const teams = Array.from({length: 20}, (_, i) => `Team${i + 1}|`);
    db.replaceSavedTeams(vgcId, fp.id, teams, now);

    const res = await fetch(`${baseUrl}/api/admin/agents/foul-play/pools/${vgcId}/wipe`, {
      method: 'POST',
      headers: {Cookie: adminCookie, 'Content-Type': 'application/json'},
      body: '{}',
    });
    expect(res.status).toBe(409);
    expect(db.getTeamsForAgentLadder(vgcId, fp.id, 'saved')).toHaveLength(20);
  });

  test('renders aggregate 24h match total in Ladders header', async () => {
    const adminCookie = cookieFor('scheibo');
    const zero = db.getAgentBySlug('0-error')!;
    const fp = db.getAgentBySlug('foul-play')!;
    const vZero = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA_A,
      ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
      now: now - 48 * 3600,
    });
    db.applySubmissionStatus({versionId: vZero.id, smokeStatus: 'passed', now: now - 48 * 3600});
    const vFp = db.createSubmission({
      agentId: fp.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp-1.0.0.tar.zst',
      sha256: SHA_B,
      ladderIds: ['gen1ou20261109', 'gen3ou20261109'],
      now: now - 48 * 3600,
    });
    db.applySubmissionStatus({versionId: vFp.id, smokeStatus: 'passed', now: now - 48 * 3600});

    const addMatch = (id: string, ladderId: string, completedAt: number) => {
      db.recordCompletedMatch({
        match: {
          id,
          ladderId,
          p1VersionId: vZero.id,
          p2VersionId: vFp.id,
          seed: '1,2,3,4',
          category: 'WW',
          games: [
            {
              gameNumber: 1,
              seed: '1,2,3,4',
              outcome: 'W',
              turns: 12,
              endReason: 'win',
              p1: {peakRam: 256, bankSeconds: 120, meanTurnMillis: 40},
              p2: {peakRam: 256, bankSeconds: 120, meanTurnMillis: 40},
            },
            {
              gameNumber: 2,
              seed: '1,2,3,4',
              outcome: 'W',
              turns: 14,
              endReason: 'win',
              p1: {peakRam: 256, bankSeconds: 120, meanTurnMillis: 40},
              p2: {peakRam: 256, bankSeconds: 120, meanTurnMillis: 40},
            },
          ],
          completedAt,
        },
      });
    };

    addMatch('rby-old', 'gen1ou20261109', now - 36 * 3600);
    addMatch('rby-recent', 'gen1ou20261109', now - 3600);
    addMatch('adv-recent', 'gen3ou20261109', now - 1800);

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: adminCookie},
    })).text();
    expect(html).toContain('>2/3</span>');

    const snap = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: adminCookie},
    })).json() as admin.AdminSnapshot;
    expect(snap.matches24h).toBe(2);
    expect(snap.totalMatches).toBe(3);
  });

  test('renders 24h diagnostic run summary in Projects header', async () => {
    const adminCookie = cookieFor('scheibo');
    const zero = db.getAgentBySlug('0-error')!;
    const fp = db.getAgentBySlug('foul-play')!;
    db.setAgentLadders('newcomer', ['rby'], now - 48 * 3600);
    const newcomer = db.getAgentBySlug('newcomer')!;

    const vFail = db.createSubmission({
      agentId: zero.id,
      version: '0.1.0-bad',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-bad.tar.zst',
      sha256: SHA_A,
      ladderIds: ['gen1ou20261109'],
      now: now - 3 * 3600,
    });
    db.applySubmissionStatus({
      versionId: vFail.id,
      smokeStatus: 'failed',
      smokeError: 'Boot error',
      now: now - 3 * 3600 + 10,
    });

    const vPass = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA_B,
      ladderIds: ['gen1ou20261109'],
      now: now - 2 * 3600,
    });
    db.applySubmissionStatus({
      versionId: vPass.id,
      smokeStatus: 'passed',
      now: now - 2 * 3600 + 10,
    });

    const vStaged = db.createSubmission({
      agentId: fp.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp-1.0.0.tar.zst',
      sha256: SHA_A,
      ladderIds: ['gen1ou20261109'],
      now: now - 3600,
    });
    db.applySubmissionStatus({
      versionId: vStaged.id,
      smokeStatus: 'staged',
      now: now - 3600 + 10,
    });

    db.createSubmission({
      agentId: newcomer.id,
      version: '0.1.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/newcomer-0.1.0.tar.zst',
      sha256: SHA_B,
      ladderIds: ['gen1ou20261109'],
      now: now - 600,
    });

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: adminCookie},
    })).text();
    expect(html).toContain('>3 runs (1 fail) · 1 activated</span>');
    expect(html).toContain(
      'Runs: Foul Play 1.0.0 (staged), 0 ERROR 1.0.0, 0 ERROR 0.1.0-bad (failed)'
    );
    expect(html).toContain('Activated: 0 ERROR 1.0.0');
    expect(html).not.toMatch(/<th[^>]*class="[^"]*c-age[^"]*"[^>]*>\s*Wait\s*<\/th>/);

    const snap = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: adminCookie},
    })).json() as admin.AdminSnapshot;
    expect(snap.submissions).toMatchObject({
      submitted24h: 4,
      smokeRuns24h: 3,
      smokePassed24h: 2,
      smokeFailed24h: 1,
      activated24h: 1,
      pendingCount: 1,
      stagedCount: 1,
      totalActivated: 1,
    });
  });

  test('omits failure count in Projects header when no diagnostic runs failed', async () => {
    const adminCookie = cookieFor('scheibo');
    const zero = db.getAgentBySlug('0-error')!;
    const vPass = db.createSubmission({
      agentId: zero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-error-1.0.0.tar.zst',
      sha256: SHA_A,
      ladderIds: ['gen1ou20261109'],
      now: now - 3600,
    });
    db.applySubmissionStatus({versionId: vPass.id, smokeStatus: 'passed', now: now - 3500});

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: adminCookie},
    })).text();
    expect(html).toContain('>1 run · 1 activated</span>');
    expect(html).toContain('Runs: 0 ERROR 1.0.0');
    expect(html).toContain('Activated: 0 ERROR 1.0.0');
    expect(html).not.toContain('fail)');
  });

  test('renders configured smoke cadence variants in Arena System card', async () => {
    const adminCookie = cookieFor('scheibo');

    const defaultHtml = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: adminCookie},
    })).text();
    expect(defaultHtml).toContain('Smoke 1/match');

    db.setSmokeCadence({maxPerCycle: 1, everyCycles: 5}, now);
    const throttledHtml = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: adminCookie},
    })).text();
    expect(throttledHtml).toContain('Smoke 1/5 matches');

    db.setSmokeCadence({maxPerCycle: 3, everyCycles: 1}, now + 1);
    const burstHtml = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: adminCookie},
    })).text();
    expect(burstHtml).toContain('Smoke 3/match');

    db.setSmokeCadence({maxPerCycle: 0, everyCycles: 1}, now + 2);
    const pausedHtml = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: adminCookie},
    })).text();
    expect(pausedHtml).toContain('class="warn"');
    expect(pausedHtml).toContain('Smoke paused');

    const snap = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: adminCookie},
    })).json() as admin.AdminSnapshot;
    expect(snap.health.smokeCadence).toEqual({maxPerCycle: 0, everyCycles: 1});
  });

  test('streams configured smoke cadence over /api/admin/stream', async () => {
    const adminCookie = cookieFor('scheibo');
    db.setSmokeCadence({maxPerCycle: 2, everyCycles: 5}, now);

    const ctrl = new AbortController();
    const streamRes = await fetch(`${baseUrl}/api/admin/stream`, {
      headers: {Cookie: adminCookie},
      signal: ctrl.signal,
    });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let eventData: Record<string, unknown> | undefined;
    while (!eventData) {
      const {value, done} = await reader.read();
      if (done) break;
      buf += decoder.decode(value, {stream: true});
      const idx = buf.indexOf('\n\n');
      if (idx !== -1) {
        const dataLine = buf.slice(0, idx).split('\n').find(l => l.startsWith('data: '));
        if (dataLine) eventData = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
      }
    }
    ctrl.abort();

    expect(eventData?.smokeCadence).toEqual({maxPerCycle: 2, everyCycles: 5});
    expect(String(eventData?.cardsHtml)).toContain('Smoke 2/5 matches');
  });

  test('renders None in System Updates row when no updates are pending', () => {
    const base = admin.buildAdminSnapshot(db, 'scheibo', arenaHandle, now);
    const snap: admin.AdminSnapshot = {
      ...base,
      system: {
        ...base.system,
        vps: {
          ...base.system.vps,
          updates: {pending: 0, security: 0, rebootRequired: false, checkedAt: now},
        },
      },
    };
    const html = admin.renderAdminPage({snapshot: snap, allLadders: db.getLadders()});
    expect(html).toContain('<dt>Updates</dt><dd><span class="yes"');
    expect(html).toContain('>None</span>');
    expect(html).not.toContain('Up to date');
  });

  test('renders non-error admin feedback banners in regular text style', () => {
    const snap = admin.buildAdminSnapshot(db, 'scheibo', arenaHandle, now);
    const html = admin.renderAdminPage({snapshot: snap, allLadders: db.getLadders()});
    expect(html).toMatch(/<script defer src="\/assets\/client-admin\.[0-9a-f]{8}\.js"><\/script>/);
    const js = bundleClient('client-admin');
    expect(js).toContain('"admin-feedback no":"admin-feedback"');
    expect(js).not.toContain('"admin-feedback yes"');
  });

  test('renders empty smoke queue section with link from Arena system card', async () => {
    const adminCookie = cookieFor('scheibo');
    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: adminCookie},
    })).text();
    expect(html).toContain('id="smoke-queue"');
    expect(html).toContain('Smoke Queue (0)');
    expect(html).toContain('No smoke tests queued or running.');
    expect(html).toContain('href="#smoke-queue"');
    expect(html).toContain('Queue 0 queued');

    const snap = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: adminCookie},
    })).json() as admin.AdminSnapshot;
    expect(snap.health.runningSmokeTests).toEqual([]);
    expect(snap.health.pendingSubmissions).toEqual([]);
  });

  test('renders running smoke tests before FIFO queued submissions', async () => {
    const adminCookie = cookieFor('scheibo');
    const zero = db.getAgentBySlug('0-error')!;
    const foulPlay = db.getAgentBySlug('foul-play')!;
    const newcomer = db.getAgentBySlug('newcomer')!;
    const devZero = db.getDevelopersForAgent(zero.id)[0];
    const devFoul = db.getDevelopersForAgent(foulPlay.id)[0];
    const devNew = db.getDevelopersForAgent(newcomer.id)[0];
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const adv = db.getCurrentLadders().find(l => l.slot === 'adv')!;
    db.upsertTournament({
      id: '3',
      name: 'Tournament #3: Gen 9 OU BO3',
      format: 'gen9ou',
      version: '0.11.0',
      gamesPerMatchup: 1,
      batchSize: 1,
      parallelTables: 1,
      hardware: '4 vCPU',
      status: 'scheduled',
      startsAt: now + 86400,
    });

    const vQueuedFirst = db.createSubmission({
      agentId: foulPlay.id,
      developerId: devFoul.id,
      version: '2.0.0',
      package: 'oci',
      url: 'ghcr.io/pmariglia/foul-play:2.0.0',
      sha256: SHA_A,
      ladderIds: [adv.id],
      now: now - 300,
    });
    const vRunning = db.createSubmission({
      agentId: zero.id,
      developerId: devZero.id,
      version: '1.3.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-ERROR/releases/download/v1.3.0/agent.tar.zst',
      sha256: SHA_B,
      ladderIds: [rby.id, adv.id],
      now: now - 180,
    });
    const vQueuedSecond = db.createSubmission({
      agentId: newcomer.id,
      developerId: devNew.id,
      version: '0.1.0',
      package: 'oci',
      url: 'ghcr.io/rookie/newcomer:0.1.0',
      sha256: SHA_A,
      ladderIds: [],
      tournamentIds: ['3'],
      now: now - 60,
    });

    arenaHandle.setLiveDiagnostic({
      versionId: vRunning.id,
      agentId: zero.id,
      agentSlug: zero.slug,
      agentName: zero.name,
      version: vRunning.version,
      format: rby.format,
      targetName: rby.name,
      phase: 'battle',
      turn: 14,
      activeSlot: 'p1',
      turnStartedAt: now - 2,
      turnBudgetSeconds: 150,
      incrementSeconds: 15,
      p1: {name: '0 ERROR (P1)', version: '1.3.0', bankSeconds: 141, thinking: true, peakRam: 612},
      p2: {name: '0 ERROR (P2)', version: '1.3.0', bankSeconds: 144, thinking: false, peakRam: 598},
      lines: ['|turn|14'],
      startedAt: now - 45,
    });

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: adminCookie},
    })).text();
    const regIdx = html.indexOf('<section id="registrations"');
    const smokeIdx = html.indexOf('<section id="smoke-queue"');
    const projIdx = html.indexOf('<section id="projects"');
    expect(regIdx).toBeGreaterThan(-1);
    expect(smokeIdx).toBeGreaterThan(regIdx);
    expect(projIdx).toBeGreaterThan(smokeIdx);
    const smokeSection = html.slice(smokeIdx, projIdx);
    expect(smokeSection).toContain('Smoke Queue (3)');
    expect(smokeSection).not.toContain('section-meta');
    expect(smokeSection).not.toContain('class="warn">Queued');
    expect(smokeSection).toContain('<td>Queued <span class="muted">#1</span></td>');
    expect(smokeSection).toContain(`${rby.name} · Turn 14 ·`);
    expect(smokeSection).toContain('45s');
    expect(smokeSection).toContain('612 MiB peak');
    expect(smokeSection).toContain('P1 141s · P2 144s');
    expect(smokeSection).toContain('Gen 9 OU (Bo3)');
    expect(smokeSection).toContain('#1');
    expect(smokeSection).toContain('#2');
    expect(smokeSection).not.toContain('#3');

    // Running row precedes queued #1 (Foul Play), which precedes queued #2 (Newcomer).
    const idxZero = smokeSection.indexOf('0 ERROR');
    const idxFoul = smokeSection.indexOf('Foul Play');
    const idxNew = smokeSection.indexOf('Newcomer');
    expect(idxZero).toBeGreaterThan(-1);
    expect(idxFoul).toBeGreaterThan(idxZero);
    expect(idxNew).toBeGreaterThan(idxFoul);

    // Arena system card reflects running + queued split.
    expect(html).toContain(
      '1 running</span><span class="muted">, </span><span class="warn">2 queued'
    );

    const snap = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: adminCookie},
    })).json() as admin.AdminSnapshot;
    expect(snap.health.runningSmokeTests).toHaveLength(1);
    expect(snap.health.runningSmokeTests[0]).toMatchObject({
      versionId: vRunning.id,
      agentSlug: '0-error',
      version: '1.3.0',
      package: 'bundle',
      targetName: rby.name,
      phase: 'battle',
      turn: 14,
      p1: {bankSeconds: 141},
      p2: {bankSeconds: 144},
      peakRam: 612,
      startedAt: now - 45,
    });
    expect(snap.health.pendingSubmissions.map(p => p.versionId)).toEqual([
      vQueuedFirst.id,
      vRunning.id,
      vQueuedSecond.id,
    ]);
    expect(snap.health.pendingSubmissions[0].package).toBe('oci');
    expect(snap.health.pendingSubmissions[0].submittedAt).toBe(now - 300);
  });

  test('renders Init phase in smoke queue table', () => {
    const zero = db.getAgentBySlug('0-error')!;
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    arenaHandle.setLiveDiagnostic({
      versionId: 901,
      agentId: zero.id,
      agentSlug: zero.slug,
      agentName: zero.name,
      version: '1.4.0',
      format: rby.format,
      targetName: rby.name,
      phase: 'init',
      turn: 0,
      turnStartedAt: now - 5,
      turnBudgetSeconds: 60,
      incrementSeconds: 0,
      p1: {name: '0 ERROR (P1)', version: '1.4.0', bankSeconds: 150, thinking: true},
      p2: {name: '0 ERROR (P2)', version: '1.4.0', bankSeconds: 150, thinking: false},
      lines: [],
      startedAt: now - 5,
    });

    const snap = admin.buildAdminSnapshot(db, 'scheibo', arenaHandle, now);
    const html = admin.renderAdminPage({snapshot: snap, allLadders: db.getLadders()});
    expect(html).toContain('>Init ·');
  });

  test('renders Preview phase in smoke queue table', () => {
    const foulPlay = db.getAgentBySlug('foul-play')!;
    arenaHandle.setLiveDiagnostic({
      versionId: 902,
      agentId: foulPlay.id,
      agentSlug: foulPlay.slug,
      agentName: foulPlay.name,
      version: '2.2.0',
      format: 'gen9ou',
      targetName: 'SV',
      phase: 'preview',
      turn: 0,
      turnStartedAt: now - 2,
      turnBudgetSeconds: 90,
      incrementSeconds: 15,
      p1: {name: 'Foul Play (P1)', version: '2.2.0', bankSeconds: 90, thinking: true},
      p2: {name: 'Foul Play (P2)', version: '2.2.0', bankSeconds: 90, thinking: false},
      lines: ['|teampreview'],
      startedAt: now - 10,
    });

    const snap = admin.buildAdminSnapshot(db, 'scheibo', arenaHandle, now);
    const html = admin.renderAdminPage({snapshot: snap, allLadders: db.getLadders()});
    expect(html).toContain('>Preview ·');
  });

  const openAdminStream = async (adminCookie: string) => {
    const ctrl = new AbortController();
    const streamRes = await fetch(`${baseUrl}/api/admin/stream`, {
      headers: {Cookie: adminCookie},
      signal: ctrl.signal,
    });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const readNextEvent = async (): Promise<{event: string; data: Record<string, unknown>}> => {
      for (;;) {
        const idx = buf.indexOf('\n\n');
        if (idx !== -1) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const lines = chunk.split('\n');
          const eventLine = lines.find(l => l.startsWith('event: '));
          const dataLine = lines.find(l => l.startsWith('data: '));
          if (eventLine && dataLine) {
            return {
              event: eventLine.slice(7),
              data: JSON.parse(dataLine.slice(6)) as Record<string, unknown>,
            };
          }
        }
        const {value, done} = await reader.read();
        if (done) throw new Error('SSE stream ended unexpectedly');
        buf += decoder.decode(value, {stream: true});
      }
    };
    return {readNextEvent, close: () => ctrl.abort()};
  };

  const seedPendingZeroSubmission = () => {
    const zero = db.getAgentBySlug('0-error')!;
    const devZero = db.getDevelopersForAgent(zero.id)[0];
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const sub = db.createSubmission({
      agentId: zero.id,
      developerId: devZero.id,
      version: '1.5.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/0-ERROR/releases/download/v1.5.0/agent.tar.zst',
      sha256: SHA_A,
      ladderIds: [rby.id],
      now: now - 20,
    });
    return {zero, rby, sub};
  };

  test('includes initial smoke queue HTML in /api/admin/stream system snapshot', async () => {
    seedPendingZeroSubmission();
    const stream = await openAdminStream(cookieFor('scheibo'));
    try {
      const initEv = await stream.readNextEvent();
      expect(initEv.event).toBe('system');
      expect(String(initEv.data.smokeQueueHtml)).toContain('Smoke Queue (1)');
      expect(String(initEv.data.smokeQueueHtml)).toContain('Queued');
    } finally {
      stream.close();
    }
  });

  test('streams immediate smoke-queue SSE update on diagnostic-live start', async () => {
    const {zero, rby, sub} = seedPendingZeroSubmission();
    const stream = await openAdminStream(cookieFor('scheibo'));
    try {
      await stream.readNextEvent();
      const liveRes = await fetch(`${baseUrl}/api/arena/diagnostic-live`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ARENA_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          versionId: sub.id,
          agentId: zero.id,
          agentSlug: zero.slug,
          agentName: zero.name,
          version: sub.version,
          format: rby.format,
          targetName: rby.name,
          phase: 'battle',
          turn: 3,
          turnStartedAt: now,
          turnBudgetSeconds: 150,
          incrementSeconds: 15,
          p1: {name: '0 ERROR (P1)', version: '1.5.0', bankSeconds: 148, thinking: true},
          p2: {name: '0 ERROR (P2)', version: '1.5.0', bankSeconds: 150, thinking: false},
          lines: ['|turn|3'],
        }),
      });
      expect(liveRes.status).toBe(200);

      const startEv = await stream.readNextEvent();
      expect(startEv.event).toBe('smoke-queue');
      expect(String(startEv.data.innerHtml)).toContain('Running');
      expect(String(startEv.data.innerHtml)).toContain('Turn 3');
      expect(String(startEv.data.queueLineHtml)).toContain('1 running');
    } finally {
      stream.close();
    }
  });

  test('clears live diagnostic on submission-status SSE update', async () => {
    const {zero, rby, sub} = seedPendingZeroSubmission();
    arenaHandle.setLiveDiagnostic({
      versionId: sub.id,
      agentId: zero.id,
      agentSlug: zero.slug,
      agentName: zero.name,
      version: sub.version,
      format: rby.format,
      targetName: rby.name,
      phase: 'battle',
      turn: 3,
      turnStartedAt: now,
      turnBudgetSeconds: 150,
      incrementSeconds: 15,
      p1: {name: '0 ERROR (P1)', version: '1.5.0', bankSeconds: 148, thinking: true},
      p2: {name: '0 ERROR (P2)', version: '1.5.0', bankSeconds: 150, thinking: false},
      lines: ['|turn|3'],
    });
    const stream = await openAdminStream(cookieFor('scheibo'));
    try {
      await stream.readNextEvent();
      const doneRes = await fetch(`${baseUrl}/api/arena/submission-status`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ARENA_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          versionId: sub.id,
          smokeStatus: 'staged',
          smokeDurationMillis: 4500,
          smokeInitMillis: 120,
          smokeTurnMillis: 30,
          smokePeakRam: 400,
        }),
      });
      expect(doneRes.status).toBe(200);

      const doneEv = await stream.readNextEvent();
      expect(doneEv.event).toBe('smoke-queue');
      expect(String(doneEv.data.innerHtml)).toContain('Smoke Queue (0)');
      expect(String(doneEv.data.innerHtml)).toContain('No smoke tests queued or running.');
      expect(String(doneEv.data.queueLineHtml)).toContain('1 staged');
      expect(arenaHandle.getLiveDiagnostics()).toEqual([]);
    } finally {
      stream.close();
    }
  });

  test('streams immediate smoke-queue SSE update on admin staged discard', async () => {
    const {sub} = seedPendingZeroSubmission();
    db.applySubmissionStatus({
      versionId: sub.id,
      smokeStatus: 'staged',
      smokeDurationMillis: 4500,
      now,
    });
    const adminCookie = cookieFor('scheibo');
    const stream = await openAdminStream(adminCookie);
    try {
      await stream.readNextEvent();
      const discardRes = await fetch(`${baseUrl}/api/admin/versions/${sub.id}/discard`, {
        method: 'POST',
        headers: {Cookie: adminCookie},
      });
      expect(discardRes.status).toBe(200);

      const discardEv = await stream.readNextEvent();
      expect(discardEv.event).toBe('smoke-queue');
      expect(String(discardEv.data.queueLineHtml)).not.toContain('staged');
    } finally {
      stream.close();
    }
  });

  test('renders LIVE chip and expandable detail row on active ladder in /admin', async () => {
    const sv = db.getCurrentLadders().find(l => l.slot === 'sv')!;
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    arenaHandle.setLiveState({
      stale: false,
      updatedAt: now,
      live: {
        heartbeatSeq: 64,
        matchId: 'gen9ou-0009997',
        ladderId: sv.id,
        slot: 'sv',
        format: sv.format,
        game: 2,
        phase: 'battle',
        turn: 24,
        activeSlot: 'p1',
        startedAt: now - 252,
        turnStartedAt: now - 5,
        turnBudgetSeconds: 132,
        incrementSeconds: 10,
        summaries: [{
          winnerSlot: 'p2',
          turns: 34,
          endReason: 'timeout',
        }],
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.2.0',
          bankSeconds: 132,
          lastTurnMillis: 390,
          meanTurnMillis: 415,
          ram: 1090,
          cpuCores: 2.9,
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.4.0',
          bankSeconds: 126,
          lastTurnMillis: 360,
          meanTurnMillis: 375,
          ram: 920,
          cpuCores: 2.2,
        },
      },
    });

    const adminCookie = cookieFor('scheibo');
    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: adminCookie},
    })).text();
    const tbodyIdx = html.indexOf('<tbody id="ladders-tbody">');
    const tbodyEnd = html.indexOf('</tbody>', tbodyIdx);
    expect(tbodyIdx).toBeGreaterThan(-1);
    const laddersHtml = html.slice(tbodyIdx, tbodyEnd);

    // Every ladder row is expandable (for Status/Sim/Anchor/Cache/Next details); non-live rows
    // keep the LIVE chip hidden and an empty live slot.
    expect(laddersHtml).toContain(`class="ladder-row" data-ladder-id="${rby.id}"`);
    const rbyRowIdx = laddersHtml.indexOf(`data-ladder-id="${rby.id}"`);
    const rbyDetailIdx = laddersHtml.indexOf(`data-ladder-detail="${rby.id}"`);
    const rbyDetailEnd = laddersHtml.indexOf('</tr>', rbyDetailIdx);
    expect(laddersHtml.slice(rbyRowIdx, rbyDetailIdx)).toContain('class="row-toggle"');
    expect(laddersHtml.slice(rbyRowIdx, rbyDetailIdx))
      .toContain('class="live-pill ladder-live-pill hide"');
    expect(laddersHtml.slice(rbyDetailIdx, rbyDetailEnd))
      .toContain('<div class="ladder-live-slot"></div>');
    expect(laddersHtml.slice(rbyDetailIdx, rbyDetailEnd))
      .toContain('class="ladder-meta-slot detail-kv"');

    // Live ladder row is expandable with visible LIVE chip and hidden detail row.
    const svRowIdx = laddersHtml.indexOf(`data-ladder-id="${sv.id}"`);
    const svDetailIdx = laddersHtml.indexOf(`data-ladder-detail="${sv.id}"`);
    expect(svRowIdx).toBeGreaterThan(-1);
    expect(svDetailIdx).toBeGreaterThan(svRowIdx);
    const svRowHtml = laddersHtml.slice(svRowIdx, svDetailIdx);
    expect(svRowHtml).toContain('aria-expanded="false"');
    expect(svRowHtml).toContain('class="live-pill ladder-live-pill"');
    expect(svRowHtml).toContain('LIVE');
    expect(svRowHtml).toContain('/arena/ladders/sv/');

    const svDetailEnd = laddersHtml.indexOf('</tr>', svDetailIdx);
    const liveBox = laddersHtml.slice(svDetailIdx, svDetailEnd);
    expect(liveBox).toContain('class="live-panel"');
    expect(liveBox).toContain('class="live-header"');
    expect(liveBox).toContain('class="live-g1"');
    expect(liveBox).toContain('class="slots-grid"');
    expect(liveBox).toContain('class="slot-card running"');
    expect(liveBox).toContain('class="slot-card paused"');
    expect(liveBox).toContain('0 ERROR');
    expect(liveBox).toContain('1.2.0');
    expect(liveBox).toContain('Foul Play');
    expect(liveBox).toContain('1.4.0');
    expect(liveBox).toContain('Game 2 / 2');
    expect(liveBox).toContain('Turn 24');
    expect(liveBox).toContain('Elapsed <span id="live-elapsed">4m 12s</span>');
    expect(liveBox).toContain(`&quot;startedAt&quot;:${now - 252}`);
    expect(liveBox).toContain('Updated <span id="hb-age">');
    expect(liveBox).toContain('href="/arena/battles/"');
    expect(liveBox).toContain('gen9ou-0009997');
    expect(liveBox).toContain('● RUNNING');
    expect(liveBox).not.toContain('PAUSED');
    expect(liveBox).toContain('1,090 MiB');
    expect(liveBox).toContain('2.9 CPU');
    expect(liveBox).toContain('415 ms/turn');
    expect(liveBox).toContain('id="bank-p1">126s</strong>');
    expect(liveBox).toContain('920 MiB');
    expect(liveBox).toContain('2.2 CPU');
    expect(liveBox).toContain('375 ms/turn');
    expect(liveBox).toContain('id="bank-p2">127s</strong>');
    expect(liveBox).toContain('34 turns');

    const snap = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: adminCookie},
    })).json() as admin.AdminSnapshot;
    expect(snap.liveBattle).toMatchObject({
      matchId: 'gen9ou-0009997',
      ladderId: sv.id,
      slot: 'sv',
      game: 2,
      turn: 24,
      activeSlot: 'p1',
      startedAt: now - 252,
      summaries: [{winnerSlot: 'p2', turns: 34, endReason: 'timeout'}],
      p1: {slug: '0-error', ram: 1090, cpuCores: 2.9, meanTurnMillis: 415},
      p2: {slug: 'foul-play', ram: 920, cpuCores: 2.2, meanTurnMillis: 375},
    });
  });

  const seedSlotP1Matches = () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const sv = db.getCurrentLadders().find(l => l.slot === 'sv')!;
    const zero = db.getAgentBySlug('0-error')!;
    const fp = db.getAgentBySlug('foul-play')!;
    db.setAgentLadders(zero.id, ['rby', 'sv']);
    db.setAgentLadders(fp.id, ['rby', 'sv']);
    const v1 = db.createSubmission({
      agentId: zero.id,
      version: '9.0.0',
      package: 'bundle',
      url: 'https://example.com/zero-9.0.0.tar.gz',
      sha256: 'a'.repeat(64),
      ladderIds: [rby.id, sv.id],
      now: now - 7200,
    });
    const v2 = db.createSubmission({
      agentId: fp.id,
      version: '9.0.0',
      package: 'bundle',
      url: 'https://example.com/fp-9.0.0.tar.gz',
      sha256: 'b'.repeat(64),
      ladderIds: [rby.id, sv.id],
      now: now - 7200,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now - 7100});
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: now - 7100});

    const record = (id: string, ladderId: string, g1: 'W' | 'L', g2: 'W' | 'L', offset: number) => {
      const seed = `1,2,3,${offset}`;
      db.recordCompletedMatch({
        match: {
          id,
          ladderId,
          p1VersionId: v1.id,
          p2VersionId: v2.id,
          seed,
          category: `${g1}${g2}`,
          games: [
            {
              gameNumber: 1,
              seed,
              outcome: g1,
              turns: 20,
              endReason: 'win',
              p1: {peakRam: 200, bankSeconds: 140, initMillis: 100, meanTurnMillis: 50},
              p2: {peakRam: 200, bankSeconds: 140, initMillis: 100, meanTurnMillis: 50},
            },
            {
              gameNumber: 2,
              seed,
              outcome: g2,
              turns: 20,
              endReason: 'win',
              p1: {peakRam: 200, bankSeconds: 140, initMillis: 100, meanTurnMillis: 50},
              p2: {peakRam: 200, bankSeconds: 140, initMillis: 100, meanTurnMillis: 50},
            },
          ],
          completedAt: now - offset,
        },
      });
    };

    // RBY: 10 WL + 2 WW -> 12 matches, slot P1 = 22/24 = 91.7%, p = 2/1024 = 0.001953 (class 'no')
    for (let i = 0; i < 10; i++) record(`p1-rby-wl-${i}`, rby.id, 'W', 'L', 100 + i);
    for (let i = 0; i < 2; i++) record(`p1-rby-ww-${i}`, rby.id, 'W', 'W', 200 + i);
    // SV: 2 WL + 2 LW -> 4 matches, slot P1 = 4/8 = 50.0%, p = 1.00 (class 'muted')
    for (let i = 0; i < 2; i++) record(`p1-sv-wl-${i}`, sv.id, 'W', 'L', 300 + i);
    for (let i = 0; i < 2; i++) record(`p1-sv-lw-${i}`, sv.id, 'L', 'W', 400 + i);
    return {rby, sv};
  };

  test('exposes per-ladder slot P1 McNemar stats on /admin.json', async () => {
    const {rby, sv} = seedSlotP1Matches();
    const snap = await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: cookieFor('scheibo')},
    }).then(r => r.json()) as admin.AdminSnapshot;

    const rbyItem = snap.ladders.find(l => l.ladder.id === rby.id)!;
    const svItem = snap.ladders.find(l => l.ladder.id === sv.id)!;
    expect(rbyItem.slotP1).toMatchObject({matches: 12, score: 22, wl: 10, lw: 0});
    expect(rbyItem.slotP1?.winPercent).toBeCloseTo((22 / 24) * 100, 6);
    expect(rbyItem.slotP1?.pValue).toBeCloseTo(2 / 1024, 10);
    expect(svItem.slotP1).toMatchObject({
      matches: 4,
      score: 4,
      wl: 2,
      lw: 2,
      winPercent: 50,
      pValue: 1,
    });
    expect(snap.slotP1).toMatchObject({matches: 16, score: 26, wl: 12, lw: 2});
    expect(snap.slotP1?.winPercent).toBeCloseTo(81.25, 6);
    expect(snap.slotP1?.pValue).toBeCloseTo(ratings.exactSlotP1PValue(12, 2)!, 10);
  });

  test('renders slot P1 diagnostics in /admin Ladders table', async () => {
    seedSlotP1Matches();
    const html = await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    }).then(r => r.text());

    expect(html).toContain('P1 81.3% (p=0.013)');
    expect(html).toContain('(~1 in 77 by chance)');
    expect(html).toContain('91.7% <span class="slot-p1-p no">(p&lt;0.01)</span>');
    expect(html).toContain('50.0% <span class="slot-p1-p muted">(p=1.00)</span>');
    expect(html).toContain('Slot P1:');
    expect(html).toContain('10 WL / 0 LW · p=0.0020, ~1 in 512');
    expect(html).toContain('colspan="6"');
  });

  const renderSlotP1CasesHtml = (): string => {
    const snap = admin.buildAdminSnapshot(db, 'scheibo', arenaHandle, now);
    const makeStats = (winPercent: number, pValue?: number): ratings.SlotP1Stats => ({
      matches: 100,
      score: winPercent * 2,
      winPercent,
      wl: 60,
      lw: 40,
      ...(pValue !== undefined ? {pValue} : {}),
    });
    const cases: ratings.SlotP1Stats[] = [
      makeStats(57.1, 0.063),
      makeStats(58.4, 0.048),
      makeStats(61.2, 0.023),
      makeStats(65.0, 0.0071),
      makeStats(50.0, undefined),
    ];
    for (let i = 0; i < cases.length && i < snap.ladders.length; i++) {
      snap.ladders[i] = {...snap.ladders[i], slotP1: cases[i]};
    }
    return admin.renderAdminPage({snapshot: snap, allLadders: db.getLadders()});
  };

  test('uses fixed-width compact p-values in top-level Ladders P1 cells', () => {
    const html = renderSlotP1CasesHtml();
    expect(html).toContain('57.1% <span class="slot-p1-p muted">(p=0.06)</span>');
    expect(html).toContain('58.4% <span class="slot-p1-p warn">(p&lt;0.05)</span>');
    expect(html).toContain('61.2% <span class="slot-p1-p warn">(p=0.02)</span>');
    expect(html).toContain('65.0% <span class="slot-p1-p no">(p&lt;0.01)</span>');
    expect(html).toContain('50.0% <span class="slot-p1-p" aria-hidden="true"></span>');
  });

  test('preserves exact p-values in Ladders P1 expanded details', () => {
    const html = renderSlotP1CasesHtml();
    expect(html).toContain('· p=0.063, ~1 in 16)');
    expect(html).toContain('· p=0.048, ~1 in 21)');
    expect(html).toContain('· p=0.023, ~1 in 43)');
    expect(html).toContain('· p=0.0071, ~1 in 141)');
  });

  test('formats extreme McNemar slot P1 chance odds as less than 1 in 1,000,000', () => {
    const snap = admin.buildAdminSnapshot(db, 'scheibo', arenaHandle, now);
    const extreme: ratings.SlotP1Stats = {
      matches: 25,
      score: 50,
      winPercent: 100,
      wl: 25,
      lw: 0,
      pValue: ratings.exactSlotP1PValue(25, 0)!,
    };
    snap.slotP1 = extreme;
    snap.ladders[0] = {...snap.ladders[0], slotP1: extreme};
    const html = admin.renderAdminPage({snapshot: snap, allLadders: db.getLadders()});
    expect(html).toContain('&lt;1 in 1,000,000');
    expect(html).not.toContain('&gt;1 in 1,000,000');
  });

  test('renders actual game count in /admin slot P1 tooltip when games differs from 2x', () => {
    const snap = admin.buildAdminSnapshot(db, 'scheibo', arenaHandle, now);
    const bo3SlotP1: ratings.SlotP1Stats = {
      matches: 10,
      games: 27,
      score: 15,
      winPercent: 55.6,
      wl: 0,
      lw: 0,
    };
    snap.slotP1 = bo3SlotP1;
    snap.ladders[0] = {...snap.ladders[0], slotP1: bo3SlotP1};
    const html = admin.renderAdminPage({snapshot: snap, allLadders: db.getLadders()});
    expect(html).toContain('(27 games)');
    expect(html).not.toContain('(20 games)');
  });

  test('rounds provisional SE up to avoid displaying SE 30 on /admin', () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const zero = db.getAgentBySlug('0-error')!;
    db.setAgentLadders(zero.id, ['rby']);
    const ver = db.createSubmission({
      agentId: zero.id,
      version: '9.1.0',
      package: 'bundle',
      url: 'https://example.com/zero-9.1.0.tar.gz',
      sha256: 'c'.repeat(64),
      ladderIds: [rby.id],
      now: now - 3600,
    });
    db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'passed', now: now - 3500});
    const snap = admin.buildAdminSnapshot(db, 'scheibo', arenaHandle, now);
    const item = snap.agents.find(a => a.agent.id === zero.id)!;
    item.entries[0] = {...item.entries[0], se: 30.3, rankedAt: undefined};
    const html = admin.renderAdminPage({snapshot: snap, allLadders: db.getLadders()});
    expect(html).toContain('(SE 31)');
    expect(html).not.toContain('(SE 30)');
  });

  test('hides LIVE chips when idle or stale and renders init phase', () => {
    const idleSnap = admin.buildAdminSnapshot(db, 'scheibo', arenaHandle, now);
    expect(idleSnap.liveBattle).toBeUndefined();
    const idleHtml = admin.renderAdminPage({snapshot: idleSnap, allLadders: db.getLadders()});
    const idleTbodyStart = idleHtml.indexOf('<tbody id="ladders-tbody">');
    const idleTbody = idleHtml.slice(idleTbodyStart, idleHtml.indexOf('</tbody>', idleTbodyStart));
    expect(idleTbody).not.toContain('ladder-live-row');
    expect(idleTbody).not.toContain('class="live-pill ladder-live-pill"');
    expect(idleTbody).not.toContain('class="live-panel"');

    const vgc = db.getCurrentLadders().find(l => l.slot === 'vgc')!;
    arenaHandle.setLiveState({
      stale: true,
      updatedAt: now - 1000,
      live: {
        heartbeatSeq: 3,
        matchId: 'vgc-stale',
        ladderId: vgc.id,
        format: vgc.format,
        game: 1,
        turn: 5,
        turnStartedAt: now - 1000,
        turnBudgetSeconds: 45,
        incrementSeconds: 0,
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 400,
          lastTurnMillis: 100,
          meanTurnMillis: 100,
          ram: 500,
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 400,
          lastTurnMillis: 100,
          meanTurnMillis: 100,
          ram: 500,
        },
      },
    });
    const staleSnap = admin.buildAdminSnapshot(db, 'scheibo', arenaHandle, now);
    expect(staleSnap.liveBattle).toBeUndefined();

    // Init phase: renders INITIALIZING badge, /ready label, and preserves bankSeconds.
    arenaHandle.setLiveState({
      stale: false,
      updatedAt: now,
      live: {
        heartbeatSeq: 1,
        matchId: 'vgc-init-1',
        ladderId: vgc.id,
        format: vgc.format,
        game: 1,
        phase: 'init',
        turn: 0,
        activeSlot: 'p2',
        startedAt: now - 12,
        turnStartedAt: now - 10,
        turnBudgetSeconds: 60,
        incrementSeconds: 0,
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 420,
          lastTurnMillis: 0,
          meanTurnMillis: 0,
          ram: 512,
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 420,
          lastTurnMillis: 0,
          meanTurnMillis: 0,
          ram: 640,
        },
      },
    });
    const initSnap = admin.buildAdminSnapshot(db, 'scheibo', arenaHandle, now);
    const initHtml = admin.renderAdminPage({snapshot: initSnap, allLadders: db.getLadders()});
    expect(initHtml).toContain('Game 1 / 2');
    expect(initHtml).toContain('· Initializing');
    expect(initHtml).toContain('● INITIALIZING');
    expect(initHtml).toContain('id="turn-p2" class="yes">10s</strong>');
    expect(initHtml).toContain('id="bank-p2">420s</strong>');
  });

  test('strips pools viewer/info on /admin live panel while showing HP orbs', async () => {
    const vgc = db.getCurrentLadders().find(l => l.slot === 'vgc')!;
    const res = await fetch(`${baseUrl}/api/arena/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ARENA_SECRET}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        heartbeatSeq: 99,
        matchId: 'vgc-privacy-1',
        ladderId: vgc.id,
        format: vgc.format,
        game: 1,
        phase: 'battle',
        turn: 4,
        activeSlot: 'p1',
        startedAt: now - 30,
        turnStartedAt: now - 2,
        turnBudgetSeconds: 45,
        incrementSeconds: 0,
        viewer: {
          lines: ['|poke|p1|SecretSpecies, L50|'],
          p1: {pokemon: [{condition: '100/200', active: true}]},
          p2: {pokemon: [{condition: '0 fnt', active: true}]},
        },
        p1: {
          slug: '0-error',
          name: '0 ERROR',
          version: '1.0.0',
          bankSeconds: 420,
          lastTurnMillis: 100,
          meanTurnMillis: 100,
          ram: 512,
          info: {win: 0.64, depth: 8, nodes: 50000},
        },
        p2: {
          slug: 'foul-play',
          name: 'Foul Play',
          version: '1.0.0',
          bankSeconds: 420,
          lastTurnMillis: 100,
          meanTurnMillis: 100,
          ram: 512,
        },
      }),
    });
    expect(res.status).toBe(200);
    const snap = admin.buildAdminSnapshot(db, 'scheibo', arenaHandle, now);
    expect(snap.liveBattle?.coarseTelemetry).toBe(true);
    expect(snap.liveBattle?.p1.pokemon).toEqual([{percent: 50, color: 'yellow'}]);
    expect(snap.liveBattle?.p2.pokemon).toEqual([{percent: 0, color: 'fainted'}]);
    expect(snap.liveBattle?.p1.info?.depth).toBeUndefined();
    expect(snap.liveBattle?.p1.info?.nodes).toBeUndefined();
    expect(snap.liveBattle?.p1.info?.win).toBeGreaterThanOrEqual(0.55);
    expect(snap.liveBattle?.p1.info?.win).toBeLessThanOrEqual(0.73);
    const html = admin.renderAdminPage({snapshot: snap, allLadders: db.getLadders()});
    expect(html).not.toContain('SecretSpecies');
    expect(html).not.toContain('50.0k');
    expect(html).toContain('class="hp-orb yellow"');
    expect(html).toContain('class="hp-orb fainted"');
  });

  function seedRbyPairWithScheduler(withScheduler = true) {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const zero = db.getAgentBySlug('0-error')!;
    const fp = db.getAgentBySlug('foul-play')!;
    const devZero = db.getDevelopersForAgent(zero.id)[0];
    const devFp = db.getDevelopersForAgent(fp.id)[0];
    const v1 = db.createSubmission({
      agentId: zero.id,
      developerId: devZero.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://example.com/z.tar.zst',
      sha256: SHA_A,
      ladderIds: [rby.id],
      now: now - 60,
    });
    const v2 = db.createSubmission({
      agentId: fp.id,
      developerId: devFp.id,
      version: '2.0.0',
      package: 'bundle',
      url: 'https://example.com/f.tar.zst',
      sha256: SHA_B,
      ladderIds: [rby.id],
      now: now - 50,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now - 40});
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: now - 40});
    if (withScheduler) {
      arenaHandle.setSchedulerSnapshot({
        globalMatchCount: 5,
        lastMatchByLadder: {[rby.id]: 3},
        hotVersionIds: [v1.id],
        unavailableVersionIds: [],
      });
    }
    return {rby, v1, v2};
  }

  test('renders condensed 6-column Ladders table with matchmaking & slot P1', async () => {
    seedRbyPairWithScheduler(true);
    const cookie = cookieFor('scheibo');
    const html = await (await fetch(`${baseUrl}/admin/`, {headers: {Cookie: cookie}})).text();
    const secIdx = html.indexOf('<section id="ladders">');
    const secEnd = html.indexOf('</section>', secIdx);
    const laddersSec = html.slice(secIdx, secEnd);
    const thead = /<thead>([\s\S]*?)<\/thead>/.exec(laddersSec)?.[1] ?? '';
    const headers = [...thead.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map(
      m => m[1].replace(/<[^>]+>/g, '').trim()
    );
    expect(headers).toEqual(['Ladder', 'Entrants', 'Wait', 'Next', 'P1', 'Matches']);
    expect(laddersSec).toContain('>2/4</td>');
    expect(laddersSec).toContain('0 ERROR');
    expect(laddersSec).toContain('Foul Play');
    expect(laddersSec).toContain('class="ladder-meta-slot detail-kv"');
    expect(laddersSec).toContain(
      '<span class="muted">Cache:</span> 1 hot / 1 cold'
    );
    expect(laddersSec).toContain('<span class="muted">Next:</span>');
  });

  test('exposes ladder matchmaking metadata on /admin.json', async () => {
    const {rby} = seedRbyPairWithScheduler(true);
    const cookie = cookieFor('scheibo');
    const snap = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: cookie},
    })).json() as admin.AdminSnapshot;
    const rbyItem = snap.ladders.find(l => l.ladder.id === rby.id)!;
    expect(rbyItem.matchmaking).toBeDefined();
    expect(rbyItem.matchmaking!.hasResidency).toBe(true);
    expect(rbyItem.matchmaking!.wait).toBe(2);
    expect(rbyItem.matchmaking!.hotCount).toBe(1);
    expect(rbyItem.matchmaking!.coldCount).toBe(1);
    expect(rbyItem.matchmaking!.next?.breakdown.residency).toBeCloseTo(1.05, 6);
  });

  test('omits Cache residency counts on /admin/ before runner heartbeat arrives', async () => {
    seedRbyPairWithScheduler(false);
    const cookie = cookieFor('scheibo');
    const html = await (await fetch(`${baseUrl}/admin/`, {headers: {Cookie: cookie}})).text();
    const secIdx = html.indexOf('<section id="ladders">');
    const secEnd = html.indexOf('</section>', secIdx);
    const laddersSec = html.slice(secIdx, secEnd);
    expect(laddersSec).not.toContain('<span class="muted">Cache:</span>');
  });

  test('streams live battle HTML on /api/admin/stream heartbeat transitions', async () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const stream = await openAdminStream(cookieFor('scheibo'));
    try {
      const initEv = await stream.readNextEvent();
      expect(initEv.event).toBe('system');
      expect(initEv.data.liveBattleHtml).toBe('');
      expect(initEv.data.liveBattle).toBeUndefined();

      const liveRes = await fetch(`${baseUrl}/api/arena/heartbeat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ARENA_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          heartbeatSeq: 1,
          matchId: 'rby-live-sse',
          ladderId: rby.id,
          format: rby.format,
          game: 1,
          phase: 'battle',
          turn: 7,
          activeSlot: 'p1',
          startedAt: now - 42,
          turnStartedAt: now - 3,
          turnBudgetSeconds: 150,
          incrementSeconds: 15,
          p1: {
            slug: '0-error',
            name: '0 ERROR',
            version: '1.0.0',
            bankSeconds: 145,
            lastTurnMillis: 120,
            meanTurnMillis: 110,
            ram: 640,
            cpuCores: 1.5,
          },
          p2: {
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.0.0',
            bankSeconds: 150,
            lastTurnMillis: 90,
            meanTurnMillis: 95,
            ram: 512,
          },
        }),
      });
      expect(liveRes.status).toBe(200);

      const startEv = await stream.readNextEvent();
      expect(startEv.event).toBe('system');
      expect(String(startEv.data.liveBattleHtml)).toContain('class="live-panel"');
      expect(String(startEv.data.liveBattleHtml)).toContain('rby-live-sse');
      expect(String(startEv.data.liveBattleHtml)).toContain('Turn 7');
      expect(String(startEv.data.liveBattleHtml)).toContain('640 MiB');
      expect(String(startEv.data.liveBattleHtml)).toContain('1.5 CPU');

      const idleRes = await fetch(`${baseUrl}/api/arena/heartbeat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ARENA_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({idle: true}),
      });
      expect(idleRes.status).toBe(200);

      const idleEv = await stream.readNextEvent();
      expect(idleEv.event).toBe('system');
      expect(idleEv.data.liveBattleHtml).toBe('');
      expect(idleEv.data.liveBattle).toBeUndefined();
    } finally {
      stream.close();
    }
  });

  test('omits live-pick-reason from admin live panel', async () => {
    const {rby} = seedRbyPairWithScheduler(true);
    const stream = await openAdminStream(cookieFor('scheibo'));
    try {
      await stream.readNextEvent();
      const liveRes = await fetch(`${baseUrl}/api/arena/heartbeat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ARENA_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          heartbeatSeq: 2,
          matchId: 'rby-live-nopick',
          ladderId: rby.id,
          format: rby.format,
          game: 1,
          phase: 'battle',
          turn: 3,
          activeSlot: 'p1',
          startedAt: now - 12,
          turnStartedAt: now - 2,
          turnBudgetSeconds: 150,
          incrementSeconds: 15,
          pick: {
            info: 0.016,
            focus: 1.35,
            repeat: 0.49,
            aging: 1.10,
            residency: 1.15,
            score: 0.0134,
            pairMatches: 7,
            seDiffElo: 82,
            variance: 0.48,
          },
          p1: {
            slug: '0-error',
            name: '0 ERROR',
            version: '1.0.0',
            bankSeconds: 145,
            lastTurnMillis: 120,
            meanTurnMillis: 110,
            ram: 640,
          },
          p2: {
            slug: 'foul-play',
            name: 'Foul Play',
            version: '1.0.0',
            bankSeconds: 150,
            lastTurnMillis: 90,
            meanTurnMillis: 95,
            ram: 512,
          },
        }),
      });
      expect(liveRes.status).toBe(200);

      const ev = await stream.readNextEvent();
      expect(String(ev.data.liveBattleHtml)).toContain('class="live-panel"');
      expect(String(ev.data.liveBattleHtml)).not.toContain('live-pick-reason');

      const html = await (await fetch(`${baseUrl}/admin/`, {
        headers: {Cookie: cookieFor('scheibo')},
      })).text();
      const secIdx = html.indexOf('<section id="ladders">');
      const secEnd = html.indexOf('</section>', secIdx);
      const laddersSec = html.slice(secIdx, secEnd);
      expect(laddersSec).not.toContain('live-pick-reason');
      expect(laddersSec).toContain('<span class="muted">Next:</span>');
    } finally {
      stream.close();
    }
  });

  test('streams updated ladder rows over /api/admin/stream', async () => {
    const {rby} = seedRbyPairWithScheduler(true);
    const stream = await openAdminStream(cookieFor('scheibo'));
    try {
      const initEv = await stream.readNextEvent();
      expect(initEv.event).toBe('system');
      expect(initEv.data.laddersTotal).toBeUndefined();
      expect(String(initEv.data.laddersMetaHtml)).toContain('>0/0</span>');
      const initRows = String(initEv.data.laddersRowsHtml);
      expect(initRows).toContain(`data-ladder-id="${rby.id}"`);
      expect(initRows).toContain('<span class="muted">Next:</span>');
      expect(initRows).toContain('1 hot / 1 cold');
      expect(initRows).not.toContain('class="live-panel"');

      const nextRes = await fetch(`${baseUrl}/api/arena/heartbeat`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ARENA_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          idle: true,
          scheduler: {
            globalMatchCount: 15,
            lastMatchByLadder: {[rby.id]: 10},
            hotVersionIds: [],
            unavailableVersionIds: [],
          },
        }),
      });
      expect(nextRes.status).toBe(200);

      const updEv = await stream.readNextEvent();
      expect(updEv.event).toBe('system');
      const updRows = String(updEv.data.laddersRowsHtml);
      expect(updRows).toContain('>5/4</td>');
      expect(updRows).toContain('0 hot / 2 cold');
      expect(updRows).toMatch(/Score \d+\.\d/);
    } finally {
      stream.close();
    }
  });

  test('includes metaHtml in /api/admin/projects.json', async () => {
    const res = await fetch(`${baseUrl}/api/admin/projects.json?page=1&limit=25`, {
      headers: {Cookie: cookieFor('scheibo')},
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {metaHtml?: string; rowsHtml?: string};
    expect(body.metaHtml).toContain('id="projects-meta"');
    expect(body.metaHtml).toContain('activated');
    expect(body.rowsHtml).toContain('data-agent-row=');
  });

  test('streams projects SSE event when notifyProjects is called', async () => {
    const stream = await openAdminStream(cookieFor('scheibo'));
    try {
      const initEv = await stream.readNextEvent();
      expect(initEv.event).toBe('system');
      adminHandle.notifyProjects(true);
      const ev = await stream.readNextEvent();
      expect(ev.event).toBe('projects');
      expect(typeof ev.data.generatedAt).toBe('number');
    } finally {
      stream.close();
    }
  });

  test('broadcasts SSE updates on ladder qualification toggle', async () => {
    const cookie = cookieFor('scheibo');
    const stream = await openAdminStream(cookie);
    try {
      const initEv = await stream.readNextEvent();
      expect(initEv.event).toBe('system');

      const res = await fetch(`${baseUrl}/api/admin/agents/0-error/ladders`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: baseUrl,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({slot: 'adv', qualified: true}),
      });
      expect(res.status).toBe(200);

      const ev1 = await stream.readNextEvent();
      const ev2 = await stream.readNextEvent();
      const events = [ev1.event, ev2.event].sort();
      expect(events).toEqual(['projects', 'system']);
      const sysEv = ev1.event === 'system' ? ev1 : ev2;
      expect(String(sysEv.data.laddersRowsHtml)).toContain('eligible');
    } finally {
      stream.close();
    }
  });

  test('scopes live battle timer ticks to the active .live-panel row', async () => {
    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(html).toMatch(/<script defer src="\/assets\/client-admin\.[0-9a-f]{8}\.js"><\/script>/);
    expect(bundleClient('client-admin')).toContain('tr.ladder-live-detail:not(.hide) .live-panel');
  });

  test('renders typed confirmation dialog outside projects tbody for all destructive actions',
    async () => {
      const html = await (await fetch(`${baseUrl}/admin/`, {
        headers: {Cookie: cookieFor('scheibo')},
      })).text();
      expect(html).toContain('id="admin-confirm-dialog"');
      expect(html).toContain('id="admin-confirm-reason"');
      const js = bundleClient('client-admin');
      expect(js).toContain('Confirm retire');
      expect(js).toContain('Confirm discard');
      expect(js).toContain('Confirm wipe');
      expect(js).toContain('Confirm quarantine');
      expect(js).toContain('Confirm unquarantine');
      expect(html).not.toContain('inline-confirm');
    });

  test('tracks in-flight ladder checkbox toggles with dataset.pending', async () => {
    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(html).toMatch(/<script defer src="\/assets\/client-admin\.[0-9a-f]{8}\.js"><\/script>/);
    const js = bundleClient('client-admin');
    expect(js).toContain('.dataset.pending="1"');
    expect(js).toContain('.dataset.pending)');
  });

  test('weights a settled ladder to 100% via /api/admin/ladders/weights using slot IDs',
    async () => {
      const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
      db.rotateLadder({
        oldLadderId: rby.id,
        archivedName: 'RBY (Season 1)',
        next: {id: 'gen1ou20261201', name: 'RBY (Season 2)'},
        now: now - 10,
      });
      expect(db.isLadderSettled(db.getLadder(rby.id)!)).toBe(true);

      const weightRes = await fetch(`${baseUrl}/api/admin/ladders/weights`, {
        method: 'POST',
        headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
        body: JSON.stringify({weights: {[rby.id]: 100}}),
      });
      expect(weightRes.status).toBe(200);
      expect(db.getLadderWeights()).toEqual({[rby.id]: 100});

      const html = await (await fetch(`${baseUrl}/admin/`, {
        headers: {Cookie: cookieFor('scheibo')},
      })).text();
      // Primary ladder rows strictly show slot IDs; full season name appears in detail drawer.
      expect(html).not.toContain('<strong>RBY (Season 1)</strong></a>');
      expect(html).toContain('<strong>RBY</strong></a>');
      expect(html).toContain('RBY (Season 1)');
      expect(html).toContain('<span class="status-tag settled">settled</span>');
      expect(html).toContain('<span class="status-tag">upcoming</span>');
      expect(html).toContain('100%</span>');
      expect(html).not.toContain('>settling</span>');
      // Paused rows are dimmed with `secondary`.
      expect(html).toContain('class="ladder-row secondary"');
      expect(html).toContain(`data-ladder-weight="${rby.id}"`);
      expect(html).toContain(`data-ladder-weight-save="${rby.id}"`);
      expect(html).toContain('data-ladder-status-action="archived"');
      // 100% preset uses typed confirmation dialog.
      expect(bundleClient('client-admin')).toContain('Confirm 100%');
      // Aging does not factor into pick breakdowns when normal pool is 0%.
      expect(html).not.toContain('class="c-age"');
    });

  function seedTwoActiveRbyEntrants(suffix: string) {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const a1 = db.getAgentBySlug('0-error')!;
    const a2 = db.getAgentBySlug('foul-play')!;
    db.setAgentLadders(a1.id, ['rby'], now - 20);
    db.setAgentLadders(a2.id, ['rby'], now - 20);
    const v1 = db.createSubmission({
      agentId: a1.id,
      version: `9.${suffix}.1`,
      package: 'bundle',
      url: 'https://example.com/a1.tar.zst',
      sha256: '1'.repeat(64),
      ladderIds: [rby.id],
      now: now - 15,
    });
    const v2 = db.createSubmission({
      agentId: a2.id,
      version: `9.${suffix}.2`,
      package: 'bundle',
      url: 'https://example.com/a2.tar.zst',
      sha256: '2'.repeat(64),
      ladderIds: [rby.id],
      now: now - 14,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: now - 10});
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: now - 9});
    return {rby, v1, v2};
  }

  test('archiving a settling ladder clears its matchmaking weight', async () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    db.rotateLadder({
      oldLadderId: rby.id,
      archivedName: 'RBY (Season 1)',
      next: {id: 'gen1ou20261201', name: 'RBY'},
      now: now - 10,
    });
    db.setLadderWeights({[rby.id]: 100}, now - 5);

    const res = await fetch(
      `${baseUrl}/api/admin/ladders/${encodeURIComponent(rby.id)}/status`,
      {
        method: 'POST',
        headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
        body: JSON.stringify({status: 'archived'}),
      }
    );
    expect(res.status).toBe(200);
    expect(db.getLadder(rby.id)!.status).toBe('archived');
    expect(db.getLadderWeights()).toEqual({});
  });

  test('clears ladder weights via /api/admin/ladders/weights with null entry', async () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    db.setLadderWeights({[rby.id]: 50}, now - 5);
    const res = await fetch(`${baseUrl}/api/admin/ladders/weights`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({weights: {[rby.id]: null}}),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ok: true, weights: {}});
    expect(db.getLadderWeights()).toEqual({});
  });

  test('sets per-ladder entrant weights via /api/admin/ladders/:id/agent-weights', async () => {
    const {rby, v1, v2} = seedTwoActiveRbyEntrants('1');
    const res = await fetch(
      `${baseUrl}/api/admin/ladders/${encodeURIComponent(rby.id)}/agent-weights`,
      {
        method: 'POST',
        headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
        body: JSON.stringify({weights: {[v1.id]: 70, [v2.id]: 30}}),
      }
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      ladderId: rby.id,
      weights: {[v1.id]: 70, [v2.id]: 30},
    });
    expect(db.getLadderAgentWeights(rby.id)).toEqual({[v1.id]: 70, [v2.id]: 30});
  });

  test('clears per-ladder entrant weights via /api/admin/ladders/:id/agent-weights', async () => {
    const {rby, v1, v2} = seedTwoActiveRbyEntrants('2');
    db.setLadderAgentWeights(rby.id, {[v1.id]: 70, [v2.id]: 30});
    const clearRes = await fetch(
      `${baseUrl}/api/admin/ladders/${encodeURIComponent(rby.id)}/agent-weights`,
      {
        method: 'POST',
        headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
        body: JSON.stringify({clearAll: true}),
      }
    );
    expect(clearRes.status).toBe(200);
    expect(db.getLadderAgentWeights(rby.id)).toEqual({});
  });

  test('renders unavailable weighted entrants with (off) in /admin Entrant shares', async () => {
    const {rby, v1, v2} = seedTwoActiveRbyEntrants('3');
    db.setLadderAgentWeights(rby.id, {[v1.id]: 60});
    arenaHandle.setSchedulerSnapshot({
      globalMatchCount: 2,
      lastMatchByLadder: {[rby.id]: 1},
      hotVersionIds: [v2.id],
      unavailableVersionIds: [v1.id],
    });

    const html = await (await fetch(`${baseUrl}/admin/`, {
      headers: {Cookie: cookieFor('scheibo')},
    })).text();
    expect(html).toContain(`data-agent-weight-input="${v1.id}"`);
    expect(html).toContain('(off)');
    expect(html).toContain(`data-agent-weights-clear="${rby.id}"`);
  });

  test('rejects non-object JSON payload on /api/admin/ladders/weights', async () => {
    const res = await fetch(`${baseUrl}/api/admin/ladders/weights`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: 'null',
    });
    expect(res.status).toBe(400);
  });

  test('returns 404 for unknown ladder on /api/admin/ladders/weights', async () => {
    const res = await fetch(`${baseUrl}/api/admin/ladders/weights`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({weights: {'no-such-ladder': 50}}),
    });
    expect(res.status).toBe(404);
  });

  test('clears all ladder weights via /api/admin/ladders/weights clearAll', async () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    db.setLadderWeights({[rby.id]: 50}, now - 5);
    const res = await fetch(`${baseUrl}/api/admin/ladders/weights`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({clearAll: true}),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ok: true, weights: {}});
    expect(db.getLadderWeights()).toEqual({});
  });

  test('rejects non-numeric weight on /api/admin/ladders/weights', async () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const res = await fetch(`${baseUrl}/api/admin/ladders/weights`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({weights: {[rby.id]: '50'}}),
    });
    expect(res.status).toBe(400);
  });

  test('rejects ladder weights exceeding 100% on /api/admin/ladders/weights', async () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const sv = db.getCurrentLadders().find(l => l.slot === 'sv')!;
    const res = await fetch(`${baseUrl}/api/admin/ladders/weights`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({weights: {[rby.id]: 60, [sv.id]: 50}}),
    });
    expect(res.status).toBe(400);
  });

  test('clears a single entrant weight via null on /api/admin/ladders/:id/agent-weights',
    async () => {
      const {rby, v1, v2} = seedTwoActiveRbyEntrants('4');
      db.setLadderAgentWeights(rby.id, {[v1.id]: 60, [v2.id]: 40});
      const res = await fetch(
        `${baseUrl}/api/admin/ladders/${encodeURIComponent(rby.id)}/agent-weights`,
        {
          method: 'POST',
          headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
          body: JSON.stringify({weights: {[v1.id]: null}}),
        }
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ok: true, ladderId: rby.id, weights: {[v2.id]: 40}});
    });

  test('rejects non-object JSON payload on /api/admin/ladders/:id/agent-weights', async () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const res = await fetch(
      `${baseUrl}/api/admin/ladders/${encodeURIComponent(rby.id)}/agent-weights`,
      {
        method: 'POST',
        headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
        body: 'null',
      }
    );
    expect(res.status).toBe(400);
  });

  test('rejects invalid versionId key on /api/admin/ladders/:id/agent-weights', async () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const res = await fetch(
      `${baseUrl}/api/admin/ladders/${encodeURIComponent(rby.id)}/agent-weights`,
      {
        method: 'POST',
        headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
        body: JSON.stringify({weights: {abc: 50}}),
      }
    );
    expect(res.status).toBe(400);
  });

  test('rejects non-numeric entrant weight on /api/admin/ladders/:id/agent-weights', async () => {
    const {rby, v1} = seedTwoActiveRbyEntrants('5');
    const res = await fetch(
      `${baseUrl}/api/admin/ladders/${encodeURIComponent(rby.id)}/agent-weights`,
      {
        method: 'POST',
        headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
        body: JSON.stringify({weights: {[v1.id]: '50'}}),
      }
    );
    expect(res.status).toBe(400);
  });

  test('rejects entrant weights exceeding 100% on /api/admin/ladders/:id/agent-weights',
    async () => {
      const {rby, v1, v2} = seedTwoActiveRbyEntrants('6');
      const res = await fetch(
        `${baseUrl}/api/admin/ladders/${encodeURIComponent(rby.id)}/agent-weights`,
        {
          method: 'POST',
          headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
          body: JSON.stringify({weights: {[v1.id]: 70, [v2.id]: 40}}),
        }
      );
      expect(res.status).toBe(400);
    });

  test('returns 404 for unknown ladder on /api/admin/ladders/:id/agent-weights', async () => {
    const res = await fetch(`${baseUrl}/api/admin/ladders/no-such-ladder/agent-weights`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({weights: {1: 50}}),
    });
    expect(res.status).toBe(404);
  });

  test('rejects non-object JSON payload on /api/admin/ladders/:id/status', async () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const res = await fetch(
      `${baseUrl}/api/admin/ladders/${encodeURIComponent(rby.id)}/status`,
      {
        method: 'POST',
        headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
        body: 'null',
      }
    );
    expect(res.status).toBe(400);
  });

  test('rejects invalid target status on /api/admin/ladders/:id/status', async () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    const res = await fetch(
      `${baseUrl}/api/admin/ladders/${encodeURIComponent(rby.id)}/status`,
      {
        method: 'POST',
        headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
        body: JSON.stringify({status: 'upcoming'}),
      }
    );
    expect(res.status).toBe(400);
  });

  test('rejects activating upcoming successor while predecessor is settling', async () => {
    const rby = db.getCurrentLadders().find(l => l.slot === 'rby')!;
    db.rotateLadder({
      oldLadderId: rby.id,
      archivedName: 'RBY (Season 1)',
      next: {id: 'gen1ou20261201', name: 'RBY (Season 2)'},
      now: now - 10,
    });
    const res = await fetch(`${baseUrl}/api/admin/ladders/gen1ou20261201/status`, {
      method: 'POST',
      headers: {Cookie: cookieFor('scheibo'), 'Content-Type': 'application/json'},
      body: JSON.stringify({status: 'active'}),
    });
    expect(res.status).toBe(400);
  });
});

describe('/admin recent wiki edits', () => {
  let tmpDir: string;
  let db: Database;
  let server: http.Server;
  let baseUrl: string;
  let adminHandle: admin.Handle;
  let activeSha: string;
  let deleteSha: string;

  const cookieFor = (login: string) => {
    const token = auth.signToken(
      {github: {id: 1001, login}, exp: Math.floor(Date.now() / 1000) + 3600},
      AUTH_CFG.sessionSecret
    );
    return `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}`;
  };

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-admin-wiki-test-'));
    const wikiDir = path.join(tmpDir, 'wiki');
    const projectsFile = path.join(tmpDir, 'projects.yml');
    fs.mkdirSync(path.join(wikiDir, 'projects'), {recursive: true});
    fs.writeFileSync(projectsFile, PROJECTS_YAML, 'utf8');

    const git = (...args: string[]) => execFileSync('git', args, {cwd: wikiDir, stdio: 'pipe'});
    git('init');
    git('config', 'user.email', 'test@pkmn.ai');
    git('config', 'user.name', 'scheibo');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'gc.auto', '0');
    git('config', 'maintenance.auto', 'false');

    fs.writeFileSync(path.join(wikiDir, 'projects', '0_ERROR.dj'), '# 0 ERROR\n', 'utf8');
    git('add', 'projects/0_ERROR.dj');
    git('commit', '-m', 'Document 0 ERROR architecture');
    activeSha = git('rev-parse', 'HEAD').toString('utf8').trim();

    fs.writeFileSync(path.join(wikiDir, 'Draft.dj'), '# Draft\n', 'utf8');
    git('add', 'Draft.dj');
    git('commit', '-m', 'Create Draft');
    fs.unlinkSync(path.join(wikiDir, 'Draft.dj'));
    git('add', '-A');
    git('commit', '-m', 'Remove Draft');
    deleteSha = git('rev-parse', 'HEAD').toString('utf8').trim();

    db = new Database(':memory:');
    db.syncLadders(undefined, 1_760_000_000);
    db.syncProjectsFromYaml(PROJECTS_YAML, undefined, 1_760_000_000);

    const authHandler = new auth.Auth({config: AUTH_CFG, db});
    const wikiInstance = new wiki.Wiki({wikiDir, projectsFile, auth: authHandler, db, push: false});
    const app = polka();
    adminHandle = admin.register(app, {
      db,
      auth: authHandler,
      wiki: wikiInstance,
      now: () => 1_760_000_000,
    });
    server = http.createServer((req, res) => app.handler(req as polka.Request, res));
    server.keepAliveTimeout = 65_000;
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
  });

  afterAll(async () => {
    adminHandle.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('GET /admin.json exposes recent wiki edits from the wiki repo', async () => {
    const res = await fetch(`${baseUrl}/admin.json`, {headers: {Cookie: cookieFor('scheibo')}});
    expect(res.status).toBe(200);
    const body = await res.json() as admin.AdminSnapshot;
    expect(body.wikiEdits).toHaveLength(3);
    expect(body.wikiEdits[0]).toMatchObject({
      sha: deleteSha,
      slug: 'Draft',
      deleted: true,
      subject: 'Remove Draft',
      displayAuthor: 'pre',
    });
    expect(body.wikiEdits[2]).toMatchObject({
      sha: activeSha,
      slug: 'projects/0_ERROR',
      title: '0 ERROR',
      pageHref: '/wiki/projects/0_ERROR',
      revisionHref: `/wiki/projects/0_ERROR/${activeSha}`,
      diffHref: `/wiki/projects/0_ERROR/${activeSha}?diff=1`,
    });
  });

  test('GET /admin/ renders recent wiki edits with revision diff links', async () => {
    const res = await fetch(`${baseUrl}/admin`, {headers: {Cookie: cookieFor('scheibo')}});
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('href="#wiki" class="subtle">Wiki</a>');
    expect(html).toContain('href="/wiki/projects/0_ERROR"');
    expect(html).toContain(`href="/wiki/projects/0_ERROR/${activeSha}"`);
    expect(html).toContain(`href="/wiki/projects/0_ERROR/${activeSha}?diff=1"`);
    expect(html).toContain('Document 0 ERROR architecture');
  });

  test('GET /admin/ omits snapshot links for deleted wiki edits', async () => {
    const res = await fetch(`${baseUrl}/admin`, {headers: {Cookie: cookieFor('scheibo')}});
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('href="/wiki/Draft/history"');
    expect(html).toContain('(deleted)');
    expect(html).not.toContain(`href="/wiki/Draft/${deleteSha}"`);
    expect(html).toContain(`href="/wiki/Draft/${deleteSha}?diff=1"`);
    expect(html).toContain('class="pager hide" id="wiki-pager"');
  });

  test('server-side paginates /admin Wiki edits past 25 rows', async () => {
    const cookie = cookieFor('scheibo');
    const wikiDir = path.join(tmpDir, 'wiki');
    const git = (...args: string[]) => execFileSync('git', args, {cwd: wikiDir, stdio: 'pipe'});
    // Add 25 more file edits across multiple commits (including a 2-file commit) -> 28 total.
    const batch1: string[] = [];
    for (let i = 1; i <= 12; i++) {
      const name = `Note_${String(i).padStart(2, '0')}.dj`;
      fs.writeFileSync(path.join(wikiDir, name), `# Note ${i}\n`, 'utf8');
      batch1.push(name);
    }
    git('add', ...batch1);
    git('commit', '-m', 'Add Notes 1-12');
    const batch2: string[] = [];
    for (let i = 13; i <= 23; i++) {
      const name = `Note_${String(i).padStart(2, '0')}.dj`;
      fs.writeFileSync(path.join(wikiDir, name), `# Note ${i}\n`, 'utf8');
      batch2.push(name);
    }
    git('add', ...batch2);
    git('commit', '-m', 'Add Notes 13-23');
    fs.writeFileSync(path.join(wikiDir, 'Pair_A.dj'), '# Pair A\n', 'utf8');
    fs.writeFileSync(path.join(wikiDir, 'Pair_B.dj'), '# Pair B\n', 'utf8');
    git('add', 'Pair_A.dj', 'Pair_B.dj');
    git('commit', '-m', 'Add Pair A and B');

    const html = await (await fetch(`${baseUrl}/admin`, {headers: {Cookie: cookie}})).text();
    expect(html).toContain('class="pager" id="wiki-pager"');
    expect(html).toContain('Page 1 of 2 (28 edits)');
    expect(html).toContain('Add Pair A and B');
    expect(html).not.toContain('Document 0 ERROR architecture');

    const snapshot = await (await fetch(`${baseUrl}/admin.json`, {
      headers: {Cookie: cookie},
    })).json() as admin.AdminSnapshot;
    expect(snapshot.wikiEdits).toHaveLength(25);
    expect(snapshot.totalWikiEdits).toBe(28);

    const p2Res = await fetch(`${baseUrl}/api/admin/wiki-edits.json?page=2&limit=25`, {
      headers: {Cookie: cookie},
    });
    expect(p2Res.status).toBe(200);
    const p2 = await p2Res.json() as {
      page: number;
      pageSize: number;
      total: number;
      totalPages: number;
      hasPrev: boolean;
      hasNext: boolean;
      edits: wiki.RecentEdit[];
      rowsHtml: string;
    };
    expect(p2.page).toBe(2);
    expect(p2.pageSize).toBe(25);
    expect(p2.total).toBe(28);
    expect(p2.totalPages).toBe(2);
    expect(p2.hasPrev).toBe(true);
    expect(p2.hasNext).toBe(false);
    expect(p2.edits).toHaveLength(3);
    expect(p2.edits[2].subject).toBe('Document 0 ERROR architecture');
    expect(p2.rowsHtml).toContain('Document 0 ERROR architecture');
    expect(p2.rowsHtml).toContain('Remove Draft');

    const badPage = await fetch(`${baseUrl}/api/admin/wiki-edits.json?page=abc`, {
      headers: {Cookie: cookie},
    });
    expect(badPage.status).toBe(400);
  });
});

describe('/admin registration issue polling', () => {
  const cookieFor = (login: string) => {
    const token = auth.signToken(
      {github: {id: 1001, login}, exp: Math.floor(Date.now() / 1000) + 3600},
      AUTH_CFG.sessionSecret
    );
    return `${auth.SESSION_COOKIE}=${encodeURIComponent(token)}`;
  };

  test('parseRegistrationIssues filters PRs, ignores untrusted URLs, and sorts by updatedAt',
    () => {
      const parsed = admin.parseRegistrationIssues([
        {
          number: 12,
          title: '[Arena] Older Entry',
          html_url: 'javascript:alert(1)',
          user: {login: 'olddev', html_url: 'javascript:alert(2)'},
          created_at: '2026-10-01T00:00:00Z',
          updated_at: '2026-10-02T00:00:00Z',
          comments: 1,
        },
        {
          number: 99,
          title: 'PR with registration label',
          pull_request: {url: 'https://api.github.com/repos/pkmn/ai/pulls/99'},
          user: {login: 'prdev'},
          created_at: '2026-10-15T00:00:00Z',
          updated_at: '2026-10-15T00:00:00Z',
          comments: 0,
        },
        {
          number: 25,
          title: '  [Arena] Newer Entry  ',
          user: {login: 'newdev'},
          created_at: '2026-10-10T00:00:00Z',
          updated_at: '2026-10-12T12:00:00Z',
          comments: 3,
        },
        {
          number: -1,
          title: 'Invalid number',
          created_at: '2026-10-10T00:00:00Z',
        },
      ]);

      expect(parsed).toEqual([
        {
          number: 25,
          title: '[Arena] Newer Entry',
          url: 'https://github.com/pkmn/ai/issues/25',
          author: 'newdev',
          authorUrl: 'https://github.com/newdev',
          createdAt: Math.floor(Date.parse('2026-10-10T00:00:00Z') / 1000),
          updatedAt: Math.floor(Date.parse('2026-10-12T12:00:00Z') / 1000),
          comments: 3,
        },
        {
          number: 12,
          title: '[Arena] Older Entry',
          url: 'https://github.com/pkmn/ai/issues/12',
          author: 'olddev',
          authorUrl: 'https://github.com/olddev',
          createdAt: Math.floor(Date.parse('2026-10-01T00:00:00Z') / 1000),
          updatedAt: Math.floor(Date.parse('2026-10-02T00:00:00Z') / 1000),
          comments: 1,
        },
      ]);
    });

  test('RegistrationIssueMonitor uses ETag/304, preserves cached issues on error, and polls',
    async () => {
      let now = 1_760_000_000;
      const seenHeaders: Array<Record<string, string>> = [];
      let call = 0;

      const fakeFetch: typeof fetch = (input, init) => {
        const reqUrl = typeof input === 'string'
          ? input
          : input instanceof URL ? input.href : input.url;
        expect(reqUrl).toBe(
          'https://api.github.com/repos/pkmn/ai/issues' +
          '?labels=registration&state=open&sort=updated&direction=desc&per_page=100'
        );
        const h = (init?.headers ?? {}) as Record<string, string>;
        seenHeaders.push({...h});
        call++;
        if (call === 1) {
          return Promise.resolve(new Response(
            JSON.stringify([
              {
                number: 41,
                title: '[Arena] Staraptor',
                user: {login: 'stardev'},
                created_at: '2026-10-19T00:00:00Z',
                updated_at: '2026-10-19T06:00:00Z',
                comments: 2,
              },
            ]),
            {status: 200, headers: {'Content-Type': 'application/json', ETag: 'W/"reg-v1"'}}
          ));
        }
        if (call === 2) {
          return Promise.resolve(new Response(null, {status: 304}));
        }
        if (call === 3) {
          return Promise.resolve(new Response(
            JSON.stringify({message: 'API rate limit exceeded'}),
            {status: 403, headers: {'x-ratelimit-remaining': '0'}}
          ));
        }
        return Promise.resolve(new Response(null, {status: 304}));
      };

      const monitor = new admin.RegistrationIssueMonitor({
        token: 'ghp_test_token',
        fetchImpl: fakeFetch,
        now: () => now,
      });

      const first = await monitor.poll();
      expect(first.issues).toHaveLength(1);
      expect(first.issues[0].number).toBe(41);
      expect(first.checkedAt).toBe(now);
      expect(first.error).toBeUndefined();
      expect(seenHeaders[0].Authorization).toBe('Bearer ghp_test_token');
      expect(seenHeaders[0]['If-None-Match']).toBeUndefined();

      now += 300;
      const second = await monitor.poll();
      expect(seenHeaders[1]['If-None-Match']).toBe('W/"reg-v1"');
      expect(second.issues).toHaveLength(1);
      expect(second.checkedAt).toBe(now);
      expect(second.error).toBeUndefined();

      // Rate limit error preserves last known issues and surfaces error.
      now += 300;
      const third = await monitor.poll();
      expect(third.issues).toHaveLength(1);
      expect(third.error).toBe('GitHub API rate limit exceeded');

      // Subsequent 304 clears the transient error.
      now += 300;
      const fourth = await monitor.poll();
      expect(fourth.issues).toHaveLength(1);
      expect(fourth.error).toBeUndefined();
    });

  test('RegistrationIssueMonitor polls periodically on start() and halts on stop()', async () => {
    let calls = 0;
    let resolveSecond!: () => void;
    const secondPollDone = new Promise<void>(resolve => {
      resolveSecond = resolve;
    });

    const fakeFetch: typeof fetch = () => {
      calls++;
      return Promise.resolve(new Response('[]', {
        status: 200,
        headers: {'Content-Type': 'application/json'},
      }));
    };

    const monitor = new admin.RegistrationIssueMonitor({
      pollIntervalMillis: 25,
      fetchImpl: fakeFetch,
      now: () => 1_760_000_000,
    });
    const unsubscribe = monitor.onUpdate(() => {
      if (calls >= 2) resolveSecond();
    });

    monitor.start();
    try {
      await secondPollDone;
      expect(calls).toBeGreaterThanOrEqual(2);
    } finally {
      unsubscribe();
      monitor.stop();
    }
    const callsAfterStop = calls;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(calls).toBe(callsAfterStop);
  });

  test('renders polled registration issues with TablePager and streams SSE updates',
    async () => {
      let now = 1_760_000_000;
      let phase: 'initial' | 'updated' | 'many' | 'error' = 'initial';

      const fakeFetch: typeof fetch = () => {
        if (phase === 'error') {
          return Promise.resolve(new Response('boom', {status: 502}));
        }
        const payload = phase === 'initial'
          ? [
            {
              number: 47,
              title: '[Arena] Noctowl',
              user: {login: 'noctowldev'},
              created_at: '2026-10-19T12:00:00Z',
              updated_at: '2026-10-19T12:00:00Z',
              comments: 0,
            },
            {
              number: 19,
              title: '[Arena] Foul Play',
              user: {login: 'pmariglia'},
              created_at: '2026-09-01T00:00:00Z',
              updated_at: '2026-10-18T10:00:00Z',
              comments: 4,
            },
          ]
          : phase === 'updated'
            ? [
              {
                number: 48,
                title: '[Arena] Breloom',
                user: {login: 'breloomdev'},
                created_at: '2026-10-20T00:00:00Z',
                updated_at: '2026-10-20T00:00:00Z',
                comments: 1,
              },
            ]
            : Array.from({length: 27}, (_, i) => ({
              number: 100 + i,
              title: `[Arena] Project ${i + 1}`,
              user: {login: `dev${i + 1}`},
              created_at: '2026-10-19T12:00:00Z',
              updated_at: '2026-10-19T12:00:00Z',
              comments: 0,
            }));
        return Promise.resolve(new Response(JSON.stringify(payload), {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        }));
      };

      const db = new Database(':memory:');
      db.syncLadders(undefined, now);
      db.syncProjectsFromYaml(PROJECTS_YAML, undefined, now);
      const authHandler = new auth.Auth({config: AUTH_CFG, db});
      const monitor = new admin.RegistrationIssueMonitor({
        fetchImpl: fakeFetch,
        now: () => now,
      });
      await monitor.poll();

      const app = polka();
      const adminHandle = admin.register(app, {
        db,
        auth: authHandler,
        registrationMonitor: monitor,
        now: () => now,
      });
      const server = http.createServer((req, res) => app.handler(req as polka.Request, res));
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
      const adminCookie = cookieFor('scheibo');

      try {
        // 1. HTML and JSON include polled registration issues, plain count, and hidden TablePager.
        const html = await (await fetch(`${baseUrl}/admin/`, {
          headers: {Cookie: adminCookie},
        })).text();
        expect(html).toContain('href="#registrations" class="subtle">Registrations (2)</a>');
        expect(html).not.toContain('data-action="refresh-registrations"');
        expect(html).not.toContain('Open registration issues on GitHub');
        expect(html).toContain('id="registrations-pager"');
        expect(html).toContain('class="pager hide"');
        expect(html).toContain('#47 <strong>Noctowl</strong>');
        expect(html).not.toContain('[Arena] Noctowl');
        expect(html).toContain('https://github.com/pkmn/ai/issues/47');
        expect(html).toContain('noctowldev');
        expect(html).toContain('#19 <strong>Foul Play</strong>');
        expect(html).not.toContain('[Arena] Foul Play');
        expect(html).toContain('href="/projects/foul-play/"');

        const snap = await (await fetch(`${baseUrl}/admin.json`, {
          headers: {Cookie: adminCookie},
        })).json() as admin.AdminSnapshot;
        expect(snap.registrations.issues.map(i => i.number)).toEqual([47, 19]);
        expect(snap.registrations.issues[0].title).toBe('[Arena] Noctowl');
        expect(snap.registrations.checkedAt).toBe(now);

        // 2. Connect SSE stream, then trigger a poll update and verify live `registrations` event.
        const ctrl = new AbortController();
        const streamRes = await fetch(`${baseUrl}/api/admin/stream`, {
          headers: {Cookie: adminCookie},
          signal: ctrl.signal,
        });
        expect(streamRes.status).toBe(200);
        const reader = streamRes.body!.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        const readNextEvent = async (): Promise<{event: string; data: Record<string, unknown>}> => {
          for (;;) {
            const idx = buf.indexOf('\n\n');
            if (idx !== -1) {
              const chunk = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              const lines = chunk.split('\n');
              const eventLine = lines.find(l => l.startsWith('event: '));
              const dataLine = lines.find(l => l.startsWith('data: '));
              if (eventLine && dataLine) {
                return {
                  event: eventLine.slice(7),
                  data: JSON.parse(dataLine.slice(6)) as Record<string, unknown>,
                };
              }
            }
            const {value, done} = await reader.read();
            if (done) throw new Error('SSE stream ended unexpectedly');
            buf += decoder.decode(value, {stream: true});
          }
        };

        const initEv = await readNextEvent();
        expect(initEv.event).toBe('system');

        phase = 'updated';
        now += 300;
        await monitor.poll();

        const regEv = await readNextEvent();
        expect(regEv.event).toBe('registrations');
        expect(String(regEv.data.innerHtml)).toContain('#48 <strong>Breloom</strong>');
        expect(String(regEv.data.innerHtml)).not.toContain('[Arena] Breloom');
        ctrl.abort();

        // 3. Transient error preserves last known issues and shows warning banner.
        phase = 'error';
        now += 300;
        await monitor.poll();
        const errHtml = await (await fetch(`${baseUrl}/admin/`, {
          headers: {Cookie: adminCookie},
        })).text();
        expect(errHtml).toContain('Last poll failed: GitHub API returned HTTP 502');
        expect(errHtml).toContain('#48 <strong>Breloom</strong>');
        expect(errHtml).not.toContain('[Arena] Breloom');

        // 4. >25 issues reveal TablePager and hide rows past TABLE_PAGE_SIZE.
        phase = 'many';
        now += 300;
        await monitor.poll();
        const pagedHtml = await (await fetch(`${baseUrl}/admin/`, {
          headers: {Cookie: adminCookie},
        })).text();
        expect(pagedHtml).toContain('Registrations (27)');
        expect(pagedHtml).toContain('class="pager" id="registrations-pager"');
        expect(pagedHtml).toContain('Page 1 of 2 (27 issues)');
      } finally {
        monitor.stop();
        adminHandle.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        db.close();
      }
    });
});
