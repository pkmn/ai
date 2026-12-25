import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import polka from 'polka';

import {COOLDOWN_SECONDS, Database} from '../db';
import * as discord from '../server/discord';
import {runPkmnCli} from '../tools/pkmn';

const CONFIG: discord.Config = {
  guild: 'guild',
  ladders: {a: 'role-a', b: 'role-b'},
};

function leader(
  ladder: string,
  agent?: discord.Leader['agent'],
  owner?: discord.Leader['owner']
): discord.Leader {
  return {ladder, agent, owner};
}

const ROLES: discord.GuildRole[] = [
  {id: 'r-other', name: '🥇 OTS'},
  {id: 'r-poke', name: '🤖 Poke'},
  {id: 'r-pokechad', name: '🤖 PokeCHAD'},
  {id: 'r-mews', name: "🤖 Mew's Truck"},
];

describe('ownerOf', () => {
  const other = {id: 'a1', name: 'Other'};
  test.each<[string, discord.Leader, ReturnType<typeof discord.ownerOf>]>([
    ['the shared Discord account', leader('a', other, {name: 'x', discordId: '1'}), {id: '1'}],
    ['the matching 🤖 guild role by agent name',
      leader('a', {id: 'a2', name: 'Poke'}, {name: 'x'}), {role: 'r-poke'}],
    ['the matching 🤖 guild role for a version',
      leader('a', {id: 'a3', name: 'MewsTruck v2'}, undefined), {role: 'r-mews'}],
    ['the longest matching 🤖 guild role prefix',
      leader('a', {id: 'a4', name: 'PokeCHAD V3'}, {name: 'dr'}), {role: 'r-pokechad'}],
    ['the author name when unversioned prefix only shares a substring',
      leader('a', {id: 'a5', name: 'PokeMaster'}, {name: 'x'}), {name: 'x'}],
    ['the author name', leader('a', other, {name: 'x'}), {name: 'x'}],
    ['nobody while the owner is private', leader('a', other, undefined), undefined],
  ])('is %s', (_, l, expected) => {
    expect(discord.ownerOf(l, ROLES)).toEqual(expected);
  });
});

describe('findMember', () => {
  const members: discord.GuildMember[] = [
    {user: {id: '1', username: 'nessiedev'}, roles: ['r-nessie']},
    {user: {id: '2', username: 'other', global_name: '9'}, nick: '9', roles: []},
  ];

  test('matches member strictly by Discord user ID', () => {
    expect(discord.findMember(members, {id: '1'})?.user.username).toBe('nessiedev');
    expect(discord.findMember(members, {id: '9'})).toBeUndefined();
  });

  test('matches member by guild role ID', () => {
    expect(discord.findMember(members, {role: 'r-nessie'})?.user.id).toBe('1');
    expect(discord.findMember(members, {role: 'r-missing'})).toBeUndefined();
  });

  test('matches member by case-insensitive username, global name, or nickname', () => {
    expect(discord.findMember(members, {name: 'NESSIEDEV'})?.user.id).toBe('1');
    expect(discord.findMember(members, {name: '9'})?.user.id).toBe('2');
  });
});

interface Call {
  method: string;
  url: string;
  authorization?: string;
}

const realFetch = globalThis.fetch;

function stubFetch(
  leaders: discord.Leader[],
  members: object[],
  fail: (call: Call) => boolean = () => false,
  roles: discord.GuildRole[] = ROLES
) {
  const calls: Call[] = [];
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined;
    const call = {method: init?.method ?? 'GET', url: String(url),
      authorization: headers?.Authorization};
    calls.push(call);
    const status = fail(call) ? 500 : call.method === 'GET' ? 200 : 204;
    const body = call.url.includes('vgc.bot')
      ? {leaders: leaders.filter(l => l.ladder === 'a')}
      : call.url.includes('pkmn.bot')
        ? {leaders: leaders.filter(l => l.ladder !== 'a')}
        : call.url.endsWith('/roles')
          ? roles
          : members;
    return Promise.resolve({status, ok: status < 300, text: () => Promise.resolve(''),
      json: () => Promise.resolve(status === 200 ? body : 'boom')});
  }) as unknown as typeof fetch;
  return calls;
}

const MEMBERS: discord.GuildMember[] = [
  {user: {id: 'old', username: 'old'}, roles: ['role-a', 'role-b']},
  {user: {id: 'new', username: 'new'}, roles: []},
];
const LEADERS = [
  leader('a', {id: 'a1', name: 'Leader'}, {name: 'x', discordId: 'new'}),
  leader('b'),
];
const memberFetches = (calls: Call[]) => calls.filter(c => c.url.includes('/members?')).length;

describe('syncRoles', () => {
  beforeEach(() => {
    console.log = () => undefined;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('fetches leaders from upstream sites once per cycle to reconcile roles', async () => {
    const calls = stubFetch(LEADERS, MEMBERS);
    await discord.syncRoles('token', 'vgc', CONFIG, new Map());
    expect(calls.slice(0, 2)).toEqual([
      {method: 'GET', url: expect.stringContaining('vgc.bot'), authorization: 'Bearer vgc'},
      {method: 'GET', url: expect.stringContaining('pkmn.bot'), authorization: 'Bearer vgc'},
    ]);
    expect(memberFetches(calls)).toBe(1);
    expect(
      calls.filter(c => c.method !== 'GET').map(({method, url}) => ({method, url}))
    ).toEqual([
      {method: 'DELETE', url: expect.stringContaining('/members/old/roles/role-a')},
      {method: 'PUT', url: expect.stringContaining('/members/new/roles/role-a')},
      {method: 'DELETE', url: expect.stringContaining('/members/old/roles/role-b')},
    ]);
  });

  test('skips Discord role mutations when ladder leaders are unchanged', async () => {
    const calls = stubFetch(LEADERS, MEMBERS);
    const state = new Map<string, string | undefined>();
    await discord.syncRoles('token', 'vgc', CONFIG, state);
    const before = calls.length;
    await discord.syncRoles('token', 'vgc', CONFIG, state);
    expect(calls.slice(before).map(c => c.url)).toEqual([
      expect.stringContaining('vgc.bot'),
      expect.stringContaining('pkmn.bot'),
    ]);
  });

  test('retries next cycle when the target leader owner is absent from the guild', async () => {
    const gone = leader('a', {id: 'a1', name: 'Leader'}, {name: 'x', discordId: 'gone'});
    const calls = stubFetch([gone], MEMBERS);
    const state = new Map<string, string | undefined>();
    await discord.syncRoles('token', 'vgc', CONFIG, state);
    await discord.syncRoles('token', 'vgc', CONFIG, state);
    expect(memberFetches(calls)).toBe(2);
    expect(calls.filter(c => c.method === 'PUT')).toEqual([]);
  });

  test('continues syncing remaining sites when one upstream site fails', async () => {
    const calls = stubFetch([
      leader('a', undefined, {name: 'x', discordId: 'new'}),
      leader('b', undefined, {name: 'x', discordId: 'new'}),
    ], MEMBERS, call => call.url.includes('vgc.bot'));
    const error = console.error;
    console.error = () => undefined;
    await discord.syncRoles('token', 'vgc', CONFIG, new Map());
    console.error = error;
    expect(calls).toContainEqual(expect.objectContaining({method: 'PUT',
      url: expect.stringContaining('/members/new/roles/role-b')}));
  });

  test('continues syncing remaining ladders when one role mutation fails', async () => {
    const calls = stubFetch([
      leader('a', undefined, {name: 'x', discordId: 'new'}),
      leader('b', undefined, {name: 'x', discordId: 'new'}),
    ], MEMBERS, call => call.method === 'DELETE' && call.url.includes('role-a'));
    const error = console.error;
    console.error = () => undefined;
    await discord.syncRoles('token', 'vgc', CONFIG, new Map());
    console.error = error;
    expect(calls).toContainEqual(expect.objectContaining({method: 'PUT',
      url: expect.stringContaining('/members/new/roles/role-b')}));
  });

  test('resolves leader owner via 🤖 guild role when owner is private', async () => {
    const members: discord.GuildMember[] = [
      {user: {id: 'batista', username: 'batistas_dick'}, roles: ['r-mews']},
    ];
    const calls = stubFetch(
      [leader('a', {id: 'a3', name: 'MewsTruck v2'}, undefined)],
      members
    );
    const state = new Map<string, string | undefined>();
    await discord.syncRoles('token', 'vgc', CONFIG, state);
    expect(calls).toContainEqual(expect.objectContaining({
      method: 'PUT',
      url: expect.stringContaining('/members/batista/roles/role-a'),
    }));

    const before = calls.length;
    await discord.syncRoles('token', 'vgc', CONFIG, state);
    expect(calls.slice(before).map(c => c.url)).toEqual([
      expect.stringContaining('vgc.bot'),
      expect.stringContaining('pkmn.bot'),
    ]);
  });

  test('falls back to owner name when matching 🤖 guild role has zero holders', async () => {
    const members: discord.GuildMember[] = [
      {user: {id: 'dr', username: 'dr.perfidious'}, roles: []},
    ];
    const calls = stubFetch(
      [leader('a', {id: 'a4', name: 'PokeCHAD V3'}, {name: 'dr.perfidious'})],
      members
    );
    await discord.syncRoles('token', 'vgc', CONFIG, new Map());
    expect(calls).toContainEqual(expect.objectContaining({
      method: 'PUT',
      url: expect.stringContaining('/members/dr/roles/role-a'),
    }));
  });
});

describe('formatMessage', () => {
  const base: discord.Message = {
    id: '10',
    type: 0,
    timestamp: '2026-11-02T14:18:30.000Z',
    content: 'should we use PUCT or plain UCB?',
    author: {id: 'u1', username: 'bob'},
  };

  test('formats a standard message in IRC style', () => {
    expect(discord.formatMessage(base)).toEqual({
      date: '2026-11-02',
      line: '[14:18:30] bob: should we use PUCT or plain UCB?',
    });
  });

  test('formats a same-day reply with @author[HH:MM:SS]', () => {
    const reply: discord.Message = {
      id: '11',
      type: 19,
      timestamp: '2026-11-02T14:22:05.000Z',
      content: 'PUCT works much better once you have a policy net',
      author: {id: 'u2', username: 'alice'},
      referenced_message: base,
    };
    expect(discord.formatMessage(reply)).toEqual({
      date: '2026-11-02',
      line: '[14:22:05] alice: @bob[14:18:30] PUCT works much better once you have a policy net',
    });
  });

  test('formats a cross-day reply with @author[YYYY-MM-DD HH:MM:SS]', () => {
    const reply: discord.Message = {
      id: '12',
      type: 19,
      timestamp: '2026-11-03T00:05:10.000Z',
      content: 'agreed with alice',
      author: {id: 'u3', username: 'charlie'},
      referenced_message: base,
    };
    expect(discord.formatMessage(reply)).toEqual({
      date: '2026-11-03',
      line: '[00:05:10] charlie: @bob[2026-11-02 14:18:30] agreed with alice',
    });
  });

  test('resolves user mentions preferring nick over global name over username', () => {
    const msg: discord.Message = {
      ...base,
      author: {id: 'u1', username: 'scheibo', global_name: 'pre'},
      content: 'hey <@1> plus <@!2> plus <@3> plus <@999>',
      mentions: [
        {id: '1', username: 'nessiedev', global_name: 'nessie'},
        {id: '3', username: 'bob_user', global_name: 'Bob Global'},
      ],
      referenced_message: {
        ...base,
        author: {id: '3', username: 'bob_user', global_name: 'Bob Global'},
      },
    };
    const members: discord.GuildMember[] = [
      {user: {id: '2', username: 'sauce_user', global_name: 'sauce'}, roles: []},
      {user: {id: '3', username: 'bob_user', global_name: 'Bob Global'}, nick: 'bobby', roles: []},
    ];
    expect(discord.formatMessage(msg, members)?.line).toBe(
      '[14:18:30] pre: @bobby[14:18:30] hey @nessie plus @sauce plus @bobby plus <@999>'
    );
  });

  test('strips query parameters from attachment URLs', () => {
    const url =
      'https://cdn.discordapp.com/attachments/689316506265321535/775113930074882068/img.jpg' +
      '?ex=6aea5619&is=6ae90499&hm=0563e093';
    expect(discord.formatMessage({...base, content: 'look:', attachments: [{url}]})?.line).toBe(
      '[14:18:30] bob: look: https://cdn.discordapp.com/attachments/689316506265321535/775113930074882068/img.jpg'
    );
    expect(discord.formatMessage({...base, content: '', attachments: [{url}]})?.line).toBe(
      '[14:18:30] bob: https://cdn.discordapp.com/attachments/689316506265321535/775113930074882068/img.jpg'
    );
  });

  test('resolves channel or role mentions', () => {
    const msg: discord.Message = {
      ...base,
      content: 'in <#10> ping <@&20>',
    };
    const channels = [{id: '10', name: 'general'}];
    const roles = [{id: '20', name: 'Gen 9 OU'}];
    expect(discord.formatMessage(msg, undefined, channels, roles)?.line).toBe(
      '[14:18:30] bob: in #general ping @Gen 9 OU'
    );
  });

  test('formats custom emojis or Discord timestamps', () => {
    const msg: discord.Message = {
      ...base,
      content: '<:pokeball:99> at <t:1762093110:F>',
    };
    expect(discord.formatMessage(msg)?.line).toBe(
      '[14:18:30] bob: :pokeball: at 2025-11-02 14:18:30 UTC'
    );
  });

  test('formats poll questions with answer vote counts', () => {
    const pollMsg: discord.Message = {
      ...base,
      content: '',
      poll: {
        question: {text: 'Best search?'},
        answers: [
          {answer_id: 1, poll_media: {text: 'PUCT', emoji: {name: '🌲'}}},
          {answer_id: 2, poll_media: {text: 'CFR'}},
        ],
        results: {answer_counts: [{id: 1, count: 5}, {id: 2, count: 3}]},
      },
    };
    expect(discord.formatMessage(pollMsg)?.line).toBe(
      '[14:18:30] bob: [Poll: Best search?] 1. 🌲 PUCT (5) | 2. CFR (3)'
    );
  });

  test('formats forwarded message snapshots', () => {
    const forwarded: discord.Message = {
      ...base,
      content: 'thoughts?',
      message_snapshots: [{
        message: {
          content: 'new result in <#10>',
          attachments: [{url: 'https://cdn.discordapp.com/attachments/1/2/a.png?ex=1'}],
        },
      }],
    };
    expect(discord.formatMessage(forwarded, undefined, [{id: '10', name: 'papers'}])?.line).toBe(
      '[14:18:30] bob: thoughts? [Forwarded] new result in #papers https://cdn.discordapp.com/attachments/1/2/a.png'
    );
  });

  test('formats rich embeds with sticker items', () => {
    const richEmbed: discord.Message = {
      ...base,
      content: '',
      embeds: [{
        type: 'rich',
        title: 'Tournament Result',
        description: '0-ERROR won',
        fields: [{name: 'Score', value: '3-1'}],
        url: 'https://pkmn.ai/leaderboard',
      }],
      sticker_items: [{name: 'pikachu'}],
    };
    expect(discord.formatMessage(richEmbed)?.line).toBe(
      '[14:18:30] bob: [Embed: Tournament Result — 0-ERROR won — Score: 3-1 — https://pkmn.ai/leaderboard] [Sticker: pikachu]'
    );
  });

  test('omits redundant link preview embeds when URL is already in message text', () => {
    const linkPreview: discord.Message = {
      ...base,
      content: 'see https://pkmn.ai',
      embeds: [{type: 'link', title: 'pkmn.ai', url: 'https://pkmn.ai'}],
    };
    expect(discord.formatMessage(linkPreview)?.line).toBe('[14:18:30] bob: see https://pkmn.ai');
  });

  test('formats replies to deleted messages with @[deleted]', () => {
    const deletedReply: discord.Message = {
      ...base,
      type: 19,
      referenced_message: undefined,
      content: 'agree with that',
    };
    expect(discord.formatMessage(deletedReply)?.line).toBe(
      '[14:18:30] bob: @[deleted] agree with that'
    );
  });

  test('returns undefined for whitespace-only messages', () => {
    expect(discord.formatMessage({...base, content: '   '})).toBeUndefined();
  });

  test('returns undefined for non-chat system message types', () => {
    expect(discord.formatMessage({...base, type: 7, content: 'joined'})).toBeUndefined();
  });
});

describe('syncMessages', () => {
  let tmpDir: string;

  const batch1: discord.Message[] = [
    {
      id: '102',
      timestamp: '2026-11-02T14:22:05.000Z',
      content: 'second message (typo)',
      author: {id: 'u2', username: 'alice'},
      referenced_message: {
        id: '101',
        timestamp: '2026-11-02T14:18:30.000Z',
        content: 'first message',
        author: {id: 'u1', username: 'bob'},
      },
    },
    {
      id: '101',
      timestamp: '2026-11-02T14:18:30.000Z',
      content: 'first message',
      author: {id: 'u1', username: 'bob'},
    },
  ];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-test-'));
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('writes initial daily chat logs with cursor state', async () => {
    const urls: string[] = [];
    globalThis.fetch = ((url: string) => {
      urls.push(String(url));
      return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve(batch1)});
    }) as unknown as typeof fetch;

    await discord.syncMessages('token', 'chan', tmpDir);
    expect(urls).toEqual([expect.stringContaining('/channels/chan/messages?limit=100&after=0')]);
    expect(fs.readFileSync(path.join(tmpDir, '2026-11-02.txt'), 'utf8')).toBe(
      '[14:18:30] bob: first message\n' +
      '[14:22:05] alice: @bob[14:18:30] second message (typo)\n'
    );
    expect(fs.readFileSync(path.join(tmpDir, '.cursor'), 'utf8')).toBe('0\n2026-11-02.txt 0\n');
  });

  test('rewrites rolling message tail when recent messages are edited', async () => {
    const batch2: discord.Message[] = [
      {
        id: '103',
        timestamp: '2026-11-03T01:02:03.000Z',
        content: 'next day message',
        author: {id: 'u1', username: 'bob'},
      },
      {...batch1[0], content: 'second message (fixed)'},
      batch1[1],
    ];

    let call = 0;
    globalThis.fetch = (() => {
      const body = call++ === 0 ? batch1 : batch2;
      return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve(body)});
    }) as unknown as typeof fetch;

    await discord.syncMessages('token', 'chan', tmpDir);
    await discord.syncMessages('token', 'chan', tmpDir);
    expect(fs.readFileSync(path.join(tmpDir, '2026-11-02.txt'), 'utf8')).toBe(
      '[14:18:30] bob: first message\n' +
      '[14:22:05] alice: @bob[14:18:30] second message (fixed)\n'
    );
    expect(fs.readFileSync(path.join(tmpDir, '2026-11-03.txt'), 'utf8')).toBe(
      '[01:02:03] bob: next day message\n'
    );
    expect(fs.readFileSync(path.join(tmpDir, '.cursor'), 'utf8')).toBe(
      '0\n2026-11-02.txt 0\n2026-11-03.txt 0\n'
    );
  });

  test('graduates older 50 messages when rolling page reaches 100 messages', async () => {
    const fullPage: discord.Message[] = Array.from({length: 100}, (_, i) => ({
      id: String(200 - i),
      timestamp: '2026-11-03T02:00:00.000Z',
      content: `msg ${200 - i}`,
      author: {id: 'u1', username: 'bob'},
    }));
    globalThis.fetch = ((url: string) => {
      const body = String(url).endsWith('after=0') ? fullPage : [];
      return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve(body)});
    }) as unknown as typeof fetch;

    await discord.syncMessages('token', 'chan', tmpDir);
    const cursor = fs.readFileSync(path.join(tmpDir, '.cursor'), 'utf8');
    expect(cursor).toMatch(/^150\n2026-11-03\.txt \d+\n$/);
  });
});

describe('syncPins', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function stubUserPinsFetch(actions: Array<{method: string; url: string; body?: string}>) {
    let nextId = 100;
    const userPins: discord.Message[] = [
      {id: '1', timestamp: '2026-11-02T00:00:00Z', content: 'first',
        author: {id: 'u1', username: 'pre'}},
      {id: '2', timestamp: '2026-11-02T00:00:00Z', content: 'second',
        author: {id: 'u1', username: 'pre'}},
      {id: '3', timestamp: '2026-11-02T00:00:00Z', content: 'third',
        author: {id: 'u1', username: 'pre'}},
    ];

    globalThis.fetch = ((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const u = String(url);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      actions.push({method, url: u, ...(body ? {body} : {})});

      if (method === 'GET' && u.endsWith('/messages/pins')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({items: userPins.map(message => ({message}))}),
        });
      }
      if (method === 'POST' && u.endsWith('/messages')) {
        const {content} = JSON.parse(body!) as {content: string};
        const created: discord.Message = {
          id: String(++nextId),
          timestamp: '2026-11-07T00:00:00Z',
          content,
          author: {id: 'app', username: 'pkmn', bot: true},
        };
        return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve(created)});
      }
      if (method === 'GET' && u.includes('/messages?limit=')) {
        const recent: discord.Message[] = [
          {id: '201', type: 6, timestamp: '2026-11-07T00:00:00Z', content: '',
            author: {id: 'app', username: 'pkmn', bot: true}},
          {id: '202', type: 6, timestamp: '2026-11-07T00:00:00Z', content: '',
            author: {id: 'u1', username: 'pre'}},
          {id: '103', type: 0, timestamp: '2026-11-07T00:00:00Z', content: 'first',
            author: {id: 'app', username: 'pkmn', bot: true}},
        ];
        return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve(recent)});
      }
      return Promise.resolve({status: 204, ok: true});
    }) as unknown as typeof fetch;
  }

  function stubExistingAppPinsFetch(actions: Array<{method: string; url: string; body?: string}>) {
    const existingPins: discord.Message[] = [
      {id: '103', timestamp: '2026-11-07T00:00:00Z', content: 'first',
        author: {id: 'app', username: 'pkmn', bot: true}},
      {id: '102', timestamp: '2026-11-07T00:00:00Z', content: 'second',
        author: {id: 'app', username: 'pkmn', bot: true}},
      {id: '101', timestamp: '2026-11-07T00:00:00Z', content: 'third',
        author: {id: 'app', username: 'pkmn', bot: true}},
    ];

    globalThis.fetch = ((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const u = String(url);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      actions.push({method, url: u, ...(body ? {body} : {})});

      if (method === 'GET' && u.endsWith('/messages/pins')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({items: existingPins.map(message => ({message}))}),
        });
      }
      if (method === 'POST' && u.endsWith('/messages')) {
        const {content} = JSON.parse(body!) as {content: string};
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({
            id: '104',
            timestamp: '2026-11-07T00:01:00Z',
            content,
            author: {id: 'app', username: 'pkmn', bot: true},
          }),
        });
      }
      if (method === 'GET' && u.includes('/messages?limit=')) {
        return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve([])});
      }
      return Promise.resolve({status: 204, ok: true});
    }) as unknown as typeof fetch;
  }

  test('replaces user pins with app pins in reverse chronological order', async () => {
    const actions: Array<{method: string; url: string; body?: string}> = [];
    stubUserPinsFetch(actions);
    await discord.syncPins('token', 'chan', ['first', 'second', 'third'], new Map());

    expect(actions).toEqual([
      {method: 'GET', url: expect.stringContaining('/channels/chan/messages/pins')},
      {method: 'DELETE', url: expect.stringContaining('/channels/chan/messages/pins/1')},
      {method: 'DELETE', url: expect.stringContaining('/channels/chan/messages/pins/2')},
      {method: 'DELETE', url: expect.stringContaining('/channels/chan/messages/pins/3')},
      {method: 'POST', url: expect.stringContaining('/channels/chan/messages'),
        body: JSON.stringify({content: 'third'})},
      {method: 'POST', url: expect.stringContaining('/channels/chan/messages'),
        body: JSON.stringify({content: 'second'})},
      {method: 'POST', url: expect.stringContaining('/channels/chan/messages'),
        body: JSON.stringify({content: 'first'})},
      {method: 'PUT', url: expect.stringContaining('/channels/chan/messages/pins/101')},
      {method: 'PUT', url: expect.stringContaining('/channels/chan/messages/pins/102')},
      {method: 'PUT', url: expect.stringContaining('/channels/chan/messages/pins/103')},
      {method: 'GET', url: expect.stringContaining('/channels/chan/messages?limit=16')},
      {method: 'DELETE', url: expect.stringContaining('/channels/chan/messages/201')},
    ]);
  });

  test('skips Discord API calls when pin state cache matches config', async () => {
    const actions: Array<{method: string; url: string; body?: string}> = [];
    stubUserPinsFetch(actions);
    const state = new Map<string, string | undefined>();
    await discord.syncPins('token', 'chan', ['first', 'second', 'third'], state);
    actions.length = 0;
    await discord.syncPins('token', 'chan', ['first', 'second', 'third'], state);
    expect(actions).toEqual([]);
  });

  test('leaves existing app pins untouched when already in sync', async () => {
    const actions: Array<{method: string; url: string; body?: string}> = [];
    stubExistingAppPinsFetch(actions);
    await discord.syncPins('token', 'chan', ['first', 'second', 'third']);
    expect(actions).toEqual([
      {method: 'GET', url: expect.stringContaining('/channels/chan/messages/pins')},
    ]);
  });

  test('replaces edited app pins while reusing unchanged ones', async () => {
    const actions: Array<{method: string; url: string; body?: string}> = [];
    stubExistingAppPinsFetch(actions);
    await discord.syncPins('token', 'chan', ['first', 'second', 'third v2']);
    expect(actions).toEqual([
      {method: 'GET', url: expect.stringContaining('/channels/chan/messages/pins')},
      {method: 'DELETE', url: expect.stringContaining('/channels/chan/messages/pins/103')},
      {method: 'DELETE', url: expect.stringContaining('/channels/chan/messages/pins/102')},
      {method: 'DELETE', url: expect.stringContaining('/channels/chan/messages/pins/101')},
      {method: 'POST', url: expect.stringContaining('/channels/chan/messages'),
        body: JSON.stringify({content: 'third v2'})},
      {method: 'DELETE', url: expect.stringContaining('/channels/chan/messages/101')},
      {method: 'PUT', url: expect.stringContaining('/channels/chan/messages/pins/104')},
      {method: 'PUT', url: expect.stringContaining('/channels/chan/messages/pins/102')},
      {method: 'PUT', url: expect.stringContaining('/channels/chan/messages/pins/103')},
      {method: 'GET', url: expect.stringContaining('/channels/chan/messages?limit=16')},
    ]);
  });
});

describe('syncGuildMembers', () => {
  test('persists current Discord guild member IDs in SQLite', () => {
    const db = new Database(':memory:');
    try {
      discord.syncGuildMembers(db, [
        {user: {id: '513513270670262284', username: 'scheibo'}, roles: []},
        {user: {id: '283674461268344832', username: 'pmariglia'}, roles: []},
      ], 1_760_000_000);
      expect(db.isDiscordMember('513513270670262284')).toBe(true);
      expect(db.isDiscordMember('283674461268344832')).toBe(true);
      expect(db.isDiscordMember('999999999999999999')).toBe(false);
    } finally {
      db.close();
    }
  });

  test('removes departed Discord guild members on subsequent sync', () => {
    const db = new Database(':memory:');
    try {
      discord.syncGuildMembers(db, [
        {user: {id: '513513270670262284', username: 'scheibo'}, roles: []},
        {user: {id: '283674461268344832', username: 'pmariglia'}, roles: []},
      ], 1_760_000_000);
      discord.syncGuildMembers(db, [
        {user: {id: '513513270670262284', username: 'scheibo'}, roles: []},
      ], 1_760_000_060);
      expect(db.isDiscordMember('513513270670262284')).toBe(true);
      expect(db.isDiscordMember('283674461268344832')).toBe(false);
    } finally {
      db.close();
    }
  });

  test('skips SQLite writes when synced Discord guild roster is unchanged', () => {
    const db = new Database(':memory:');
    try {
      const roster: discord.GuildMember[] = [
        {user: {id: '513513270670262284', username: 'scheibo'}, roles: []},
      ];
      discord.syncGuildMembers(db, roster, 1_760_000_000);
      discord.syncGuildMembers(db, roster, 1_760_000_060);
      const row = db.db.prepare(
        'SELECT updated_at FROM discord_members WHERE id = ?'
      ).get('513513270670262284') as {updated_at: number};
      expect(row.updated_at).toBe(1_760_000_000);
    } finally {
      db.close();
    }
  });
});

describe('glossary slash commands', () => {
  const glossary = discord.loadGlossary();
  const {publicKey, privateKey} = crypto.generateKeyPairSync('ed25519');
  const verifyKey = publicKey.export({type: 'spki', format: 'der'}).subarray(12).toString('hex');

  function signedInteraction(
    payload: object,
    timestamp = String(Math.floor(Date.now() / 1000))
  ) {
    const body = JSON.stringify(payload);
    const sig = crypto
      .sign(undefined, Buffer.from(`${timestamp}${body}`), privateKey)
      .toString('hex');
    return {
      body,
      headers: {
        'x-signature-ed25519': sig,
        'x-signature-timestamp': timestamp,
      },
    };
  }

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('formats every static/glossary.yml entry within Discord 2000-char limit', () => {
    for (const [term, raw] of Object.entries(glossary)) {
      const reply = discord.formatGlossaryReply(term, raw);
      expect(reply.startsWith(`**[${term}](https://pkmn.ai/glossary/#`)).toBe(true);
      expect(reply.length).toBeLessThanOrEqual(2000);
      expect(reply).not.toMatch(/\{[^}]+\}/);
      expect(reply).not.toMatch(/\$`/);
    }
  });

  test('truncates oversized glossary definitions within 2000 characters', () => {
    const reply = discord.formatGlossaryReply('Long Term', 'word '.repeat(600));
    expect(reply.length).toBeLessThanOrEqual(2000);
    expect(reply).toContain('([more](https://pkmn.ai/glossary/#Long-Term))');
  });

  test('looks up glossary terms by exact key, ID, or {.dfn} alias', () => {
    expect(discord.lookupGlossary('NE', glossary)?.term).toBe('NE');
    expect(discord.lookupGlossary('ne', glossary)?.term).toBe('NE');
    expect(discord.lookupGlossary('nash', glossary)?.term).toBe('NE');
    expect(discord.lookupGlossary('Nash', glossary)?.term).toBe('NE');
    expect(discord.lookupGlossary('Nash equilibrium', glossary)?.term).toBe('NE');
    expect(discord.lookupGlossary('MNE', glossary)?.term).toBe('NE');
    expect(discord.lookupGlossary('alpha-beta', glossary)?.term).toBe('alpha-beta');
    expect(discord.lookupGlossary('alphabeta', glossary)?.term).toBe('alpha-beta');
    expect(discord.lookupGlossary('reinforcement learning', glossary)?.term).toBe('RL');
    expect(discord.lookupGlossary('nonexistentterm123', glossary)).toBeUndefined();
  });

  test('autocompletes matching glossary terms up to 25 choices', () => {
    expect(discord.autocompleteGlossary('', glossary)).toHaveLength(25);
    expect(discord.autocompleteGlossary('Nash', glossary)[0]).toEqual({
      name: 'Nash equilibrium (NE)',
      value: 'NE',
    });
    expect(discord.autocompleteGlossary('CFR', glossary)[0]).toEqual({name: 'CFR', value: 'CFR'});
  });

  test('rejects interaction requests with missing or invalid Ed25519 signature', () => {
    const ping = signedInteraction({type: 1});
    expect(discord.handleInteraction('{"type":1}', {}, verifyKey, glossary).status).toBe(401);
    // Bit-flipped signature
    const flipped = (ping.headers['x-signature-ed25519'][0] === '0' ? '1' : '0') +
      ping.headers['x-signature-ed25519'].slice(1);
    expect(
      discord.handleInteraction(
        ping.body,
        {...ping.headers, 'x-signature-ed25519': flipped},
        verifyKey,
        glossary
      ).status
    ).toBe(401);
    // Tampered body
    expect(
      discord.handleInteraction('{"type":2}', ping.headers, verifyKey, glossary).status
    ).toBe(401);
    // Wrong verifyKey
    const otherKey = crypto
      .generateKeyPairSync('ed25519')
      .publicKey.export({type: 'spki', format: 'der'})
      .subarray(12)
      .toString('hex');
    expect(discord.handleInteraction(ping.body, ping.headers, otherKey, glossary).status).toBe(401);
    // Malformed signature hex / missing verifyKey
    expect(
      discord.handleInteraction(
        ping.body,
        {...ping.headers, 'x-signature-ed25519': 'zzzz'},
        verifyKey,
        glossary
      ).status
    ).toBe(401);
    expect(
      discord.handleInteraction(ping.body, ping.headers, undefined, glossary).status
    ).toBe(401);
  });

  test('responds to signed PING interactions with PONG', () => {
    const ping = signedInteraction({type: 1});
    const res = discord.handleInteraction(ping.body, ping.headers, verifyKey, glossary);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body!)).toEqual({type: 1});
  });

  test('responds to /define with formatted glossary entry', () => {
    const cmd = signedInteraction({
      type: 2,
      data: {name: 'define', options: [{name: 'term', value: 'NE'}]},
    });
    const res = discord.handleInteraction(cmd.body, cmd.headers, verifyKey, glossary);
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body!) as {
      type: number;
      data: {content: string; flags: number};
    };
    expect(parsed.type).toBe(4);
    expect(parsed.data.flags).toBe(4);
    expect(parsed.data.content).toContain('**[NE](https://pkmn.ai/glossary/#NE)**:');
    expect(parsed.data.content).toContain('The **Nash equilibrium**');
    expect(parsed.data.content).toContain('[strategy](https://pkmn.ai/glossary/#strategy)');
  });

  test('responds ephemerally when /define receives an unknown term', () => {
    const unknown = signedInteraction({
      type: 2,
      data: {name: 'define', options: [{name: 'term', value: 'not-a-term'}]},
    });
    const res = discord.handleInteraction(unknown.body, unknown.headers, verifyKey, glossary);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body!)).toEqual({
      type: 4,
      data: {
        content: 'Unknown glossary term: `not-a-term`. See <https://pkmn.ai/glossary/>.',
        flags: 68,
      },
    });
  });

  test('responds to /define autocomplete interactions with matching choices', () => {
    const auto = signedInteraction({
      type: 4,
      data: {name: 'define', options: [{name: 'term', value: 'NE', focused: true}]},
    });
    const res = discord.handleInteraction(auto.body, auto.headers, verifyKey, glossary);
    expect(res.status).toBe(200);
    const data = JSON.parse(res.body!) as {
      type: number;
      data: {choices: Array<{name: string; value: string}>};
    };
    expect(data.type).toBe(8);
    expect(data.data.choices[0]).toEqual({name: 'NE', value: 'NE'});
  });

  test('formats every config/discord.yml faq entry within Discord 2000-char limit', () => {
    const faq = discord.loadConfig().faq ?? {};
    expect(Object.keys(faq).length).toBeGreaterThanOrEqual(12);
    for (const [topic, entry] of Object.entries(faq)) {
      const raw = typeof entry === 'string' ? entry : entry.answer;
      const reply = discord.formatFaqReply(topic, raw);
      expect(reply.startsWith(`**${topic}**`)).toBe(true);
      expect(reply.length).toBeLessThanOrEqual(2000);
      // Every HTTP(S) URL must be a Markdown link wrapped in `](<...>)` so Discord never shows
      // raw `https://` URLs or auto-embeds.
      for (const match of reply.matchAll(/https?:\/\/[^\s>)`]+/g)) {
        const start = match.index;
        const end = start + match[0].length;
        expect({
          topic,
          url: match[0],
          before: reply.slice(Math.max(0, start - 3), start),
          after: reply.slice(end, end + 2),
        }).toEqual({
          topic,
          url: match[0],
          before: '](<',
          after: '>)',
        });
      }
      // No relative Markdown links (Discord requires absolute URLs).
      expect(reply).not.toMatch(/\]\(\s*\/[^)]*\)/);
    }
  });

  const SAMPLE_FAQ: Record<string, discord.FaqEntry> = {
    OM: {aliases: ['arena'], answer: 'Olympus Mons evaluation arena.'},
    release: {aliases: ['rr'], answer: 'See [Responsible Release](<https://pkmn.ai/release>).'},
    apples: {aliases: ['apple', 'openwhip'], answer: 'Feeding apples to coding agents.'},
    simple: 'Plain string\nwrapped line.',
  };

  test('truncates oversized FAQ replies within 2000 characters', () => {
    const longReply = discord.formatFaqReply('long', 'word '.repeat(600));
    expect(longReply.length).toBeLessThanOrEqual(2000);
    expect(longReply.endsWith('…')).toBe(true);
  });

  test('formats FAQ paragraphs, lists, or blockquotes with wrapped lines collapsed', () => {
    expect(discord.formatFaqReply('simple', 'Plain string\nwrapped line.')).toBe(
      '**simple**: Plain string wrapped line.'
    );
    expect(discord.formatFaqReply('list', '- first\n  continued\n- second')).toBe(
      '**list**\n- first continued\n- second'
    );
    expect(discord.formatFaqReply('stars', '* first\n  continued\n* second')).toBe(
      '**stars**\n* first continued\n* second'
    );
    expect(discord.formatFaqReply('quote', '> line one\n> line two\n\nparagraph')).toBe(
      '**quote**\n> line one line two\n\nparagraph'
    );
  });

  test('looks up FAQ topics by key, plain string entry, alias, or prefix', () => {
    expect(discord.lookupFaq('OM', SAMPLE_FAQ)?.topic).toBe('OM');
    expect(discord.lookupFaq('om', SAMPLE_FAQ)?.topic).toBe('OM');
    expect(discord.lookupFaq('simple', SAMPLE_FAQ)).toEqual({
      topic: 'simple',
      answer: 'Plain string\nwrapped line.',
    });
    expect(discord.lookupFaq('rr', SAMPLE_FAQ)?.topic).toBe('release');
    expect(discord.lookupFaq('rel', SAMPLE_FAQ)?.topic).toBe('release');
    expect(discord.lookupFaq('openwh', SAMPLE_FAQ)?.topic).toBe('apples');
    expect(discord.lookupFaq('nonexistent-faq-123', SAMPLE_FAQ)).toBeUndefined();
  });

  test('autocompletes FAQ topics by key, alias, or answer body', () => {
    expect(discord.autocompleteFaq('', SAMPLE_FAQ)).toHaveLength(4);
    expect(discord.autocompleteFaq('OM', SAMPLE_FAQ)[0]).toEqual({name: 'OM', value: 'OM'});
    expect(discord.autocompleteFaq('rr', SAMPLE_FAQ)[0]).toEqual({
      name: 'rr (release)',
      value: 'release',
    });
    expect(discord.autocompleteFaq('openwhip', SAMPLE_FAQ)[0]).toEqual({
      name: 'openwhip (apples)',
      value: 'apples',
    });
    expect(discord.autocompleteFaq('Olympus', SAMPLE_FAQ)[0]).toEqual({
      name: 'OM',
      value: 'OM',
    });
  });

  const ESTABLISHED_MEMBER = {
    user: {id: 'u_est', username: 'veteran'},
    permissions: String(1n << 11n),
    joined_at: '2025-01-01T00:00:00.000000+00:00',
  };

  test('responds to bare /faq with an ephemeral topic browser', () => {
    const cmd = signedInteraction({
      type: 2,
      member: ESTABLISHED_MEMBER,
      data: {name: 'faq'},
    });
    const res = discord.handleInteraction(cmd.body, cmd.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
    });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body!) as {
      type: number;
      data: {
        content: string;
        flags: number;
        components: Array<{
          type: number;
          components: Array<{
            type: number;
            custom_id: string;
            options?: Array<{
              label: string;
              value: string;
              description?: string;
              default?: boolean;
            }>;
          }>;
        }>;
      };
    };
    expect(parsed.type).toBe(4);
    expect(parsed.data.flags).toBe(68);
    expect(parsed.data.content).toContain('Select an FAQ topic');
    expect(parsed.data.components).toHaveLength(1);
    const select = parsed.data.components[0].components[0];
    expect(select.type).toBe(3);
    expect(select.custom_id).toBe('faq:browse');
    expect(select.options).toContainEqual({
      label: 'release',
      value: 'release',
      description: 'rr',
    });
  });

  test('rejects /faq reply option when topic is omitted', () => {
    const missingTopic = signedInteraction({
      type: 2,
      member: ESTABLISHED_MEMBER,
      data: {name: 'faq', options: [{name: 'reply', value: '1565790270807605300'}]},
    });
    const missingRes = discord.handleInteraction(
      missingTopic.body,
      missingTopic.headers,
      verifyKey,
      glossary,
      {faq: SAMPLE_FAQ}
    );
    expect(JSON.parse(missingRes.body!)).toMatchObject({
      type: 4,
      data: {flags: 68, content: expect.stringContaining('specify a `topic`')},
    });
  });

  test('responds to /faq ephemerally with Broadcast for established members', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const estCmd = signedInteraction({
      type: 2,
      member: {
        user: {id: 'u1', username: 'alice'},
        permissions: String(1n << 11n),
        joined_at: new Date((nowSeconds - 7 * 86400) * 1000).toISOString(), // exactly 7 days
      },
      data: {name: 'faq', options: [{name: 'topic', value: 'rr'}]},
    });
    const estRes = discord.handleInteraction(estCmd.body, estCmd.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
      nowSeconds: () => nowSeconds,
    });
    expect(estRes.status).toBe(200);
    const estParsed = JSON.parse(estRes.body!) as {
      type: number;
      data: {
        content: string;
        flags: number;
        components: Array<{
          components: Array<{
            type: number;
            custom_id: string;
            label?: string;
            options?: Array<{value: string; default?: boolean}>;
          }>;
        }>;
      };
    };
    expect(estParsed.type).toBe(4);
    expect(estParsed.data.flags).toBe(68);
    expect(estParsed.data.content).toContain('**release**:');
    expect(estParsed.data.content).toContain('<https://pkmn.ai/release>');
    expect(estParsed.data.components).toHaveLength(2);
    expect(
      estParsed.data.components[0].components[0].options?.find(o => o.value === 'release')?.default
    ).toBe(true);
    expect(estParsed.data.components[1].components[0]).toMatchObject({
      type: 2,
      label: 'Broadcast',
      custom_id: 'faq:broadcast:release',
    });
  });

  test('omits Broadcast on /faq for new members, muted channels, or missing bot token', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    // 1 second shy of 7 days: no Broadcast button
    const newCmd = signedInteraction({
      type: 2,
      member: {
        user: {id: 'u2', username: 'newbie'},
        permissions: String(1n << 11n),
        joined_at: new Date((nowSeconds - 7 * 86400 + 1) * 1000).toISOString(),
      },
      data: {name: 'faq', options: [{name: 'topic', value: 'rr'}]},
    });
    const newRes = discord.handleInteraction(newCmd.body, newCmd.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
      nowSeconds: () => nowSeconds,
    });
    const newParsed = JSON.parse(newRes.body!) as {
      data: {flags: number; content: string; components: unknown[]};
    };
    expect(newParsed.data.flags).toBe(68);
    expect(newParsed.data.content).toContain('**release**:');
    expect(newParsed.data.components).toHaveLength(1);

    const noPermCmd = signedInteraction({
      type: 2,
      member: {...ESTABLISHED_MEMBER, permissions: '0'},
      data: {name: 'faq', options: [{name: 'topic', value: 'rr'}]},
    });
    const noPermParsed = JSON.parse(
      discord.handleInteraction(noPermCmd.body, noPermCmd.headers, verifyKey, glossary, {
        faq: SAMPLE_FAQ,
      }).body!
    ) as {data: {components: unknown[]}};
    expect(noPermParsed.data.components).toHaveLength(1);

    const estCmd = signedInteraction({
      type: 2,
      member: ESTABLISHED_MEMBER,
      data: {name: 'faq', options: [{name: 'topic', value: 'rr'}]},
    });
    const noTokenParsed = JSON.parse(
      discord.handleInteraction(estCmd.body, estCmd.headers, verifyKey, glossary, {
        faq: SAMPLE_FAQ,
        canReply: false,
        nowSeconds: () => nowSeconds,
      }).body!
    ) as {data: {components: unknown[]}};
    expect(noTokenParsed.data.components).toHaveLength(1);
  });

  test('/faq public:true posts publicly for established members with rate limiting', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const guard = new discord.FaqReplyGuard();
    const estPub = signedInteraction({
      type: 2,
      channel_id: '689316506265321535',
      member: ESTABLISHED_MEMBER,
      data: {
        name: 'faq',
        options: [
          {name: 'topic', value: 'rr'},
          {name: 'public', value: true},
        ],
      },
    });
    const res = discord.handleInteraction(estPub.body, estPub.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
      faqReplyGuard: guard,
      nowSeconds: () => nowSeconds,
    });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body!) as {type: number; data: {content: string; flags: number}};
    expect(parsed.type).toBe(4);
    expect(parsed.data.flags).toBe(4);
    expect(parsed.data.content).toContain('**release**:');

    // Immediate repeat by same user is rate-limited ephemerally
    const repeat = discord.handleInteraction(estPub.body, estPub.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
      faqReplyGuard: guard,
      nowSeconds: () => nowSeconds,
    });
    expect(JSON.parse(repeat.body!)).toMatchObject({
      type: 4,
      data: {flags: 68, content: expect.stringContaining('wait a moment')},
    });
  });

  test('/faq public:true falls back to ephemeral for new members or rejects muted members', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const newPub = signedInteraction({
      type: 2,
      channel_id: '689316506265321535',
      member: {
        user: {id: 'u_new', username: 'newbie'},
        permissions: String(1n << 11n),
        joined_at: new Date((nowSeconds - 2 * 86400) * 1000).toISOString(),
      },
      data: {
        name: 'faq',
        options: [
          {name: 'topic', value: 'rr'},
          {name: 'public', value: true},
        ],
      },
    });
    const newRes = discord.handleInteraction(newPub.body, newPub.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
      nowSeconds: () => nowSeconds,
    });
    const newParsed = JSON.parse(newRes.body!) as {
      type: number;
      data: {content: string; flags: number; components: unknown[]};
    };
    expect(newParsed.type).toBe(4);
    expect(newParsed.data.flags).toBe(68);
    expect(newParsed.data.content).toContain('**release**:');
    expect(newParsed.data.components).toHaveLength(1);

    const mutedPub = signedInteraction({
      type: 2,
      channel_id: '689316506265321535',
      member: {...ESTABLISHED_MEMBER, permissions: '0'},
      data: {
        name: 'faq',
        options: [
          {name: 'topic', value: 'rr'},
          {name: 'public', value: true},
        ],
      },
    });
    const mutedRes = discord.handleInteraction(
      mutedPub.body,
      mutedPub.headers,
      verifyKey,
      glossary,
      {faq: SAMPLE_FAQ, nowSeconds: () => nowSeconds}
    );
    expect(JSON.parse(mutedRes.body!)).toMatchObject({
      type: 4,
      data: {flags: 68, content: expect.stringContaining('do not have permission')},
    });
  });

  test('faq:browse updates ephemeral message in place with member-appropriate actions', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const browseEst = signedInteraction({
      type: 3,
      channel_id: '689316506265321535',
      member: ESTABLISHED_MEMBER,
      data: {component_type: 3, custom_id: 'faq:browse', values: ['OM']},
    });
    const browseRes = discord.handleInteraction(
      browseEst.body,
      browseEst.headers,
      verifyKey,
      glossary,
      {faq: SAMPLE_FAQ, nowSeconds: () => nowSeconds}
    );
    const browseParsed = JSON.parse(browseRes.body!) as {
      type: number;
      data: {
        content: string;
        components: Array<{components: Array<{custom_id: string; label?: string}>}>;
      };
    };
    expect(browseParsed.type).toBe(7);
    expect(browseParsed.data.content).toContain('**OM**');
    expect(browseParsed.data.components).toHaveLength(2);
    expect(browseParsed.data.components[1].components[0].custom_id).toBe('faq:broadcast:OM');

    const recentJoinedAt = new Date((nowSeconds - 86400) * 1000).toISOString();
    const browseNew = signedInteraction({
      type: 3,
      channel_id: '689316506265321535',
      member: {
        user: {id: 'u_new', username: 'newbie'},
        permissions: String(1n << 11n),
        joined_at: recentJoinedAt,
      },
      data: {component_type: 3, custom_id: 'faq:browse', values: ['OM']},
    });
    const browseNewParsed = JSON.parse(
      discord.handleInteraction(browseNew.body, browseNew.headers, verifyKey, glossary, {
        faq: SAMPLE_FAQ,
        nowSeconds: () => nowSeconds,
      }).body!
    ) as {type: number; data: {components: unknown[]}};
    expect(browseNewParsed.type).toBe(7);
    expect(browseNewParsed.data.components).toHaveLength(1);
  });

  test('faq:broadcast enforces 7-day gate, rate limits cleanly, and prevents double-post', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const guard = new discord.FaqReplyGuard();
    const recentJoinedAt = new Date((nowSeconds - 86400) * 1000).toISOString();
    const badBroadcast = signedInteraction({
      type: 3,
      application_id: '111',
      token: 'tok_bc',
      channel_id: '689316506265321535',
      message: {id: 'eph_1'},
      member: {
        user: {id: 'u_new', username: 'newbie'},
        permissions: String(1n << 11n),
        joined_at: recentJoinedAt,
      },
      data: {component_type: 2, custom_id: 'faq:broadcast:OM'},
    });
    const badBcRes = discord.handleInteraction(
      badBroadcast.body,
      badBroadcast.headers,
      verifyKey,
      glossary,
      {faq: SAMPLE_FAQ, faqReplyGuard: guard, nowSeconds: () => nowSeconds}
    );
    expect(badBcRes.pendingFaqReply).toBeUndefined();
    expect(JSON.parse(badBcRes.body!)).toMatchObject({
      type: 7,
      data: {content: expect.stringContaining('7 days')},
    });

    let now = nowSeconds;
    const makeBroadcast = (msgId: string, topic = 'OM') => signedInteraction({
      type: 3,
      application_id: '111',
      token: 'tok_bc',
      channel_id: '689316506265321535',
      message: {id: msgId},
      member: ESTABLISHED_MEMBER,
      data: {component_type: 2, custom_id: `faq:broadcast:${topic}`},
    });
    const bc1 = makeBroadcast('eph_100', 'OM');
    const bc1Res = discord.handleInteraction(bc1.body, bc1.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
      faqReplyGuard: guard,
      nowSeconds: () => now,
    });
    expect(JSON.parse(bc1Res.body!)).toEqual({type: 6});
    expect(bc1Res.pendingFaqReply).toEqual({
      channelId: '689316506265321535',
      topic: 'OM',
      content: expect.stringContaining('**OM**'),
      applicationId: '111',
      interactionToken: 'tok_bc',
      userId: 'u_est',
    });

    // Rapid second broadcast on another ephemeral message is rate-limited without poisoning claim
    const bc2 = makeBroadcast('eph_200', 'release');
    const bc2Res = discord.handleInteraction(bc2.body, bc2.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
      faqReplyGuard: guard,
      nowSeconds: () => now,
    });
    expect(bc2Res.pendingFaqReply).toBeUndefined();
    expect(JSON.parse(bc2Res.body!)).toMatchObject({
      type: 7,
      data: {content: expect.stringContaining('wait a moment')},
    });

    // After cooldown expires, retrying eph_200 works while re-clicking eph_100 says Already posted
    now += 15;
    const bc2Retry = discord.handleInteraction(bc2.body, bc2.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
      faqReplyGuard: guard,
      nowSeconds: () => now,
    });
    expect(bc2Retry.pendingFaqReply?.topic).toBe('release');

    now += 15;
    const bc1Dup = discord.handleInteraction(bc1.body, bc1.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
      faqReplyGuard: guard,
      nowSeconds: () => now,
    });
    expect(bc1Dup.pendingFaqReply).toBeUndefined();
    expect(JSON.parse(bc1Dup.body!)).toEqual({
      type: 7,
      data: {content: 'Already posted.', components: []},
    });
  });

  test('responds ephemerally when /faq receives an unknown topic', () => {
    const unknown = signedInteraction({
      type: 2,
      data: {name: 'faq', options: [{name: 'topic', value: 'not-a-topic'}]},
    });
    const res = discord.handleInteraction(unknown.body, unknown.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
    });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body!) as {
      type: number;
      data: {content: string; flags: number};
    };
    expect(parsed.type).toBe(4);
    expect(parsed.data.flags).toBe(68);
    expect(parsed.data.content).toContain('Unknown FAQ topic: `not-a-topic`.');
    expect(parsed.data.content).toContain('`OM`');
  });

  test('responds to /faq autocomplete interactions with matching choices', () => {
    const auto = signedInteraction({
      type: 4,
      data: {name: 'faq', options: [{name: 'topic', value: 'rr', focused: true}]},
    });
    const res = discord.handleInteraction(auto.body, auto.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
    });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body!) as {
      type: number;
      data: {choices: Array<{name: string; value: string}>};
    };
    expect(parsed.type).toBe(8);
    expect(parsed.data.choices[0]).toEqual({
      name: 'rr (release)',
      value: 'release',
    });
  });

  test('parses raw message IDs, channel-message pairs, and Discord message links', () => {
    expect(discord.parseMessageTarget('1565790270807605300')).toEqual({
      messageId: '1565790270807605300',
    });
    expect(discord.parseMessageTarget('689316506265321535-1565790270807605300')).toEqual({
      channelId: '689316506265321535',
      messageId: '1565790270807605300',
    });
    expect(
      discord.parseMessageTarget(
        '<https://ptb.discord.com/channels/689316505560809576/689316506265321535/1565790270807605300>'
      )
    ).toEqual({
      guildId: '689316505560809576',
      channelId: '689316506265321535',
      messageId: '1565790270807605300',
    });
    expect(
      discord.parseMessageTarget(
        'https://canary.discordapp.com/channels/@me/689316506265321535/1565790270807605300?foo=1'
      )
    ).toEqual({
      guildId: '@me',
      channelId: '689316506265321535',
      messageId: '1565790270807605300',
    });
    expect(discord.parseMessageTarget('')).toBeUndefined();
    expect(discord.parseMessageTarget('not-an-id')).toBeUndefined();
    expect(
      discord.parseMessageTarget('http://discord.com/channels/1/2/3')
    ).toBeUndefined();
    expect(
      discord.parseMessageTarget('https://evil.example/channels/1/2/3')
    ).toBeUndefined();
  });

  test('defers /faq with reply option for message IDs and links', () => {
    const byId = signedInteraction({
      type: 2,
      application_id: '111',
      token: 'tok_abc.123',
      guild_id: '689316505560809576',
      channel_id: '689316506265321535',
      member: {joined_at: '2025-01-01T00:00:00Z'},
      data: {
        name: 'faq',
        options: [
          {name: 'topic', value: 'rr'},
          {name: 'reply', value: '1565790270807605300'},
        ],
      },
    });
    const res = discord.handleInteraction(byId.body, byId.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body!)).toEqual({type: 5, data: {flags: 64}});
    expect(res.pendingFaqReply).toEqual({
      channelId: '689316506265321535',
      messageId: '1565790270807605300',
      topic: 'release',
      content: expect.stringContaining('**release**:'),
      applicationId: '111',
      interactionToken: 'tok_abc.123',
    });

    const byLink = signedInteraction({
      type: 2,
      application_id: '111',
      token: 'tok_abc.123',
      guild_id: '689316505560809576',
      channel_id: '689316506265321535',
      member: {joined_at: '2025-01-01T00:00:00Z'},
      data: {
        name: 'faq',
        options: [
          {name: 'topic', value: 'OM'},
          {
            name: 'reply',
            value:
              'https://discord.com/channels/689316505560809576/689316506265321535/1565790270807605300',
          },
        ],
      },
    });
    const linkRes = discord.handleInteraction(byLink.body, byLink.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
    });
    expect(linkRes.status).toBe(200);
    expect(JSON.parse(linkRes.body!)).toEqual({type: 5, data: {flags: 64}});
    expect(linkRes.pendingFaqReply?.messageId).toBe('1565790270807605300');
  });

  test('gates /faq reply behind 7-day server membership', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const newMember = {
      user: {id: 'u_new', username: 'newbie'},
      permissions: String(1n << 11n),
      joined_at: new Date((nowSeconds - 4 * 86400) * 1000).toISOString(),
    };
    const replySlash = signedInteraction({
      type: 2,
      application_id: '111',
      token: 'tok_new',
      guild_id: '689316505560809576',
      channel_id: '689316506265321535',
      member: newMember,
      data: {
        name: 'faq',
        options: [
          {name: 'topic', value: 'rr'},
          {name: 'reply', value: '1565790270807605300'},
        ],
      },
    });
    const slashRes = discord.handleInteraction(
      replySlash.body,
      replySlash.headers,
      verifyKey,
      glossary,
      {faq: SAMPLE_FAQ, nowSeconds: () => nowSeconds}
    );
    expect(slashRes.pendingFaqReply).toBeUndefined();
    expect(JSON.parse(slashRes.body!)).toMatchObject({
      type: 4,
      data: {flags: 68, content: expect.stringContaining('7 days')},
    });
  });

  test('gates Reply with FAQ context menu and select component behind 7-day membership', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const newMember = {
      user: {id: 'u_new', username: 'newbie'},
      permissions: String(1n << 11n),
      joined_at: new Date((nowSeconds - 4 * 86400) * 1000).toISOString(),
    };
    const contextMenu = signedInteraction({
      type: 2,
      channel_id: '689316506265321535',
      member: newMember,
      data: {type: 3, name: 'Reply with FAQ', target_id: '1565790270807605300'},
    });
    const menuRes = discord.handleInteraction(
      contextMenu.body,
      contextMenu.headers,
      verifyKey,
      glossary,
      {faq: SAMPLE_FAQ, nowSeconds: () => nowSeconds}
    );
    expect(JSON.parse(menuRes.body!)).toMatchObject({
      type: 4,
      data: {flags: 68, content: expect.stringContaining('7 days')},
    });

    const selectComponent = signedInteraction({
      type: 3,
      application_id: '111',
      token: 'tok_new',
      channel_id: '689316506265321535',
      member: newMember,
      data: {
        component_type: 3,
        custom_id: 'faq:reply:1565790270807605300',
        values: ['release'],
      },
    });
    const compRes = discord.handleInteraction(
      selectComponent.body,
      selectComponent.headers,
      verifyKey,
      glossary,
      {faq: SAMPLE_FAQ, nowSeconds: () => nowSeconds}
    );
    expect(compRes.pendingFaqReply).toBeUndefined();
    expect(JSON.parse(compRes.body!)).toMatchObject({
      type: 7,
      data: {content: expect.stringContaining('7 days'), components: []},
    });
  });

  test('rejects invalid /faq reply target strings', () => {
    const bad = signedInteraction({
      type: 2,
      application_id: '111',
      token: 'tok_abc',
      guild_id: '689316505560809576',
      channel_id: '689316506265321535',
      member: ESTABLISHED_MEMBER,
      data: {name: 'faq', options: [{name: 'topic', value: 'rr'}, {name: 'reply', value: 'nope'}]},
    });
    const badRes = discord.handleInteraction(bad.body, bad.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
    });
    expect(badRes.pendingFaqReply).toBeUndefined();
    expect(JSON.parse(badRes.body!)).toMatchObject({
      type: 4,
      data: {flags: 68, content: expect.stringContaining('Invalid message link or ID')},
    });
  });

  test('rejects cross-channel or cross-server /faq reply links', () => {
    const base = {
      type: 2,
      application_id: '111',
      token: 'tok_abc',
      guild_id: '689316505560809576',
      channel_id: '689316506265321535',
      member: ESTABLISHED_MEMBER,
    };
    const otherChan = signedInteraction({
      ...base,
      data: {
        name: 'faq',
        options: [
          {name: 'topic', value: 'rr'},
          {name: 'reply', value: 'https://discord.com/channels/689316505560809576/999/1565790270'},
        ],
      },
    });
    const chanRes = discord.handleInteraction(
      otherChan.body,
      otherChan.headers,
      verifyKey,
      glossary,
      {faq: SAMPLE_FAQ}
    );
    expect(chanRes.pendingFaqReply).toBeUndefined();
    expect(JSON.parse(chanRes.body!)).toMatchObject({
      type: 4,
      data: {flags: 68, content: expect.stringContaining('different channel')},
    });

    const otherGuild = signedInteraction({
      ...base,
      data: {
        name: 'faq',
        options: [
          {name: 'topic', value: 'rr'},
          {name: 'reply', value: 'https://discord.com/channels/999/689316506265321535/1565790270'},
        ],
      },
    });
    const guildRes = discord.handleInteraction(
      otherGuild.body,
      otherGuild.headers,
      verifyKey,
      glossary,
      {faq: SAMPLE_FAQ}
    );
    expect(guildRes.pendingFaqReply).toBeUndefined();
    expect(JSON.parse(guildRes.body!)).toMatchObject({
      type: 4,
      data: {flags: 68, content: expect.stringContaining('different server')},
    });
  });

  test('rejects /faq reply when bot token is unavailable', () => {
    const unavail = signedInteraction({
      type: 2,
      application_id: '111',
      token: 'tok_abc',
      guild_id: '689316505560809576',
      channel_id: '689316506265321535',
      data: {
        name: 'faq',
        options: [{name: 'topic', value: 'rr'}, {name: 'reply', value: '1565790270'}],
      },
    });
    const unavailRes = discord.handleInteraction(
      unavail.body,
      unavail.headers,
      verifyKey,
      glossary,
      {faq: SAMPLE_FAQ, canReply: false}
    );
    expect(unavailRes.pendingFaqReply).toBeUndefined();
    expect(JSON.parse(unavailRes.body!)).toMatchObject({
      type: 4,
      data: {flags: 68, content: 'FAQ replies are temporarily unavailable.'},
    });
  });

  test('renders ephemeral select menu for Reply with FAQ context menu command', () => {
    const menu = signedInteraction({
      type: 2,
      channel_id: '689316506265321535',
      member: ESTABLISHED_MEMBER,
      data: {type: 3, name: 'Reply with FAQ', target_id: '1565790270807605300'},
    });
    const menuRes = discord.handleInteraction(menu.body, menu.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
    });
    expect(menuRes.status).toBe(200);
    const parsed = JSON.parse(menuRes.body!) as {
      type: number;
      data: {
        content: string;
        flags: number;
        components: Array<{
          type: number;
          components: Array<{
            type: number;
            custom_id: string;
            options: Array<{label: string; value: string; description?: string}>;
          }>;
        }>;
      };
    };
    expect(parsed.type).toBe(4);
    expect(parsed.data.flags).toBe(68);
    const select = parsed.data.components[0].components[0];
    expect(select.type).toBe(3);
    expect(select.custom_id).toBe('faq:reply:1565790270807605300');
    expect(select.options).toContainEqual({
      label: 'release',
      value: 'release',
      description: 'rr',
    });
    expect(select.options).toContainEqual({
      label: 'simple',
      value: 'simple',
    });
  });

  test('defers Reply with FAQ select menu selection into pendingFaqReply', () => {
    const pick = signedInteraction({
      type: 3,
      application_id: '111',
      token: 'tok_xyz',
      channel_id: '689316506265321535',
      member: {joined_at: '2025-01-01T00:00:00Z'},
      data: {
        component_type: 3,
        custom_id: 'faq:reply:1565790270807605300',
        values: ['release'],
      },
    });
    const pickRes = discord.handleInteraction(pick.body, pick.headers, verifyKey, glossary, {
      faq: SAMPLE_FAQ,
    });
    expect(pickRes.status).toBe(200);
    expect(JSON.parse(pickRes.body!)).toEqual({type: 6});
    expect(pickRes.pendingFaqReply).toEqual({
      channelId: '689316506265321535',
      messageId: '1565790270807605300',
      topic: 'release',
      content: expect.stringContaining('**release**:'),
      applicationId: '111',
      interactionToken: 'tok_xyz',
    });
  });

  test('rejects malformed custom_id or unknown topic on Reply with FAQ select', () => {
    const badPick = signedInteraction({
      type: 3,
      channel_id: '689316506265321535',
      data: {component_type: 3, custom_id: 'faq:reply:not-a-snowflake', values: ['release']},
    });
    expect(
      discord.handleInteraction(badPick.body, badPick.headers, verifyKey, glossary, {
        faq: SAMPLE_FAQ,
      }).status
    ).toBe(400);

    const unknownPick = signedInteraction({
      type: 3,
      application_id: '111',
      token: 'tok_xyz',
      channel_id: '689316506265321535',
      member: ESTABLISHED_MEMBER,
      data: {component_type: 3, custom_id: 'faq:reply:1565790270807605300', values: ['nope']},
    });
    const unknownRes = discord.handleInteraction(
      unknownPick.body,
      unknownPick.headers,
      verifyKey,
      glossary,
      {faq: SAMPLE_FAQ}
    );
    expect(JSON.parse(unknownRes.body!)).toEqual({
      type: 7,
      data: {content: 'Unknown FAQ topic.', components: []},
    });
  });

  test('completeFaqReply posts channel reply and updates interaction', async () => {
    const calls: Array<{
      method: string;
      url: string;
      headers: Record<string, string>;
      body?: string;
    }> = [];
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? 'GET',
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body as string | undefined,
      });
      return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve({id: 'm1'})});
    }) as unknown as typeof fetch;

    const ok = await discord.completeFaqReply('bot-tok', {
      channelId: '689316506265321535',
      messageId: '1565790270807605300',
      topic: 'release',
      content: '**release**: See guidelines.',
      applicationId: '111',
      interactionToken: 'tok_xyz',
    });
    expect(ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toBe('https://discord.com/api/v10/channels/689316506265321535/messages');
    expect(calls[0].headers.Authorization).toBe('Bot bot-tok');
    expect(JSON.parse(calls[0].body!)).toEqual({
      content: '**release**: See guidelines.',
      flags: 4,
      message_reference: {
        message_id: '1565790270807605300',
        fail_if_not_exists: true,
      },
      allowed_mentions: {
        parse: [],
        replied_user: true,
      },
    });
    expect(calls[1].method).toBe('PATCH');
    expect(calls[1].url).toBe(
      'https://discord.com/api/v10/webhooks/111/tok_xyz/messages/@original'
    );
    expect(calls[1].headers.Authorization).toBeUndefined();
    expect(JSON.parse(calls[1].body!)).toEqual({
      content: 'Replied with **release**.',
      components: [],
    });
  });

  test('completeFaqReply broadcasts without message_reference when no messageId', async () => {
    const calls: Array<{method: string; url: string; body?: string}> = [];
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? 'GET',
        url: String(url),
        body: init?.body as string | undefined,
      });
      return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve({id: 'm2'})});
    }) as unknown as typeof fetch;

    const ok = await discord.completeFaqReply('bot-tok', {
      channelId: '689316506265321535',
      topic: 'release',
      content: '**release**: See guidelines.',
      applicationId: '111',
      interactionToken: 'tok_bc',
    });
    expect(ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[0].body!)).toEqual({
      content: '**release**: See guidelines.',
      flags: 4,
      allowed_mentions: {parse: []},
    });
    expect(JSON.parse(calls[1].body!)).toEqual({
      content: 'Posted **release** to the channel.',
      components: [],
    });
  });

  test('completeFaqReply reports 400, 404, or 403 failures back to the interaction', async () => {
    const origError = console.error;
    console.error = () => {};
    try {
      for (const [status, expected] of [
        [400, 'deleted or belong to a different channel'],
        [404, 'deleted or belong to a different channel'],
        [403, 'missing permissions'],
      ] as const) {
        const patchBodies: string[] = [];
        globalThis.fetch = ((url: string, init?: RequestInit) => {
          if (String(url).includes('/channels/')) {
            return Promise.resolve({
              status,
              ok: false,
              text: () => Promise.resolve('err'),
            });
          }
          patchBodies.push(init?.body as string);
          return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve({})});
        }) as unknown as typeof fetch;

        const ok = await discord.completeFaqReply('bot-tok', {
          channelId: '689316506265321535',
          messageId: '1565790270807605300',
          topic: 'release',
          content: '**release**: See guidelines.',
          applicationId: '111',
          interactionToken: 'tok_xyz',
        });
        expect(ok).toBe(false);
        expect(patchBodies).toHaveLength(1);
        expect(JSON.parse(patchBodies[0])).toEqual({
          content: expect.stringContaining(expected),
          components: [],
        });
      }
    } finally {
      console.error = origError;
    }
  });

  test('/faq reply rejects members lacking SEND_MESSAGES permission', () => {
    const req = signedInteraction({
      type: 2,
      application_id: '111',
      token: 'tok_perm',
      guild_id: '222',
      channel_id: '689316506265321535',
      member: {
        user: {id: 'u1', username: 'alice'},
        permissions: '0',
        joined_at: '2025-01-01T00:00:00Z',
      },
      data: {
        name: 'faq',
        options: [
          {name: 'topic', value: 'release'},
          {name: 'reply', value: '1565790270807605300'},
        ],
      },
    });
    const res = discord.handleInteraction(req.body, req.headers, verifyKey, {}, {
      faq: {release: 'See guidelines.'},
      canReply: true,
    });
    expect(res.status).toBe(200);
    expect(res.pendingFaqReply).toBeUndefined();
    expect(JSON.parse(res.body!).data.content).toContain('do not have permission');
  });

  test('/faq reply enforces SEND_MESSAGES_IN_THREADS inside thread channels', () => {
    const sendOnly = String(1n << 11n);
    const sendInThreads = String(1n << 38n);
    const makeReq = (permissions: string) => signedInteraction({
      type: 2,
      application_id: '111',
      token: 'tok_thread',
      guild_id: '222',
      channel_id: '689316506265321535',
      channel: {id: '689316506265321535', type: 11},
      member: {
        user: {id: 'u1', username: 'alice'},
        permissions,
        joined_at: '2025-01-01T00:00:00Z',
      },
      data: {
        name: 'faq',
        options: [
          {name: 'topic', value: 'release'},
          {name: 'reply', value: '1565790270807605300'},
        ],
      },
    });
    const deniedReq = makeReq(sendOnly);
    const denied = discord.handleInteraction(
      deniedReq.body,
      deniedReq.headers,
      verifyKey,
      {},
      {faq: {release: 'See guidelines.'}, canReply: true}
    );
    expect(denied.pendingFaqReply).toBeUndefined();
    const allowedReq = makeReq(sendInThreads);
    const allowed = discord.handleInteraction(
      allowedReq.body,
      allowedReq.headers,
      verifyKey,
      {},
      {faq: {release: 'See guidelines.'}, canReply: true}
    );
    expect(allowed.pendingFaqReply?.userId).toBe('u1');
  });

  test('FaqReplyGuard rate-limits rapid repeat FAQ replies per user or target message', () => {
    const guard = new discord.FaqReplyGuard();
    let now = Math.floor(Date.now() / 1000);
    const reqFor = (userId: string, messageId: string) => signedInteraction({
      type: 2,
      application_id: '111',
      token: 'tok_rl',
      guild_id: '222',
      channel_id: '689316506265321535',
      member: {
        user: {id: userId, username: userId},
        permissions: String(1n << 11n),
        joined_at: '2025-01-01T00:00:00Z',
      },
      data: {
        name: 'faq',
        options: [
          {name: 'topic', value: 'release'},
          {name: 'reply', value: messageId},
        ],
      },
    });
    const ctx = {
      faq: {release: 'See guidelines.'},
      canReply: true,
      faqReplyGuard: guard,
      nowSeconds: () => now,
    };
    const r1 = reqFor('u1', '100001');
    expect(discord.handleInteraction(r1.body, r1.headers, verifyKey, {}, ctx).pendingFaqReply)
      .toBeDefined();
    // Same user within 10s cooldown is rejected even on a different message
    const r2 = reqFor('u1', '100002');
    expect(discord.handleInteraction(r2.body, r2.headers, verifyKey, {}, ctx).pendingFaqReply)
      .toBeUndefined();
    // Different user targeting the same message within 30s is also rejected
    const r3 = reqFor('u2', '100001');
    expect(discord.handleInteraction(r3.body, r3.headers, verifyKey, {}, ctx).pendingFaqReply)
      .toBeUndefined();
    // After 30s, both cooldowns expire
    now += 31;
    expect(discord.handleInteraction(r3.body, r3.headers, verifyKey, {}, ctx).pendingFaqReply)
      .toBeDefined();
  });

  test('Reply with FAQ select menu deduplicates repeat submissions on the same message', () => {
    const guard = new discord.FaqReplyGuard();
    let now = Math.floor(Date.now() / 1000);
    const makeSelect = (topic: string) => signedInteraction({
      type: 3,
      application_id: '111',
      token: 'tok_sel',
      guild_id: '222',
      channel_id: '689316506265321535',
      message: {id: 'ephemeral_msg_999'},
      member: {
        user: {id: 'u1', username: 'alice'},
        permissions: String(1n << 11n),
        joined_at: '2025-01-01T00:00:00Z',
      },
      data: {
        custom_id: 'faq:reply:1565790270807605300',
        component_type: 3,
        values: [topic],
      },
    });
    const ctx = {
      faq: {release: 'See guidelines.', rules: 'See rules.'},
      canReply: true,
      faqReplyGuard: guard,
      nowSeconds: () => now,
    };
    const firstReq = makeSelect('release');
    const first = discord.handleInteraction(firstReq.body, firstReq.headers, verifyKey, {}, ctx);
    expect(first.pendingFaqReply?.topic).toBe('release');
    // Even after cooldown expires, reusing the same ephemeral select message is rejected
    now += 40;
    const secondReq = makeSelect('rules');
    const second = discord.handleInteraction(secondReq.body, secondReq.headers, verifyKey, {}, ctx);
    expect(second.pendingFaqReply).toBeUndefined();
    expect(JSON.parse(second.body!)).toEqual({
      type: 7,
      data: {content: 'Already replied.', components: []},
    });
  });

  test('registers /define command via PUT when missing on guild', async () => {
    const calls: Array<{method: string; url: string; body?: string}> = [];
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({method, url: String(url), body: init?.body as string | undefined});
      if (String(url).endsWith('/oauth2/applications/@me')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: 'app1', verify_key: verifyKey}),
        });
      }
      return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve([])});
    }) as unknown as typeof fetch;

    const app = await discord.syncCommands('token', 'guild1', new Map());
    expect(app).toEqual({id: 'app1', verify_key: verifyKey});
    expect(calls.map(c => c.method)).toEqual(['GET', 'GET', 'PUT']);
    expect(JSON.parse(calls[2].body!)).toEqual(discord.COMMANDS);
  });

  test('skips command PUT when remote or cached commands already match', async () => {
    const calls: Array<{method: string; url: string; body?: string}> = [];
    let currentCmds: object[] = [];
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({method, url: String(url), body: init?.body as string | undefined});
      if (String(url).endsWith('/oauth2/applications/@me')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: 'app1', verify_key: verifyKey}),
        });
      }
      if (method === 'PUT') {
        const sent = JSON.parse(init?.body as string) as discord.Command[];
        currentCmds = sent.map(c => ({description: '', ...c}));
      }
      return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve(currentCmds)});
    }) as unknown as typeof fetch;

    const state = new Map<string, string | undefined>();
    await discord.syncCommands('token', 'guild1', state);
    await discord.syncCommands('token', 'guild1', state);
    expect(calls).toHaveLength(3);

    await discord.syncCommands('token', 'guild1', new Map());
    expect(calls.map(c => c.method)).toEqual(['GET', 'GET', 'PUT', 'GET', 'GET']);
  });

  test('mounts POST /discord/interactions route on Polka', async () => {
    const db = new Database(':memory:');
    const app = polka();
    const handle = discord.register(app, {db, token: '', vgcToken: '', verifyKey});
    const server = http.createServer((req, res) => app.handler(req as polka.Request, res));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as {port: number};
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const ping = signedInteraction({type: 1});
      const res = await realFetch(`${baseUrl}/discord/interactions`, {
        method: 'POST',
        headers: ping.headers,
        body: ping.body,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({type: 1});

      // Signed /faq serves config/discord.yml faq entries ephemerally by default.
      const faqCmd = signedInteraction({
        type: 2,
        data: {name: 'faq', options: [{name: 'topic', value: 'teams'}]},
      });
      const faqRes = await realFetch(`${baseUrl}/discord/interactions`, {
        method: 'POST',
        headers: faqCmd.headers,
        body: faqCmd.body,
      });
      expect(faqRes.status).toBe(200);
      const faqBody = await faqRes.json() as {type: number; data: {content: string; flags: number}};
      expect(faqBody.type).toBe(4);
      expect(faqBody.data.flags).toBe(68);
      expect(faqBody.data.content).toContain('https://github.com/pkmn/teams');

      // Reply flow reports unavailable when no bot token is configured on the server.
      const faqReplyCmd = signedInteraction({
        type: 2,
        application_id: '111',
        token: 'tok_abc',
        channel_id: '689316506265321535',
        data: {
          name: 'faq',
          options: [
            {name: 'topic', value: 'teams'},
            {name: 'reply', value: '1565790270807605300'},
          ],
        },
      });
      const faqReplyRes = await realFetch(`${baseUrl}/discord/interactions`, {
        method: 'POST',
        headers: faqReplyCmd.headers,
        body: faqReplyCmd.body,
      });
      expect(faqReplyRes.status).toBe(200);
      expect(await faqReplyRes.json()).toEqual({
        type: 4,
        data: {content: 'FAQ replies are temporarily unavailable.', flags: 68},
      });

      // Unsigned request returns 401.
      const unauth = await realFetch(`${baseUrl}/discord/interactions`, {
        method: 'POST',
        body: '{"type":1}',
      });
      expect(unauth.status).toBe(401);

      // Signed malformed JSON returns 400.
      const badJsonBody = '{not-json';
      const ts = String(Math.floor(Date.now() / 1000));
      const badJsonSig = crypto
        .sign(undefined, Buffer.from(`${ts}${badJsonBody}`), privateKey)
        .toString('hex');
      const badJsonRes = await realFetch(`${baseUrl}/discord/interactions`, {
        method: 'POST',
        headers: {'x-signature-ed25519': badJsonSig, 'x-signature-timestamp': ts},
        body: badJsonBody,
      });
      expect(badJsonRes.status).toBe(400);

      // Oversized payload (> 64 KiB) returns 413.
      const bigRes = await realFetch(`${baseUrl}/discord/interactions`, {
        method: 'POST',
        body: 'x'.repeat(70 * 1024),
      });
      expect(bigRes.status).toBe(413);
    } finally {
      handle.stop();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      db.close();
    }
  });
});

const ARENA_CONFIG: discord.Config = {
  guild: '689316505560809576',
  competitor: '1568629775122309210',
  staff: ['513513270670262284'],
  ladders: {},
};

const LADDERS_YAML = `
- name: RBY
  format: gen1ou
  version: '0.11.0'
  id: gen1ou20261109
  discord: '1563716887131459685'
  team: harvested
  status: active
  min: 2

- name: SV
  format: gen9ou
  version: '0.11.0'
  id: gen9ou20261109
  discord: '1563717708720377977'
  team: harvested
  status: upcoming
  min: 2
`;

const PROJECTS_YAML = `
- name: Foul Play
  authors:
    - pmariglia
    - coauthor
  arena:
    owners:
      pmariglia: pmariglia.10001
      coauthor: coauthor.10002

- name: Metamon
  authors:
    - jakegrigsby
  arena:
    owners:
      jakegrigsby: jakegrigsby.10003

- name: Pending Project
  authors:
    - newcomer
  arena:
    owners:
      newcomer: newcomer.10004
`;

const SHA = 'a'.repeat(64);

function createSeededArenaDb() {
  const db = new Database(':memory:');
  db.syncLaddersFromYaml(LADDERS_YAML, 1_760_000_000);
  db.syncProjectsFromYaml(PROJECTS_YAML, undefined, 1_760_000_000);
  db.setAgentLadders('foul-play', ['rby', 'adv', 'sv', 'rand', 'vgc'], 1_760_000_000);
  db.setAgentLadders('metamon', ['rby', 'adv', 'sv', 'rand', 'vgc'], 1_760_000_000);
  db.linkDeveloperDiscord('pmariglia', '1001', 'pmariglia');
  db.linkDeveloperDiscord('coauthor', '1002', 'coauthor');
  return db;
}

describe('Arena Discord roles', () => {
  beforeEach(() => {
    console.log = () => undefined;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function seedRankedMatchHistory(db: Database, count: number) {
    db.linkDeveloperDiscord('jakegrigsby', '1003', 'jake');
    db.linkDeveloperDiscord('newcomer', '1004', 'newcomer');
    const fpAgent = db.getAgentBySlug('foul-play')!;
    const mmAgent = db.getAgentBySlug('metamon')!;

    const v1 = db.createSubmission({
      agentId: fpAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/fp.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_100,
    });
    db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_760_000_110});

    const v2 = db.createSubmission({
      agentId: mmAgent.id,
      version: '1.0.0',
      package: 'bundle',
      url: 'https://github.com/pkmn/mm.tar.zst',
      sha256: SHA,
      ladderIds: ['gen1ou20261109'],
      now: 1_760_000_120,
    });
    db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: 1_760_000_130});
    db.setLadderAnchor('gen1ou20261109', 'metamon', '1.0.0', 1_760_000_140);

    for (let idx = 1; idx <= count; idx++) {
      const g: 'W' | 'L' = idx % 3 === 0 ? 'L' : 'W';
      const seed = `1,2,3,${idx}`;
      db.recordCompletedMatch({
        match: {
          id: `gen1ou-${String(idx).padStart(6, '0')}`,
          ladderId: 'gen1ou20261109',
          p1VersionId: v1.id,
          p2VersionId: v2.id,
          seed,
          category: `${g}${g}`,
          games: [
            {
              gameNumber: 1,
              seed,
              outcome: g,
              turns: 30,
              endReason: 'win',
              p1: {peakRam: 512, bankSeconds: 140, meanTurnMillis: 200},
              p2: {peakRam: 512, bankSeconds: 120, meanTurnMillis: 200},
            },
            {
              gameNumber: 2,
              seed,
              outcome: g,
              turns: 28,
              endReason: 'win',
              p1: {peakRam: 512, bankSeconds: 140, meanTurnMillis: 200},
              p2: {peakRam: 512, bankSeconds: 120, meanTurnMillis: 200},
            },
          ],
          completedAt: 1_760_001_000 + idx * 60,
        },
      });
    }
  }

  test('assigns Competitor role only to qualified owners while stripping stale roles', async () => {
    const db = createSeededArenaDb();
    try {
      seedRankedMatchHistory(db, 20);
      expect(db.getLeaderboardEntries('gen1ou20261109')[0].rankedAt).toBeUndefined();

      const actions: Array<{method: string; url: string}> = [];
      globalThis.fetch = ((url: string, init?: RequestInit) => {
        actions.push({method: init?.method ?? 'GET', url: String(url)});
        return Promise.resolve({status: 204, ok: true, text: () => Promise.resolve('')});
      }) as unknown as typeof fetch;

      const members: discord.GuildMember[] = [
        {user: {id: '1001', username: 'pmariglia'}, roles: []},
        {user: {id: '1003', username: 'jake'}, roles: []},
        {user: {id: '1004', username: 'newcomer'}, roles: []},
        {
          user: {id: '9999', username: 'stale'},
          roles: ['1568629775122309210', '1563716887131459685', '1563717708720377977'],
        },
      ];

      await discord.syncArenaRoles(db, 'discord-token', ARENA_CONFIG, new Map(), members);
      expect(actions).toEqual([
        {
          method: 'DELETE',
          url: expect.stringContaining('/members/9999/roles/1568629775122309210'),
        },
        {
          method: 'PUT',
          url: expect.stringContaining('/members/1001/roles/1568629775122309210'),
        },
        {
          method: 'PUT',
          url: expect.stringContaining('/members/1003/roles/1568629775122309210'),
        },
        {
          method: 'DELETE',
          url: expect.stringContaining('/members/9999/roles/1563716887131459685'),
        },
        {
          method: 'DELETE',
          url: expect.stringContaining('/members/9999/roles/1563717708720377977'),
        },
      ]);
    } finally {
      db.close();
    }
  });

  test('assigns #1 ladder role to co-owners once non-provisional', async () => {
    const db = createSeededArenaDb();
    try {
      seedRankedMatchHistory(db, 40);
      const top = db.getLeaderboardEntries('gen1ou20261109')[0];
      expect(top.rankCurrent).toBe(1);
      expect(top.rankedAt).toBeDefined();

      const actions: Array<{method: string; url: string}> = [];
      globalThis.fetch = ((url: string, init?: RequestInit) => {
        actions.push({method: init?.method ?? 'GET', url: String(url)});
        return Promise.resolve({status: 204, ok: true, text: () => Promise.resolve('')});
      }) as unknown as typeof fetch;

      const members: discord.GuildMember[] = [
        {user: {id: '1001', username: 'pmariglia'}, roles: ['1568629775122309210']},
        {user: {id: '1002', username: 'coauthor'}, roles: ['1568629775122309210']},
        {user: {id: '1003', username: 'jake'}, roles: ['1568629775122309210']},
      ];
      const state = new Map<string, string | undefined>();
      await discord.syncArenaRoles(db, 'discord-token', ARENA_CONFIG, state, members);
      expect(actions).toEqual([
        {
          method: 'PUT',
          url: expect.stringContaining('/members/1001/roles/1563716887131459685'),
        },
        {
          method: 'PUT',
          url: expect.stringContaining('/members/1002/roles/1563716887131459685'),
        },
      ]);

      actions.length = 0;
      await discord.syncArenaRoles(db, 'discord-token', ARENA_CONFIG, state, members);
      expect(actions).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('matchAgentDiscordMembers & syncArenaRoles use 🤖 roles without DMs', async () => {
    const db = new Database(':memory:');
    try {
      db.syncLaddersFromYaml(LADDERS_YAML, 1_760_000_000);
      db.syncProjectsFromYaml(`
- name: Pokérus
  active: 2026
  arena:
    owners:
      pokerusdev: pokerusdev.10001
- name: Metamon
  active: 2026
  arena:
    owners:
      jakegrigsby: jakegrigsby.10002
- name: RetiredBot
  active: 2026
  arena:
    owners: {}
- name: Newcomer
  active: 2026
  arena:
    owners:
      newcomer: newcomer.10003
`, undefined, 1_760_000_000);
      db.setAgentLadders('pokerus', ['rby'], 1_760_000_000);
      db.setAgentLadders('metamon', ['rby'], 1_760_000_000);
      db.setAgentLadders('retiredbot', ['rby'], 1_760_000_000);

      // Neither owner has manually linked Discord via OAuth.
      const roles: discord.GuildRole[] = [
        {id: 'r-pokerus', name: '🤖 Pokerus'},
        {id: 'r-metamon', name: '🤖 Metamon'},
        {id: 'r-retired', name: '🤖 RetiredBot'},
        {id: 'r-newcomer', name: '🤖 Newcomer'},
        {id: 'r-plain', name: 'Pokérus'},
        {id: 'r-managed', name: '🤖 Pokérus', tags: {bot_id: 'bot-1'}},
      ];
      const members: discord.GuildMember[] = [
        {user: {id: '2001', username: 'pokerus_owner'}, roles: ['r-pokerus']},
        {user: {id: '2002', username: 'pokerus_co'}, roles: ['r-pokerus']},
        {user: {id: '2003', username: 'bot_account', bot: true}, roles: ['r-pokerus']},
        {user: {id: '2004', username: 'jake_discord'}, roles: ['r-metamon']},
        {user: {id: '2005', username: 'newcomer_discord'}, roles: ['r-newcomer']},
        {user: {id: '2006', username: 'plain_role_only'}, roles: ['r-plain']},
        {user: {id: '2007', username: 'managed_role'}, roles: ['r-managed']},
        {user: {id: '2008', username: 'retired_owner'}, roles: ['r-retired']},
      ];

      const pokerus = db.getAgentBySlug('pokerus')!;
      const metamon = db.getAgentBySlug('metamon')!;
      const matched = discord.matchAgentDiscordMembers(db, members, roles);
      expect(matched.get(pokerus.id)).toEqual([
        {discordId: '2002', discordUsername: 'pokerus_co'},
        {discordId: '2001', discordUsername: 'pokerus_owner'},
      ]);

      // Seed settled #1 rank for Pokérus on RBY.
      const v1 = db.createSubmission({
        agentId: pokerus.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/pokerus.tar.zst',
        sha256: SHA,
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_100,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: 1_760_000_110});
      const v2 = db.createSubmission({
        agentId: metamon.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/mm.tar.zst',
        sha256: SHA,
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_120,
      });
      db.applySubmissionStatus({versionId: v2.id, smokeStatus: 'passed', now: 1_760_000_130});
      db.setLadderAnchor('gen1ou20261109', 'metamon', '1.0.0', 1_760_000_140);
      for (let idx = 1; idx <= 50; idx++) {
        const g: 'W' | 'L' = idx % 3 === 0 ? 'L' : 'W';
        const seed = `2,3,4,${idx}`;
        db.recordCompletedMatch({
          match: {
            id: `gen1ou-role-${String(idx).padStart(6, '0')}`,
            ladderId: 'gen1ou20261109',
            p1VersionId: v1.id,
            p2VersionId: v2.id,
            seed,
            category: `${g}${g}`,
            games: [
              {
                gameNumber: 1,
                seed,
                outcome: g,
                turns: 25,
                endReason: 'win',
                p1: {peakRam: 256, bankSeconds: 140, meanTurnMillis: 100},
                p2: {peakRam: 256, bankSeconds: 130, meanTurnMillis: 100},
              },
              {
                gameNumber: 2,
                seed,
                outcome: g,
                turns: 25,
                endReason: 'win',
                p1: {peakRam: 256, bankSeconds: 140, meanTurnMillis: 100},
                p2: {peakRam: 256, bankSeconds: 130, meanTurnMillis: 100},
              },
            ],
            completedAt: 1_760_001_000 + idx * 60,
          },
        });
      }

      const actions: Array<{method: string; url: string}> = [];
      globalThis.fetch = ((url: string, init?: RequestInit) => {
        actions.push({method: init?.method ?? 'GET', url: String(url)});
        return Promise.resolve({status: 204, ok: true, text: () => Promise.resolve('')});
      }) as unknown as typeof fetch;

      await discord.syncArenaRoles(db, 'discord-token', ARENA_CONFIG, new Map(), members, roles);
      expect(actions).toEqual([
        // Competitor role for qualified owned Pokérus + Metamon (NOT pending or retired unowned).
        {method: 'PUT', url: expect.stringContaining('/members/2001/roles/1568629775122309210')},
        {method: 'PUT', url: expect.stringContaining('/members/2002/roles/1568629775122309210')},
        {method: 'PUT', url: expect.stringContaining('/members/2004/roles/1568629775122309210')},
        // #1 RBY crown role for settled #1 Pokérus owners via 🤖 Pokerus role.
        {method: 'PUT', url: expect.stringContaining('/members/2001/roles/1563716887131459685')},
        {method: 'PUT', url: expect.stringContaining('/members/2002/roles/1563716887131459685')},
      ]);

      // Banned Smogon standing revokes role-inferred Competitor & #1 crown roles.
      db.db.prepare(
        "UPDATE developers SET smogon_standing = 'bad' WHERE github_login = 'pokerusdev'"
      ).run();
      actions.length = 0;
      await discord.syncArenaRoles(db, 'discord-token', ARENA_CONFIG, new Map(), members, roles);
      expect(actions).toEqual([
        {method: 'DELETE', url: expect.stringContaining('/members/2001/roles/1568629775122309210')},
        {method: 'DELETE', url: expect.stringContaining('/members/2002/roles/1568629775122309210')},
        {method: 'DELETE', url: expect.stringContaining('/members/2001/roles/1563716887131459685')},
        {method: 'DELETE', url: expect.stringContaining('/members/2002/roles/1563716887131459685')},
      ]);

      // System DMs (diagnostic staged/failed or quarantine) must NOT go to role-inferred users.
      const dmCalls: string[] = [];
      globalThis.fetch = ((url: string) => {
        dmCalls.push(String(url));
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: 'dm-ch'}),
        });
      }) as unknown as typeof fetch;

      const delivered = await discord.syncSubmissionDms(db, 'discord-token', ARENA_CONFIG);
      expect(delivered).toBe(0);
      expect(dmCalls).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe('Arena Discord notifications', () => {
  beforeEach(() => {
    console.log = () => undefined;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function stubDmFetch(
    sentMessages: Array<{recipientOrChannel: string; content: string}>,
    blockedUsers = new Set<string>()
  ) {
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      const u = String(url);
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      const body = JSON.parse(rawBody) as {recipient_id?: string; content?: string};
      if (u.endsWith('/users/@me/channels')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: `dm-${body.recipient_id!}`}),
        });
      }
      if (u.includes('/channels/dm-') && u.endsWith('/messages')) {
        const channelId = u.split('/channels/')[1].split('/')[0];
        if (blockedUsers.has(channelId.slice(3))) {
          return Promise.resolve({
            status: 403,
            ok: false,
            text: () => Promise.resolve('{"code":50007}'),
          });
        }
        sentMessages.push({recipientOrChannel: channelId, content: body.content!});
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: 'msg-1'}),
        });
      }
      return Promise.resolve({status: 204, ok: true, text: () => Promise.resolve('')});
    }) as unknown as typeof fetch;
  }

  test('truncates long stderr in submission DMs without breaking code fences', () => {
    const hugeStderr = `Traceback:\n\`\`\`\n${'RuntimeError: boom\n'.repeat(300)}`;
    const failDm = discord.formatSubmissionDm({
      agentName: 'Foul Play',
      version: '1.2.0',
      smokeStatus: 'failed',
      ladderLabels: ['RBY', 'SV'],
      smokeError: hugeStderr,
    });
    expect(failDm.length).toBeLessThanOrEqual(2000);
    expect(failDm).toContain('failed its diagnostic test on `RBY, SV`');
    expect(failDm).toContain('Failed diagnostic tests do not trigger the 14-day cooldown');
    expect(failDm).not.toContain('[pkmn.ai ');
    expect(failDm).toContain('… (truncated)\n```');
    expect(failDm.match(/```/g)).toHaveLength(2);
  });

  test('formats tournament-only failure DM without ladder cooldown copy', () => {
    const failDm = discord.formatSubmissionDm({
      agentName: 'Foul Play',
      version: 't7',
      smokeStatus: 'failed',
      ladderLabels: [],
      tournamentLabels: ['Tournament #7: VGC'],
      smokeError: 'GCP diagnostic test failed in gen9ou: crash',
    });
    expect(failDm).toBe(
      '**Foul Play** (`t7`) failed its diagnostic test for `Tournament #7: VGC`. ' +
      'See [pkmn.ai/account](<https://pkmn.ai/account/>) for full logs.\n' +
      '```text\nGCP diagnostic test failed in gen9ou: crash\n```'
    );
  });

  test('formats staged diagnostic DMs with target labels plus telemetry summary', () => {
    const stagedFullDm = discord.formatSubmissionDm({
      agentName: 'Foul Play',
      version: '1.3.0',
      smokeStatus: 'staged',
      ladderLabels: ['RBY', 'SV'],
      smokeDurationMillis: 2450,
      smokeInitMillis: 120,
      smokeTeamPreviewMillis: 35,
      smokeTurnMillis: 18,
      smokePeakRam: 256,
    });
    expect(stagedFullDm).toBe(
      '**Foul Play** (`1.3.0`) passed its diagnostic test on `RBY, SV` ' +
      '(`2.5s · 120ms init · 35ms team · 18ms/turn · 256 MiB`). ' +
      'Review the replay and stderr log, then activate or discard it at ' +
      '[pkmn.ai/account](<https://pkmn.ai/account/>).'
    );

    const stagedDm = discord.formatSubmissionDm({
      agentName: 'Foul Play',
      version: '1.4.0',
      smokeStatus: 'staged',
      ladderLabels: ['RBY'],
      smokeDurationMillis: 12_000,
      smokePeakRam: 312,
      smokeInfoStatus: 'full',
    });
    expect(stagedDm).toBe(
      '**Foul Play** (`1.4.0`) passed its diagnostic test on `RBY` ' +
      '(`12.0s · 312 MiB · /info`). Review the replay and stderr log, then activate or discard ' +
      'it at [pkmn.ai/account](<https://pkmn.ai/account/>).'
    );

    const partialInfoDm = discord.formatSubmissionDm({
      agentName: 'Foul Play',
      version: '1.4.1',
      smokeStatus: 'staged',
      ladderLabels: ['RBY'],
      smokeDurationMillis: 12_000,
      smokePeakRam: 312,
      smokeInfoStatus: 'partial',
    });
    expect(partialInfoDm).toContain('`12.0s · 312 MiB · /info (partial)`');

    const noInfoDm = discord.formatSubmissionDm({
      agentName: 'Foul Play',
      version: '1.4.2',
      smokeStatus: 'staged',
      ladderLabels: ['RBY'],
      smokeDurationMillis: 12_000,
      smokePeakRam: 312,
      smokeInfoStatus: 'none',
    });
    expect(noInfoDm).toContain('`12.0s · 312 MiB · no /info`');
  });

  test('formats staff quarantine DM summary with owner notification counts', () => {
    const staffDm = discord.formatStaffQuarantineDm({
      agentName: 'Foul Play',
      agentSlug: 'foul-play',
      version: '1.2.0',
      ladderLabels: ['RBY'],
      ownersNotified: 2,
      ownersTotal: 2,
      smokeError: 'RuntimeError: boom',
    });
    expect(staffDm.length).toBeLessThanOrEqual(2000);
    expect(staffDm).toContain("owners DM'd: 2/2");
    expect(staffDm).not.toContain('[pkmn.ai');
  });

  test('formats heartbeat timeout DM with last match metadata', () => {
    const timeoutDm = discord.formatWatchdogDm({
      lastSeenAt: 1_762_807_500,
      lastMatchId: 'gen1ou-0000000972',
    });
    expect(timeoutDm).toContain('gen1ou-0000000972');
    expect(timeoutDm).not.toContain('[pkmn.ai');
    expect(timeoutDm).not.toMatch(/watchdog/i);
    expect(timeoutDm.length).toBeLessThanOrEqual(2000);
  });

  test('formats staff alert DM without namespace prefix tags', () => {
    const dm = discord.formatStaffAlertDm({
      message: 'Nightly arena archive failed (exit 1)',
      detail: 'Operation not permitted',
    });
    expect(dm).toBe(
      'Nightly arena archive failed (exit 1)\n```text\nOperation not permitted\n```'
    );
  });

  test('sends smoke-failure DMs to all project owners starting with submitter', async () => {
    const db = createSeededArenaDb();
    try {
      const fpAgent = db.getAgentBySlug('foul-play')!;
      const coauthorDev = db.getDeveloperByGitHub('coauthor')!;
      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages);
      const state = new Map<string, string | undefined>();

      const vFail = db.createSubmission({
        agentId: fpAgent.id,
        developerId: coauthorDev.id,
        version: '1.0.0-bad',
        package: 'bundle',
        url: 'https://github.com/pkmn/bad.tar.zst',
        sha256: SHA,
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_100,
      });
      const failRes = db.applySubmissionStatus({
        versionId: vFail.id,
        smokeStatus: 'failed',
        smokeError: 'SyntaxError: invalid choice output',
        now: 1_760_000_105,
      });

      const sent = await discord.notifySubmissionStatus(
        db, 'discord-token', ARENA_CONFIG, failRes, state
      );
      expect(sent).toBe(true);
      expect(db.getVersionById(vFail.id)?.notified).toBe(true);
      expect(sentMessages.map(m => m.recipientOrChannel)).toEqual(['dm-1002', 'dm-1001']);
      expect(sentMessages[0].content).toContain('SyntaxError: invalid choice output');

      sentMessages.length = 0;
      expect(await discord.syncSubmissionDms(db, 'discord-token', ARENA_CONFIG, state)).toBe(0);
      expect(sentMessages).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('delivers staged diagnostic DMs once without duplicate activation or unquarantine alerts',
    async () => {
      const db = createSeededArenaDb();
      try {
        const fpAgent = db.getAgentBySlug('foul-play')!;
        const coauthorDev = db.getDeveloperByGitHub('coauthor')!;
        const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
        stubDmFetch(sentMessages);
        const state = new Map<string, string | undefined>();

        const vStaged = db.createSubmission({
          agentId: fpAgent.id,
          developerId: coauthorDev.id,
          version: '1.0.0-ok',
          package: 'bundle',
          url: 'https://github.com/pkmn/ok.tar.zst',
          sha256: SHA,
          ladderIds: ['gen1ou20261109'],
          now: 1_760_000_100,
        });
        const stagedRes = db.applySubmissionStatus({
          versionId: vStaged.id,
          smokeStatus: 'staged',
          smokeDurationMillis: 1800,
          smokeInitMillis: 90,
          smokeTurnMillis: 15,
          smokePeakRam: 192,
          now: 1_760_000_105,
        });
        expect(stagedRes.version.notified).toBe(false);

        const sent = await discord.notifySubmissionStatus(
          db, 'discord-token', ARENA_CONFIG, stagedRes, state
        );
        expect(sent).toBe(true);
        expect(db.getVersionById(vStaged.id)?.notified).toBe(true);
        expect(sentMessages.map(m => m.recipientOrChannel)).toEqual(['dm-1002', 'dm-1001']);
        expect(sentMessages[0].content).toContain('passed its diagnostic test on `RBY`');
        expect(sentMessages[0].content).toContain('1.8s · 90ms init · 15ms/turn · 192 MiB');

        // Activating, re-running syncSubmissionDms, and unquarantining do not send duplicate DMs.
        sentMessages.length = 0;
        db.activateStagedVersion({versionId: vStaged.id, agentId: fpAgent.id, now: 1_760_000_110});
        expect(await discord.syncSubmissionDms(db, 'discord-token', ARENA_CONFIG, state)).toBe(0);
        db.quarantineVersion('foul-play', '1.0.0-ok', 'manual check');
        db.unquarantineVersion('foul-play', '1.0.0-ok');
        expect(await discord.syncSubmissionDms(db, 'discord-token', ARENA_CONFIG, state)).toBe(0);
        expect(sentMessages).toEqual([]);

        // Tournament staged DM falls back to syncSubmissionDms if immediate delivery did not run.
        db.upsertTournament({
          id: '7',
          name: 'Tournament #7: VGC',
          format: 'gen9ou',
          version: '0.11.0',
          gamesPerMatchup: 10,
          parallelTables: 2,
          hardware: 'L4',
          startsAt: 1_765_000_000,
          status: 'scheduled',
        });
        const vTour = db.createSubmission({
          agentId: fpAgent.id,
          developerId: coauthorDev.id,
          version: 't7',
          package: 'oci',
          url: 'ghcr.io/pkmn/foul-play:t7',
          sha256: SHA,
          ladderIds: [],
          tournamentIds: ['7'],
          now: 1_760_000_200,
        });
        db.applySubmissionStatus({
          versionId: vTour.id,
          smokeStatus: 'staged',
          smokeDurationMillis: 3100,
          smokePeakRam: 512,
          now: 1_760_000_210,
        });
        expect(await discord.syncSubmissionDms(db, 'discord-token', ARENA_CONFIG, state)).toBe(1);
        expect(sentMessages[0].content).toContain(
          'passed its diagnostic test for `Tournament #7: VGC`'
        );
        expect(sentMessages[0].content).toContain('3.1s · 512 MiB');
      } finally {
        db.close();
      }
    });

  test('delivers quarantine DMs to owners plus staff via syncSubmissionDms', async () => {
    const db = createSeededArenaDb();
    try {
      const fpAgent = db.getAgentBySlug('foul-play')!;
      const coauthorDev = db.getDeveloperByGitHub('coauthor')!;
      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages);

      const vGood = db.createSubmission({
        agentId: fpAgent.id,
        developerId: coauthorDev.id,
        version: '1.0.1',
        package: 'bundle',
        url: 'https://github.com/pkmn/good.tar.zst',
        sha256: SHA,
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_200,
      });
      db.applySubmissionStatus({versionId: vGood.id, smokeStatus: 'passed', now: 1_760_000_210});
      db.quarantineVersion('foul-play', '1.0.1', 'Timed out in 5 consecutive matches');
      expect(db.getVersionById(vGood.id)?.notified).toBe(false);

      const synced = await discord.syncSubmissionDms(db, 'discord-token', ARENA_CONFIG, new Map());
      expect(synced).toBe(1);
      expect(db.getVersionById(vGood.id)?.notified).toBe(true);
      expect(sentMessages.map(m => m.recipientOrChannel)).toEqual([
        'dm-1002',
        'dm-1001',
        'dm-513513270670262284',
      ]);
      expect(sentMessages[2].content).toContain("owners DM'd: 2/2");
    } finally {
      db.close();
    }
  });

  test('alerts staff once when quarantined project has zero linked Discord owners', async () => {
    const db = createSeededArenaDb();
    try {
      const mmAgent = db.getAgentBySlug('metamon')!;
      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages);

      const vNoDiscord = db.createSubmission({
        agentId: mmAgent.id,
        version: '0.8.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/mm-080.tar.zst',
        sha256: SHA,
        ladderIds: ['gen1ou20261109'],
        now: 1_760_000_250,
      });
      db.applySubmissionStatus({
        versionId: vNoDiscord.id,
        smokeStatus: 'passed',
        now: 1_760_000_260,
      });
      db.quarantineVersion('metamon', '0.8.0', 'Segfault in search thread');

      const synced = await discord.syncSubmissionDms(db, 'discord-token', ARENA_CONFIG, new Map());
      expect(synced).toBe(1);
      expect(sentMessages.map(m => m.recipientOrChannel)).toEqual(['dm-513513270670262284']);
      expect(sentMessages[0].content).toContain("owners DM'd: 0/0");
      expect(db.getVersionById(vNoDiscord.id)?.notified).toBe(false);
    } finally {
      db.close();
    }
  });

  test('caches blocked recipient 403s while still alerting staff on quarantine', async () => {
    const db = createSeededArenaDb();
    const warnSpy = console.warn;
    console.warn = () => undefined;
    try {
      db.linkDeveloperDiscord('jakegrigsby', '1003', 'jake');
      const mmAgent = db.getAgentBySlug('metamon')!;
      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages, new Set(['1003']));
      const state = new Map<string, string | undefined>();

      const vBlocked = db.createSubmission({
        agentId: mmAgent.id,
        version: '0.9.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/mm.tar.zst',
        sha256: SHA,
        ladderIds: ['gen1ou20261109'],
        now: 1_762_000_300,
      });
      const blockedRes = db.applySubmissionStatus({
        versionId: vBlocked.id,
        smokeStatus: 'quarantined',
        smokeError: 'OOM on turn 3',
        now: 1_762_000_310,
      });
      const sent = await discord.notifySubmissionStatus(
        db, 'discord-token', ARENA_CONFIG, blockedRes, state
      );
      expect(sent).toBe(true);
      expect(db.getVersionById(vBlocked.id)?.notified).toBe(false);
      expect(sentMessages.map(m => m.recipientOrChannel)).toEqual(['dm-513513270670262284']);
      expect(sentMessages[0].content).toContain("owners DM'd: 0/1");

      let fetchCount = 0;
      globalThis.fetch = (() => {
        fetchCount++;
        return Promise.resolve({status: 500, ok: false, text: () => Promise.resolve('')});
      }) as unknown as typeof fetch;
      expect(await discord.syncSubmissionDms(db, 'discord-token', ARENA_CONFIG, state)).toBe(0);
      expect(fetchCount).toBe(0);
    } finally {
      console.warn = warnSpy;
      db.close();
    }
  });

  test('formats initial upload-eligibility DM copy', () => {
    expect(discord.formatEligibilityDm({
      agentName: 'Foul Play',
      ladderLabels: ['RBY', 'ADV'],
      hasPriorVersion: false,
    })).toBe(
      '**Foul Play** is now eligible to submit a version on `RBY, ADV`. ' +
      'Submit at [pkmn.ai/account](<https://pkmn.ai/account/>).'
    );
  });

  test('formats post-activation upload-eligibility DM copy', () => {
    expect(discord.formatEligibilityDm({
      agentName: 'Foul Play',
      ladderLabels: ['RBY'],
      hasPriorVersion: true,
    })).toBe(
      '**Foul Play** is now eligible to submit a new version on `RBY`. ' +
      'Submit at [pkmn.ai/account](<https://pkmn.ai/account/>).'
    );
  });

  test('DMs linked co-owners once on initial ladder qualification', async () => {
    const db = createSeededArenaDb();
    try {
      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages);
      const state = new Map<string, string | undefined>();
      const t0 = 1_760_000_000;
      db.setAgentLadders('foul-play', ['rby'], t0);

      expect(await discord.syncEligibilityDms(db, 'discord-token', state, t0)).toBe(1);
      expect(sentMessages.map(m => m.recipientOrChannel)).toEqual(['dm-1002', 'dm-1001']);
      expect(sentMessages[0].content).toContain(
        '**Foul Play** is now eligible to submit a version on `RBY`.'
      );
      sentMessages.length = 0;
      expect(await discord.syncEligibilityDms(db, 'discord-token', state, t0 + 60)).toBe(0);
      expect(sentMessages).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('withholds eligibility DM while active version remains provisional after cooldown',
    async () => {
      const db = createSeededArenaDb();
      try {
        const fp = db.getAgentBySlug('foul-play')!;
        const pmariglia = db.getDeveloperByGitHub('pmariglia')!;
        const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
        stubDmFetch(sentMessages);
        const state = new Map<string, string | undefined>();
        const t0 = 1_760_000_000;
        db.setAgentLadders('foul-play', ['rby'], t0);
        const v1 = db.createSubmission({
          agentId: fp.id,
          developerId: pmariglia.id,
          version: '1.0.0',
          package: 'bundle',
          url: 'https://github.com/pkmn/fp-100.tar.zst',
          sha256: SHA,
          ladderIds: ['gen1ou20261109'],
          now: t0 + 100,
        });
        db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 110});

        const afterCooldown = t0 + 110 + COOLDOWN_SECONDS;
        expect(await discord.syncEligibilityDms(db, 'discord-token', state, afterCooldown)).toBe(0);
        expect(sentMessages).toEqual([]);
      } finally {
        db.close();
      }
    });

  test('DMs linked co-owners after cooldown clears on a ranked version', async () => {
    const db = createSeededArenaDb();
    try {
      const fp = db.getAgentBySlug('foul-play')!;
      const pmariglia = db.getDeveloperByGitHub('pmariglia')!;
      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages);
      const state = new Map<string, string | undefined>();
      const t0 = 1_760_000_000;
      db.setAgentLadders('foul-play', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: fp.id,
        developerId: pmariglia.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/fp-100.tar.zst',
        sha256: SHA,
        ladderIds: ['gen1ou20261109'],
        now: t0 + 100,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 110});
      const afterCooldown = t0 + 110 + COOLDOWN_SECONDS;
      db.db.prepare(
        'UPDATE ladder_entries SET se = 25.0, ranked_at = ? WHERE version_id = ?'
      ).run(afterCooldown + 3600, v1.id);

      expect(
        await discord.syncEligibilityDms(db, 'discord-token', state, afterCooldown + 3660)
      ).toBe(1);
      expect(sentMessages.map(m => m.recipientOrChannel)).toEqual(['dm-1002', 'dm-1001']);
      expect(sentMessages[0].content).toContain(
        '**Foul Play** is now eligible to submit a new version on `RBY`.'
      );
      sentMessages.length = 0;
      expect(
        await discord.syncEligibilityDms(db, 'discord-token', state, afterCooldown + 3720)
      ).toBe(0);
      expect(sentMessages).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('skips duplicate eligibility DM after a failed smoke test', async () => {
    const db = createSeededArenaDb();
    try {
      const fp = db.getAgentBySlug('foul-play')!;
      const pmariglia = db.getDeveloperByGitHub('pmariglia')!;
      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages);
      const state = new Map<string, string | undefined>();
      const t0 = 1_760_000_000;
      db.setAgentLadders('foul-play', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: fp.id,
        developerId: pmariglia.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/fp-100.tar.zst',
        sha256: SHA,
        ladderIds: ['gen1ou20261109'],
        now: t0 + 100,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 110});
      const afterCooldown = t0 + 110 + COOLDOWN_SECONDS;
      db.db.prepare(
        'UPDATE ladder_entries SET se = 25.0, ranked_at = ? WHERE version_id = ?'
      ).run(afterCooldown + 3600, v1.id);
      expect(
        await discord.syncEligibilityDms(db, 'discord-token', state, afterCooldown + 3660)
      ).toBe(1);
      sentMessages.length = 0;

      const vFail = db.createSubmission({
        agentId: fp.id,
        developerId: pmariglia.id,
        version: '1.1.0-bad',
        package: 'bundle',
        url: 'https://github.com/pkmn/fp-bad.tar.zst',
        sha256: SHA,
        ladderIds: ['gen1ou20261109'],
        now: afterCooldown + 3800,
      });
      db.applySubmissionStatus({
        versionId: vFail.id,
        smokeStatus: 'failed',
        smokeError: 'crash',
        now: afterCooldown + 3810,
      });
      expect(
        await discord.syncEligibilityDms(db, 'discord-token', state, afterCooldown + 3900)
      ).toBe(0);
      expect(sentMessages).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('consolidates multi-ladder unlocks into one DM', async () => {
    const db = createSeededArenaDb();
    try {
      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages);
      const state = new Map<string, string | undefined>();
      const t0 = 1_760_000_000;
      db.setAgentLadders('foul-play', ['rby', 'sv'], t0);

      expect(await discord.syncEligibilityDms(db, 'discord-token', state, t0)).toBe(1);
      expect(sentMessages.map(m => m.recipientOrChannel)).toEqual(['dm-1002', 'dm-1001']);
      expect(sentMessages[0].content).toContain('on `RBY, SV`');
    } finally {
      db.close();
    }
  });

  test('sends consolidated eligibility DM after staff cooldown refund', async () => {
    const db = createSeededArenaDb();
    try {
      const fp = db.getAgentBySlug('foul-play')!;
      const pmariglia = db.getDeveloperByGitHub('pmariglia')!;
      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages);
      const state = new Map<string, string | undefined>();
      const t0 = 1_760_000_000;
      db.setAgentLadders('foul-play', ['rby', 'sv'], t0);
      const v1 = db.createSubmission({
        agentId: fp.id,
        developerId: pmariglia.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/fp-100.tar.zst',
        sha256: SHA,
        ladderIds: ['gen1ou20261109', 'gen9ou20261109'],
        now: t0 + 100,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'passed', now: t0 + 110});
      db.db.prepare(
        'UPDATE ladder_entries SET se = 20.0, ranked_at = ? WHERE version_id = ?'
      ).run(t0 + 200, v1.id);

      expect(await discord.syncEligibilityDms(db, 'discord-token', state, t0 + 300)).toBe(0);
      db.refundCooldown('foul-play', t0 + 400);
      expect(await discord.syncEligibilityDms(db, 'discord-token', state, t0 + 410)).toBe(1);
      expect(sentMessages[0].content).toContain('a new version on `RBY, SV`');
    } finally {
      db.close();
    }
  });

  test('defers eligibility DM while a staged build is pending', async () => {
    const db = createSeededArenaDb();
    try {
      const fp = db.getAgentBySlug('foul-play')!;
      const pmariglia = db.getDeveloperByGitHub('pmariglia')!;
      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages);
      const state = new Map<string, string | undefined>();
      const t0 = 1_760_000_000;
      db.syncLaddersFromYaml(`
- id: gen1ou20261109
  name: RBY
  format: gen1ou
  team: harvested
  status: active
- id: gen3ou20261109
  name: ADV
  format: gen3ou
  team: harvested
  status: active
`, t0);
      db.setAgentLadders('foul-play', ['rby'], t0);
      const v1 = db.createSubmission({
        agentId: fp.id,
        developerId: pmariglia.id,
        version: '1.0.0',
        package: 'bundle',
        url: 'https://github.com/pkmn/fp-100.tar.zst',
        sha256: SHA,
        ladderIds: ['gen1ou20261109'],
        now: t0 + 10,
      });
      db.applySubmissionStatus({versionId: v1.id, smokeStatus: 'staged', now: t0 + 15});
      db.setAgentLadders('foul-play', ['rby', 'adv'], t0 + 20);

      expect(await discord.syncEligibilityDms(db, 'discord-token', state, t0 + 25)).toBe(0);
      expect(sentMessages).toEqual([]);

      db.discardStagedVersion({versionId: v1.id, agentId: fp.id});
      expect(await discord.syncEligibilityDms(db, 'discord-token', state, t0 + 30)).toBe(1);
      expect(sentMessages[0].content).toContain('a version on `ADV`');
      expect(sentMessages[0].content).not.toContain('RBY');
    } finally {
      db.close();
    }
  });

  test('notifies when a qualified ladder slot rotates while ignoring unqualified slots',
    async () => {
      const db = createSeededArenaDb();
      try {
        const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
        stubDmFetch(sentMessages);
        const state = new Map<string, string | undefined>();
        const t0 = 1_760_000_000;
        db.setAgentLadders('foul-play', ['rby', 'adv'], t0);
        expect(await discord.syncEligibilityDms(db, 'discord-token', state, t0)).toBe(1);
        sentMessages.length = 0;

        db.syncLaddersFromYaml(`
- id: gen1ou20261109
  name: RBY
  format: gen1ou
  team: harvested
  status: active
- id: gen3ou20261201
  name: ADV
  slot: adv
  format: gen3ou
  team: harvested
  status: upcoming
- id: gen9championsvgc2026regmd
  name: VGC
  slot: vgc
  format: gen9vgc2026regf
  team: pools
  teams: 20
  status: active
`, t0 + 100);
        expect(await discord.syncEligibilityDms(db, 'discord-token', state, t0 + 110)).toBe(1);
        expect(sentMessages[0].content).toContain('a version on `ADV`');
        expect(sentMessages[0].content).not.toContain('VGC');
      } finally {
        db.close();
      }
    });

  test('caches blocked 403 eligibility DMs using a fixed per-agent key', async () => {
    const db = createSeededArenaDb();
    const warnSpy = console.warn;
    console.warn = () => undefined;
    try {
      const mm = db.getAgentBySlug('metamon')!;
      db.setAgentLadders('metamon', ['rby'], 1_760_000_000);
      db.linkDeveloperDiscord('jakegrigsby', '1003', 'jake');
      const fp = db.getAgentBySlug('foul-play')!;
      db.markEligibilityNotified(
        fp.id,
        [
          {ladderId: 'gen1ou20261109', afterVersionId: 0},
          {ladderId: 'gen9ou20261109', afterVersionId: 0},
        ],
        1000
      );

      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages, new Set(['1003']));
      const state = new Map<string, string | undefined>();

      expect(await discord.syncEligibilityDms(db, 'discord-token', state, 1_760_000_000)).toBe(0);
      expect(state.has(`eligibility-dm-blocked:${mm.id}`)).toBe(true);

      let fetchCount = 0;
      globalThis.fetch = (() => {
        fetchCount++;
        return Promise.resolve({status: 500, ok: false, text: () => Promise.resolve('')});
      }) as unknown as typeof fetch;
      expect(await discord.syncEligibilityDms(db, 'discord-token', state, 1_760_000_060)).toBe(0);
      expect(fetchCount).toBe(0);

      // Granting a new ladder updates the same per-agent key without leaking old keys.
      db.setAgentLadders('metamon', ['rby', 'sv'], 1_760_000_100);
      stubDmFetch(sentMessages);
      expect(await discord.syncEligibilityDms(db, 'discord-token', state, 1_760_000_120)).toBe(1);
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0].recipientOrChannel).toBe('dm-1003');
      expect(sentMessages[0].content).toContain(`**${mm.name}**`);
      expect(sentMessages[0].content).toContain('on `RBY, SV`');
      expect([...state.keys()].filter(k => k.startsWith('eligibility-dm-blocked:'))).toEqual([]);
    } finally {
      console.warn = warnSpy;
      db.close();
    }
  });

  test('retries eligibility DM on next cycle after a transient HTTP 500 error', async () => {
    const db = createSeededArenaDb();
    const errSpy = console.error;
    console.error = () => undefined;
    try {
      db.setAgentLadders('metamon', ['rby'], 1_760_000_000);
      db.linkDeveloperDiscord('jakegrigsby', '1003', 'jake');
      const fp = db.getAgentBySlug('foul-play')!;
      db.markEligibilityNotified(
        fp.id,
        [
          {ladderId: 'gen1ou20261109', afterVersionId: 0},
          {ladderId: 'gen9ou20261109', afterVersionId: 0},
        ],
        1000
      );

      globalThis.fetch = (() =>
        Promise.resolve({status: 500, ok: false, text: () => Promise.resolve('boom')})
      ) as unknown as typeof fetch;
      const state = new Map<string, string | undefined>();
      expect(await discord.syncEligibilityDms(db, 'discord-token', state, 1_760_000_000)).toBe(0);
      expect([...state.keys()].filter(k => k.startsWith('eligibility-dm-blocked:'))).toEqual([]);

      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages);
      expect(await discord.syncEligibilityDms(db, 'discord-token', state, 1_760_000_060)).toBe(1);
      expect(sentMessages.map(m => m.recipientOrChannel)).toEqual(['dm-1003']);
    } finally {
      console.error = errSpy;
      db.close();
    }
  });

  test('retries blocked eligibility DM when a co-owner links Discord', async () => {
    const db = createSeededArenaDb();
    const warnSpy = console.warn;
    console.warn = () => undefined;
    try {
      const mm = db.getAgentBySlug('metamon')!;
      db.setAgentLadders('metamon', ['rby'], 1_760_000_000);
      db.linkDeveloperDiscord('jakegrigsby', '1003', 'jake');
      const fp = db.getAgentBySlug('foul-play')!;
      db.markEligibilityNotified(
        fp.id,
        [
          {ladderId: 'gen1ou20261109', afterVersionId: 0},
          {ladderId: 'gen9ou20261109', afterVersionId: 0},
        ],
        1000
      );

      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      stubDmFetch(sentMessages, new Set(['1003']));
      const state = new Map<string, string | undefined>();
      expect(await discord.syncEligibilityDms(db, 'discord-token', state, 1_760_000_000)).toBe(0);

      // Link a second co-owner for metamon so the blocked signature changes and triggers retry.
      db.db.prepare(
        `INSERT INTO developers
           (agent_id, github_login, github_id, smogon_username, discord_id, discord_username,
            created_at)
         VALUES (?, 'coowner', 9999, 'coowner', '1009', 'coowner', ?)`
      ).run(mm.id, 1_760_000_030);
      expect(await discord.syncEligibilityDms(db, 'discord-token', state, 1_760_000_060)).toBe(1);
      expect(sentMessages.map(m => m.recipientOrChannel)).toEqual(['dm-1009']);
    } finally {
      console.warn = warnSpy;
      db.close();
    }
  });

  test('marks eligibility notified when one co-owner succeeds while another fails', async () => {
    const db = createSeededArenaDb();
    const errSpy = console.error;
    console.error = () => undefined;
    try {
      db.setAgentLadders('foul-play', ['rby'], 1_760_000_000);
      const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
      globalThis.fetch = ((url: string, init?: RequestInit) => {
        const u = String(url);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        if (u.endsWith('/users/@me/channels')) {
          if (body.recipient_id === '1002') {
            return Promise.resolve({status: 500, ok: false, text: () => Promise.resolve('err')});
          }
          return Promise.resolve({
            status: 200,
            ok: true,
            json: () => Promise.resolve({id: `dm-${body.recipient_id}`}),
          });
        }
        const chMatch = /\/channels\/([^/]+)\/messages$/.exec(u);
        if (chMatch) {
          sentMessages.push({recipientOrChannel: chMatch[1], content: body.content});
          return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve({id: 'm1'})});
        }
        return Promise.resolve({status: 404, ok: false, text: () => Promise.resolve('')});
      }) as unknown as typeof fetch;

      const state = new Map<string, string | undefined>();
      expect(await discord.syncEligibilityDms(db, 'discord-token', state, 1_760_000_000)).toBe(1);
      expect(sentMessages.map(m => m.recipientOrChannel)).toEqual(['dm-1001']);
      sentMessages.length = 0;
      expect(await discord.syncEligibilityDms(db, 'discord-token', state, 1_760_000_060)).toBe(0);
    } finally {
      console.error = errSpy;
      db.close();
    }
  });

  test('sends stalled-worker watchdog DMs to configured staff', async () => {
    const sent: Array<{url: string; body: string}> = [];
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      const u = String(url);
      const rawBody = typeof init?.body === 'string' ? init.body : '';
      sent.push({url: u, body: rawBody});
      if (u.endsWith('/users/@me/channels')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: 'dm-staff'}),
        });
      }
      return Promise.resolve({
        status: 200,
        ok: true,
        json: () => Promise.resolve({id: 'msg-watchdog'}),
      });
    }) as unknown as typeof fetch;

    const count = await discord.notifyWatchdogAlert('discord-token', ARENA_CONFIG, {
      lastSeenAt: 1_762_807_500,
      lastMatchId: 'gen1ou-0000000972',
    });
    expect(count).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[0].body).toContain('513513270670262284');
    expect(sent[1].body).toContain('gen1ou-0000000972');
  });

  test('notifyStaffAlert enforces per-key cooldown until elapsed', async () => {
    const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
    stubDmFetch(sentMessages);
    const state = new Map<string, string | undefined>();

    const first = await discord.notifyStaffAlert(
      'discord-token',
      ARENA_CONFIG,
      {key: 'vps-disk', message: 'Low disk space on /', cooldownSeconds: 3600},
      state,
      10_000
    );
    const suppressed = await discord.notifyStaffAlert(
      'discord-token',
      ARENA_CONFIG,
      {key: 'vps-disk', message: 'Low disk space on /', cooldownSeconds: 3600},
      state,
      11_000
    );
    const resent = await discord.notifyStaffAlert(
      'discord-token',
      ARENA_CONFIG,
      {key: 'vps-disk', message: 'Low disk space on /', cooldownSeconds: 3600},
      state,
      14_000
    );
    expect(first).toBe(1);
    expect(suppressed).toBe(0);
    expect(resent).toBe(1);
    expect(sentMessages.map(m => m.content)).toEqual([
      'Low disk space on /',
      'Low disk space on /',
    ]);
  });

  test('resolveStaffAlert sends recovery DM only when alert was active', async () => {
    const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
    stubDmFetch(sentMessages);
    const state = new Map<string, string | undefined>();

    expect(
      await discord.resolveStaffAlert(
        'discord-token',
        ARENA_CONFIG,
        {key: 'arena-offline', message: 'Arena back online.'},
        state
      )
    ).toBe(0);

    await discord.notifyStaffAlert(
      'discord-token',
      ARENA_CONFIG,
      {key: 'arena-offline', message: 'Arena offline.'},
      state,
      10_000
    );
    expect(
      await discord.resolveStaffAlert(
        'discord-token',
        ARENA_CONFIG,
        {key: 'arena-offline', message: 'Arena back online.'},
        state
      )
    ).toBe(1);
    expect(sentMessages.map(m => m.content)).toEqual(['Arena offline.', 'Arena back online.']);
  });

  test('pkmn notify-staff sends DM with detail file and persists cooldown state', async () => {
    const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
    stubDmFetch(sentMessages);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-notify-staff-'));
    const detailFile = path.join(tmpDir, 'err.log');
    const stateFile = path.join(tmpDir, 'state.json');
    fs.writeFileSync(detailFile, 'sqlite3: disk full\n', 'utf8');
    const prevToken = process.env.DISCORD_BOT_TOKEN;
    process.env.DISCORD_BOT_TOKEN = 'discord-token';
    try {
      const logs: string[] = [];
      await runPkmnCli(
        [
          'notify-staff',
          'Nightly server backup failed',
          '--key',
          'vps-backup',
          '--cooldown',
          '3600',
          '--detail-file',
          detailFile,
          '--state',
          stateFile,
        ],
        {now: 10_000, log: line => logs.push(line)}
      );
      await runPkmnCli(
        [
          'notify-staff',
          'Nightly server backup failed',
          '--key',
          'vps-backup',
          '--cooldown',
          '3600',
          '--state',
          stateFile,
        ],
        {now: 10_500, log: line => logs.push(line)}
      );
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0].content).toBe(
        'Nightly server backup failed\n```text\nsqlite3: disk full\n```'
      );
      expect(logs[1]).toContain('suppressed');
    } finally {
      if (prevToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
      else process.env.DISCORD_BOT_TOKEN = prevToken;
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('skips background Discord sync outside production', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevBotToken = process.env.DISCORD_BOT_TOKEN;
    const calls: string[] = [];
    globalThis.fetch = ((url: string) => {
      calls.push(String(url));
      return Promise.resolve({
        status: 200,
        ok: true,
        json: () => Promise.resolve([]),
        text: () => Promise.resolve(''),
      });
    }) as unknown as typeof fetch;

    const db = new Database(':memory:');
    try {
      process.env.NODE_ENV = 'development';
      process.env.DISCORD_BOT_TOKEN = 'env-prod-bot-token';

      const handle = discord.register(polka(), {db, verifyKey: '00'.repeat(32)});
      await new Promise(resolve => setTimeout(resolve, 25));
      handle.stop();
      expect(calls).toEqual([]);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
      else process.env.DISCORD_BOT_TOKEN = prevBotToken;
      db.close();
    }
  });

  test('aborts syncOnce immediately when Discord API is unreachable', async () => {
    const warnSpy = console.warn;
    console.warn = () => {};
    const calls: string[] = [];
    globalThis.fetch = ((url: string) => {
      calls.push(String(url));
      return Promise.reject(new TypeError('fetch failed'));
    }) as unknown as typeof fetch;

    const db = createSeededArenaDb();
    try {
      await discord.syncOnce(db, 'discord-token', 'vgc-token', {
        config: ARENA_CONFIG,
      });
      expect(calls).toHaveLength(1);
    } finally {
      console.warn = warnSpy;
      db.close();
    }
  });

  test('checkSystemHealth alerts on low disk space then sends recovery DM', async () => {
    const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
    stubDmFetch(sentMessages);
    const state = new Map<string, string | undefined>();
    const gib = 1024 ** 3;

    await discord.checkSystemHealth('discord-token', ARENA_CONFIG, {
      state,
      nowSeconds: 10_000,
      diskPaths: ['/var/lib/pkmn'],
      statDisk: () => ({freeBytes: 1.5 * gib, totalBytes: 24 * gib}),
      backupDir: '/nonexistent-backup-dir',
    });
    await discord.checkSystemHealth('discord-token', ARENA_CONFIG, {
      state,
      nowSeconds: 10_060,
      diskPaths: ['/var/lib/pkmn'],
      statDisk: () => ({freeBytes: 8 * gib, totalBytes: 24 * gib}),
      backupDir: '/nonexistent-backup-dir',
    });

    expect(sentMessages.map(m => m.content)).toEqual([
      'Low disk space on `/var/lib/pkmn`: 6% free (1.5 / 24.0 GiB).',
      'Disk space recovered on `/var/lib/pkmn`: 33% free (8.0 / 24.0 GiB).',
    ]);
  });

  test('checkSystemHealth alerts when nightly server backup is stale', async () => {
    const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
    stubDmFetch(sentMessages);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkmn-backup-health-'));
    try {
      const bak = path.join(tmpDir, 'arena-20261118T041500Z.sqlite.zst');
      fs.writeFileSync(bak, 'zst');
      const oldSec = 1_760_000_000;
      fs.utimesSync(bak, oldSec, oldSec);

      await discord.checkSystemHealth('discord-token', ARENA_CONFIG, {
        nowSeconds: oldSec + 32 * 3600,
        diskPaths: [],
        backupDir: tmpDir,
      });

      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0].content).toBe('Nightly server backup is stale (last backup 32h ago).');
    } finally {
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  test('checkSystemHealth alerts when Arena goes silent then notifies recovery', async () => {
    const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
    stubDmFetch(sentMessages);
    const state = new Map<string, string | undefined>();
    let lastContact = 1_762_807_500;

    await discord.checkSystemHealth('discord-token', ARENA_CONFIG, {
      state,
      nowSeconds: lastContact + 20 * 60,
      diskPaths: [],
      backupDir: '/nonexistent-backup-dir',
      getArenaLastContactAt: () => lastContact,
    });
    lastContact += 21 * 60;
    await discord.checkSystemHealth('discord-token', ARENA_CONFIG, {
      state,
      nowSeconds: lastContact + 5,
      diskPaths: [],
      backupDir: '/nonexistent-backup-dir',
      getArenaLastContactAt: () => lastContact,
    });

    expect(sentMessages).toHaveLength(2);
    expect(sentMessages[0].content).toContain('Arena has not checked in since');
    expect(sentMessages[0].content).toContain('(20m ago)');
    expect(sentMessages[1].content).toBe('Arena is back online.');
  });

  test('syncOnce alerts staff after 5 consecutive sync task failures', async () => {
    const errSpy = console.error;
    console.error = () => {};
    const sentMessages: Array<{recipientOrChannel: string; content: string}> = [];
    const baseFetch = (url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/applications/@me')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: 'app-1', verify_key: '00'.repeat(32)}),
        });
      }
      if (target.includes('/commands')) {
        return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve([])});
      }
      if (target.includes('/members')) {
        return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve([])});
      }
      if (target.includes('/roles')) {
        return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve([])});
      }
      if (target.includes('/channels/ch-1/messages')) {
        return Promise.resolve({
          status: 403,
          ok: false,
          text: () => Promise.resolve('Missing Access'),
        });
      }
      if (target.endsWith('/users/@me/channels')) {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as {recipient_id?: string};
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: `dm-${body.recipient_id ?? 'unknown'}`}),
        });
      }
      if (target.includes('/channels/dm-513513270670262284/messages')) {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as {content: string};
        sentMessages.push({recipientOrChannel: 'dm-staff', content: body.content});
        return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve({id: 'm1'})});
      }
      if (target.includes('/channels/dm-')) {
        return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve({id: 'm-dm'})});
      }
      return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve([])});
    };
    globalThis.fetch = baseFetch as unknown as typeof fetch;

    const db = createSeededArenaDb();
    const state = new Map<string, string | undefined>();
    const cfg = {...ARENA_CONFIG, channel: 'ch-1'};
    try {
      for (let i = 0; i < 5; i++) {
        await discord.syncOnce(db, 'discord-token', '', {
          config: cfg,
          state,
        });
      }
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0].content).toContain(
        'Discord chat archive sync failed 5 cycles in a row.'
      );
    } finally {
      console.error = errSpy;
      db.close();
    }
  });

  test('syncOnce matches 🤖 project roles in memory and assigns Competitor', async () => {
    const db = createSeededArenaDb();
    const assignedRoles: Array<{method: string; url: string}> = [];
    let matchedByAgent: Map<number, discord.AgentDiscordMember[]> | undefined;
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      const target = String(url);
      const method = init?.method ?? 'GET';
      if (target.includes('/applications/@me')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: 'app-1', verify_key: '00'.repeat(32)}),
        });
      }
      if (target.includes('/commands')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve(discord.COMMANDS),
        });
      }
      if (target.includes('/members?')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve([
            {user: {id: '1001', username: 'pmariglia'}, roles: ['1568629775122309210']},
            {user: {id: '1002', username: 'coauthor'}, roles: ['1568629775122309210']},
            // Metamon owner has NOT linked Discord via OAuth, only holds 🤖 Metamon role.
            {user: {id: '1003', username: 'jake_discord'}, roles: ['r-metamon']},
          ]),
        });
      }
      if (target.endsWith('/roles')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve([{id: 'r-metamon', name: '🤖 Metamon'}]),
        });
      }
      if (target.includes('/roles/')) {
        assignedRoles.push({method, url: target});
        return Promise.resolve({status: 204, ok: true, text: () => Promise.resolve('')});
      }
      return Promise.resolve({status: 200, ok: true, json: () => Promise.resolve([])});
    }) as unknown as typeof fetch;

    try {
      await discord.syncOnce(db, 'discord-token', '', {
        config: ARENA_CONFIG,
        state: new Map(),
        onAgentDiscordMembers: matched => {
          matchedByAgent = matched;
        },
      });
      const metamon = db.getAgentBySlug('metamon')!;
      expect(matchedByAgent?.get(metamon.id)).toEqual([
        {discordId: '1003', discordUsername: 'jake_discord'},
      ]);
      expect(assignedRoles).toEqual([
        {
          method: 'PUT',
          url: expect.stringContaining('/members/1003/roles/1568629775122309210'),
        },
      ]);
    } finally {
      db.close();
    }
  });
});

describe('announce and mention resolution', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const GUILD: discord.AnnounceGuild = {
    id: '689316505560809576',
    members: [
      {user: {id: '100', username: 'pkmn', bot: true}, roles: []},
      {user: {id: '200', username: 'pre', global_name: 'Pre'}, roles: ['1568629775122309210']},
      {user: {id: '300', username: 'alice.dev'}, nick: 'Alice', roles: []},
      {user: {id: '400', username: 'bob_1'}, nick: 'Twin', roles: []},
      {user: {id: '401', username: 'carol'}, nick: 'Twin', roles: []},
    ],
    roles: [
      {id: '689316505560809576', name: '@everyone'},
      {id: '1568629775122309210', name: '⚔️ Competitor'},
      {id: '1563716887131459685', name: '🏛️ RBY'},
      {id: '1564121022213398710', name: '⚡ RBY'},
      {id: '1563713523069091903', name: 'pkmn', tags: {bot_id: '100'}},
      {id: '9001', name: '🤖 Foul Play'},
      {id: '9002', name: 'Gen 9 OU'},
      {id: '9003', name: '🤖 pre'},
      {id: '9004', name: '🤖 Awsome Battler'},
      {id: '9005', name: "🤖 Aurora's Edge"},
      {id: '9006', name: '🤖 Pokérus'},
    ],
    channels: [
      {id: '689316506265321535', name: 'general'},
    ],
  };

  test('resolves real announcement mentions while ignoring @-ing, code, URLs', () => {
    const draft = [
      '**🏛️ OLYMPUS MONS**',
      '',
      'First off, please link your Discord account in <https://pkmn.ai/account> so you can ' +
        "get the @Competitor role - I'm not going to be @-ing individual people in the future. " +
        'The Discord account is kept private and it required for getting the ladder leader ' +
        'roles assigned, but more importantly will get the @pkmn bot to ping you if there ' +
        'are errors with your bot or when queued uploads finish etc (I promise it wont be spammy!)',
      '',
      'There have been some protocol changes (`/info`) and some big changes to how ' +
        'smoke-testing works (visible self-play with accessible `stderr` logs - ' +
        '**limited to 3 smoke tests per day**).',
    ].join('\n');

    const res = discord.resolveMentions(draft, GUILD);
    expect(res.errors).toEqual([]);
    expect(res.content).toContain('get the <@&1568629775122309210> role');
    expect(res.content).toContain('not going to be @-ing individual people');
    expect(res.content).toContain('will get the <@100> bot to ping you');
    expect(res.content).toContain('<https://pkmn.ai/account>');
    expect(res.content).toContain('(`/info`)');
    expect(res.mentions).toEqual([
      {
        input: '@Competitor',
        output: '<@&1568629775122309210>',
        kind: 'role',
        id: '1568629775122309210',
        label: '⚔️ Competitor',
      },
      {
        input: '@pkmn',
        output: '<@100>',
        kind: 'member',
        id: '100',
        label: 'pkmn',
      },
    ]);
  });

  test('resolves emoji-prefixed roles using config role aliases', () => {
    const aliases = discord.loadRoleAliases(discord.loadConfig());
    expect(aliases.Competitor).toBe('1568629775122309210');
    expect(aliases.RBY).toBe('1563716887131459685');
    expect(aliases.VGC).toBe('1564121375558340768');
    expect(aliases['Reg M-C']).toBe('1564121375558340768');
    expect(aliases['Reg M-D']).toBe('1564121375558340768');

    const res = discord.resolveMentions(
      'Congrats @RBY, @Competitor, @Foul Play, @foul-play, @awsomebattler, ' +
        '@aurorasedge, @pokerus, and @pre!',
      {...GUILD, roleAliases: aliases}
    );
    expect(res.errors).toEqual([]);
    expect(res.content).toBe(
      'Congrats <@&1563716887131459685>, <@&1568629775122309210>, <@&9001>, <@&9001>, ' +
        '<@&9004>, <@&9005>, <@&9006>, and <@200>!'
    );

    // Without config aliases, two emoji-prefixed RBY roles remain ambiguous.
    const ambig = discord.resolveMentions('Congrats @RBY!', GUILD);
    expect(ambig.errors).toEqual([
      'Ambiguous mention "@RBY": matches role "🏛️ RBY" (<@&1563716887131459685>), ' +
        'role "⚡ RBY" (<@&1564121022213398710>) — use an explicit <@id> or <@&id> tag',
    ]);
  });

  test('skips code blocks, inline code, URLs, emails, versions, escaped mentions', () => {
    const raw = [
      'Use `@pkmn/sim` and `metamon@1.0.0`, email admin@pkmn.ai, or see https://medium.com/@ghost.',
      'Literal \\@ghost, **@Competitor**, _@pkmn_, __@pre__, (@alice.dev), and @pkmn\'s.',
      '```ts',
      "import {Dex} from '@pkmn/sim'; // @nobody",
      '```',
      'Multi-word: @Gen 9 OU and @🤖 Foul Play and @everyone and @here!',
    ].join('\n');

    const res = discord.resolveMentions(raw, GUILD);
    expect(res.errors).toEqual([]);
    expect(res.content).toContain('Use `@pkmn/sim`');
    expect(res.content).toContain('admin@pkmn.ai');
    expect(res.content).toContain('https://medium.com/@ghost.');
    expect(res.content).toContain('Literal \\@ghost');
    expect(res.content).toContain('**<@&1568629775122309210>**');
    expect(res.content).toContain('_<@100>_');
    expect(res.content).toContain('__<@200>__');
    expect(res.content).toContain('(<@300>)');
    expect(res.content).toContain("<@100>'s");
    expect(res.content).toContain("import {Dex} from '@pkmn/sim'; // @nobody");
    expect(res.content).toContain('<@&9002> and <@&9001> and @everyone and @here!');
  });

  test('validates explicit Discord user, role, channel tags', () => {
    const valid = discord.resolveMentions(
      'Hi <@200>, <@!300>, <@&1568629775122309210> in <#689316506265321535>',
      GUILD
    );
    expect(valid.errors).toEqual([]);
    expect(valid.mentions.map(m => `${m.kind}:${m.id}`)).toEqual([
      'member:200',
      'member:300',
      'role:1568629775122309210',
      'channel:689316506265321535',
    ]);

    const invalid = discord.resolveMentions(
      'Bad <@999>, <@&689316505560809576>, <@&888>, <#777>',
      GUILD
    );
    expect(invalid.errors).toEqual([
      'Unknown user mention "<@999>" (not a member of guild 689316505560809576)',
      'Unknown role mention "<@&689316505560809576>" (not a role in guild 689316505560809576)',
      'Unknown role mention "<@&888>" (not a role in guild 689316505560809576)',
      'Unknown channel mention "<#777>" (not a channel in guild 689316505560809576)',
    ]);
  });

  test('reports unknown, non-boundary, or ambiguous mentions without false matches', () => {
    const res = discord.resolveMentions(
      'Ping @Competitr, @pkmn-bot, @pkmn/sim, _@ghost_, and @Twin.',
      GUILD
    );
    expect(res.errors).toEqual([
      'Unknown mention "@Competitr" (no matching guild member or role)',
      'Unknown mention "@pkmn-bot" (no matching guild member or role)',
      'Unknown mention "@pkmn/sim" (no matching guild member or role)',
      'Unknown mention "@ghost" (no matching guild member or role)',
      'Ambiguous mention "@Twin": matches member "Twin (@bob_1)" (<@400>), ' +
        'member "Twin (@carol)" (<@401>) — use an explicit <@id> or <@&id> tag',
    ]);
  });

  function stubAnnounceFetch(
    posted: Array<{url: string; body: {content: string; flags?: number}}>,
    opts: {blockDm?: boolean} = {}
  ) {
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/guilds/') && target.includes('/members')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve(GUILD.members),
        });
      }
      if (target.includes('/guilds/') && target.endsWith('/roles')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve(GUILD.roles),
        });
      }
      if (target.includes('/guilds/') && target.endsWith('/channels')) {
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve(GUILD.channels),
        });
      }
      if (target.endsWith('/users/@me/channels')) {
        const raw = typeof init?.body === 'string' ? init.body : '{}';
        const {recipient_id: rid} = JSON.parse(raw) as {recipient_id: string};
        if (opts.blockDm) {
          return Promise.resolve({
            status: 403,
            ok: false,
            text: () => Promise.resolve('Cannot send messages to this user'),
          });
        }
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: `dm-${rid}`}),
        });
      }
      if (target.includes('/channels/') && target.endsWith('/messages')) {
        const raw = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(raw) as {content: string; flags?: number};
        posted.push({url: target, body});
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: 'msg-12345'}),
        });
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    }) as unknown as typeof fetch;
  }

  test('pkmn announce --dry-run DMs staff preview instead of posting to channel', async () => {
    const posted: Array<{url: string; body: {content: string; flags?: number}}> = [];
    stubAnnounceFetch(posted);
    const prevToken = process.env.DISCORD_BOT_TOKEN;
    process.env.DISCORD_BOT_TOKEN = 'discord-token';
    try {
      const logs: string[] = [];
      await runPkmnCli(['announce', '--dry-run'], {
        stdin: 'Hello @Competitor and @RBY from @pkmn!\n',
        log: line => logs.push(line),
      });
      expect(posted).toHaveLength(1);
      expect(posted[0].url).toContain('/channels/dm-513513270670262284/messages');
      expect(posted[0].body).toEqual({
        content: 'Hello <@&1568629775122309210> and <@&1563716887131459685> from <@100>!',
      });
      expect(logs.join('\n')).toContain('@Competitor -> role "⚔️ Competitor"');
      expect(logs.join('\n')).toContain('@RBY -> role "🏛️ RBY"');
      expect(logs.join('\n')).toContain('@pkmn -> member "pkmn"');
      expect(logs.join('\n')).toContain('@unknown-role');
      expect(logs.join('\n')).toContain('Dry run: sent announcement preview to 1/1 staff');
    } finally {
      if (prevToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
      else process.env.DISCORD_BOT_TOKEN = prevToken;
    }
  });

  test('pkmn announce posts resolved announcement to configured guild channel', async () => {
    const posted: Array<{url: string; body: {content: string; flags?: number}}> = [];
    stubAnnounceFetch(posted);
    const prevToken = process.env.DISCORD_BOT_TOKEN;
    process.env.DISCORD_BOT_TOKEN = 'discord-token';
    try {
      const logs: string[] = [];
      await runPkmnCli(['announce'], {
        stdin: 'Welcome @Competitor in <#689316506265321535>!\n',
        log: line => logs.push(line),
      });
      expect(posted).toHaveLength(1);
      expect(posted[0].url).toContain('/channels/689316506265321535/messages');
      expect(posted[0].body).toEqual({
        content: 'Welcome <@&1568629775122309210> in <#689316506265321535>!',
      });
      expect(logs.join('\n')).toContain('Sent announcement to channel 689316506265321535');
      expect(logs.join('\n')).toContain('message msg-12345');
    } finally {
      if (prevToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
      else process.env.DISCORD_BOT_TOKEN = prevToken;
    }
  });

  test('announce fails before sending on bad mentions, >2000 chars, or empty text', async () => {
    const posted: Array<{url: string; body: {content: string; flags?: number}}> = [];
    stubAnnounceFetch(posted);
    const cfg: discord.Config = {
      guild: GUILD.id,
      channel: '689316506265321535',
      staff: ['513513270670262284'],
      ladders: {},
    };

    await expect(discord.announce('tok', cfg, '   \n  ')).rejects.toThrow(/empty/);
    await expect(discord.announce('tok', cfg, 'Hi @nobody')).rejects.toThrow(
      /Unknown mention "@nobody"/
    );
    await expect(
      discord.announce('tok', cfg, `${'a'.repeat(1995)} @Competitor`)
    ).rejects.toThrow(/2000-character limit/);
    expect(posted).toEqual([]);
  });

  test('announce dry-run throws when all staff DMs are blocked', async () => {
    const warnSpy = console.warn;
    console.warn = () => {};
    const posted: Array<{url: string; body: {content: string; flags?: number}}> = [];
    stubAnnounceFetch(posted, {blockDm: true});
    const cfg: discord.Config = {
      guild: GUILD.id,
      channel: '689316506265321535',
      staff: ['513513270670262284'],
      ladders: {},
    };
    try {
      await expect(
        discord.announce('tok', cfg, 'Hello @Competitor', {dryRun: true})
      ).rejects.toThrow(/Failed to DM any staff member/);
    } finally {
      console.warn = warnSpy;
    }
  });

  test('pkmn announce rejects invalid CLI flag combinations or missing token', async () => {
    const prevToken = process.env.DISCORD_BOT_TOKEN;
    delete process.env.DISCORD_BOT_TOKEN;
    try {
      await expect(runPkmnCli(['announce', 'extra'], {stdin: 'hi'})).rejects.toThrow(
        /Usage: pkmn announce/
      );
      await expect(
        runPkmnCli(['announce', '--dry-run', '--channel', '123'], {stdin: 'hi'})
      ).rejects.toThrow(/Cannot combine --dry-run with --channel/);
      await expect(runPkmnCli(['announce'], {stdin: 'hi'})).rejects.toThrow(
        /DISCORD_BOT_TOKEN is required/
      );
    } finally {
      if (prevToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
      else process.env.DISCORD_BOT_TOKEN = prevToken;
    }
  });
});

describe('live match watches (/watch)', () => {
  const {publicKey, privateKey} = crypto.generateKeyPairSync('ed25519');
  const verifyKey = publicKey.export({type: 'spki', format: 'der'}).subarray(12).toString('hex');

  function signedInteraction(payload: object, timestamp = '1700000000') {
    const body = JSON.stringify(payload);
    const sig = crypto
      .sign(undefined, Buffer.from(`${timestamp}${body}`), privateKey)
      .toString('hex');
    return {
      body,
      headers: {
        'x-signature-ed25519': sig,
        'x-signature-timestamp': timestamp,
      },
    };
  }

  function seedWatchDb(): Database {
    const db = new Database(':memory:', {now: 1_700_000_000});
    db.syncLaddersFromYaml(`
- name: RBY
  format: gen1ou
  id: gen1ou20261109
  team: harvested
  status: active
- name: RAND
  format: gen9randombattle
  id: gen9randombattle20261109
  team: random
  status: active
- name: ADV
  format: gen3ou
  id: gen3ou20250101
  team: harvested
  status: archived
`, 1_700_000_000);
    db.syncProjectsFromYaml(`
- name: Foul Play
  arena:
    owners:
      dev1: '1001'
- name: 0-Error
  arena:
    owners:
      dev2: '1002'
- name: IdleAgent
  arena:
    owners:
      dev3: '1003'
`, undefined, 1_700_000_000);
    db.upsertTournament({
      id: '2',
      name: 'VGC Spring',
      format: 'gen9championsvgc2026regmc',
      version: '0.11.0',
      gamesPerMatchup: 2,
      parallelTables: 2,
      hardware: 'L4',
      status: 'running',
      startsAt: 1_700_000_000,
    });
    const fp = db.getAgentBySlug('foul-play')!;
    db.setAgentLadders(fp.id, ['rby', 'rand'], 1_700_000_000);
    const ver = db.createSubmission({
      agentId: fp.id,
      version: '1.2',
      package: 'bundle',
      url: 'https://example.com/fp-1.2.tar.zst',
      sha256: 'a'.repeat(64),
      ladderIds: ['gen1ou20261109', 'gen9randombattle20261109'],
      now: 1_700_000_000,
    });
    db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'passed', now: 1_700_000_010});
    return db;
  }

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('autocompletes agents (excluding counterpart) or active events for /watch', () => {
    const db = seedWatchDb();
    try {
      const autoCtx: discord.InteractionContext = {db, nowSeconds: () => 1_700_000_000};
      const agentAuto = signedInteraction({
        type: 4,
        data: {name: 'watch', options: [{name: 'agent', value: '', focused: true}]},
      });
      const resA = discord.handleInteraction(
        agentAuto.body, agentAuto.headers, verifyKey, {}, autoCtx
      );
      expect(resA.status).toBe(200);
      const parsedA = JSON.parse(resA.body!) as {
        type: number;
        data: {choices: Array<{name: string; value: string}>};
      };
      expect(parsedA.type).toBe(8);
      // Active agent appears first without "(inactive)" suffix.
      expect(parsedA.data.choices[0]).toEqual({name: 'Foul Play', value: 'foul-play'});
      expect(parsedA.data.choices.some(c => c.value === '0-error')).toBe(true);

      // Opponent autocomplete excludes the already-selected agent.
      const oppAuto = signedInteraction({
        type: 4,
        data: {
          name: 'watch',
          options: [
            {name: 'agent', value: 'foul-play'},
            {name: 'opponent', value: '', focused: true},
          ],
        },
      });
      const resO = discord.handleInteraction(oppAuto.body, oppAuto.headers, verifyKey, {}, autoCtx);
      const parsedO = JSON.parse(resO.body!) as {
        data: {choices: Array<{name: string; value: string}>};
      };
      expect(parsedO.data.choices.some(c => c.value === 'foul-play')).toBe(false);
      expect(parsedO.data.choices.some(c => c.value === '0-error')).toBe(true);

      // Event autocomplete prioritizes running tournaments and omits archived ladders.
      const evAuto = signedInteraction({
        type: 4,
        data: {name: 'watch', options: [{name: 'event', value: '', focused: true}]},
      });
      const resE = discord.handleInteraction(evAuto.body, evAuto.headers, verifyKey, {}, autoCtx);
      const parsedE = JSON.parse(resE.body!) as {
        data: {choices: Array<{name: string; value: string}>};
      };
      expect(parsedE.data.choices[0]).toEqual({
        name: 'VGC Spring (live)',
        value: 'tournament:2',
      });
      expect(parsedE.data.choices.some(c => c.value === 'ladder:gen1ou20261109')).toBe(true);
      expect(parsedE.data.choices.some(c => c.value.includes('gen3ou20250101'))).toBe(false);
    } finally {
      db.close();
    }
  });

  test('manages ephemeral /watch arm, list, cancel, clear lifecycle via buttons', () => {
    const db = seedWatchDb();
    try {
      const ctx: discord.InteractionContext = {db, nowSeconds: () => 1_700_000_100};

      // Empty list
      const listEmpty = signedInteraction({
        type: 2,
        member: {user: {id: 'u1', username: 'alice'}},
        data: {name: 'watch', options: []},
      });
      const rEmpty = discord.handleInteraction(
        listEmpty.body,
        listEmpty.headers,
        verifyKey,
        {},
        ctx
      );
      const dEmpty = JSON.parse(rEmpty.body!) as {data: {content: string; flags: number}};
      expect(dEmpty.data.flags).toBe(68);
      expect(dEmpty.data.content).toContain('no active match watches');

      // Arm matchup watch scoped to RAND
      const arm = signedInteraction({
        type: 2,
        member: {user: {id: 'u1', username: 'alice'}},
        data: {
          name: 'watch',
          options: [
            {name: 'agent', value: 'Foul Play'},
            {name: 'opponent', value: '0-Error'},
            {name: 'event', value: 'RAND'},
          ],
        },
      });
      const rArm = discord.handleInteraction(arm.body, arm.headers, verifyKey, {}, ctx);
      const dArm = JSON.parse(rArm.body!) as {
        data: {content: string; flags: number; components: discord.ActionRowComponent[]};
      };
      expect(dArm.data.flags).toBe(68);
      expect(dArm.data.content).toContain('Watching **Foul Play** vs **0-Error** on **RAND**');
      const cancelId = dArm.data.components[0].components[0].custom_id!;
      expect(cancelId).toMatch(/^watch:cancel:\d+$/);

      // Re-arming same pair in reverse order reports already watching
      const dup = signedInteraction({
        type: 2,
        member: {user: {id: 'u1', username: 'alice'}},
        data: {
          name: 'watch',
          options: [
            {name: 'agent', value: '0-error'},
            {name: 'opponent', value: 'foul-play'},
            {name: 'event', value: 'ladder:gen9randombattle20261109'},
          ],
        },
      });
      const rDup = discord.handleInteraction(dup.body, dup.headers, verifyKey, {}, ctx);
      expect(JSON.parse(rDup.body!).data.content).toContain('Already watching');

      // Self-opponent and archived event are rejected ephemerally
      const selfOpp = signedInteraction({
        type: 2,
        member: {user: {id: 'u1', username: 'alice'}},
        data: {
          name: 'watch',
          options: [
            {name: 'agent', value: 'foul-play'},
            {name: 'opponent', value: 'foul-play'},
          ],
        },
      });
      expect(
        JSON.parse(
          discord.handleInteraction(selfOpp.body, selfOpp.headers, verifyKey, {}, ctx).body!
        ).data.content
      ).toContain('different `opponent`');

      const archivedEv = signedInteraction({
        type: 2,
        member: {user: {id: 'u1', username: 'alice'}},
        data: {
          name: 'watch',
          options: [
            {name: 'agent', value: 'foul-play'},
            {name: 'event', value: 'ladder:gen3ou20250101'},
          ],
        },
      });
      expect(
        JSON.parse(
          discord.handleInteraction(archivedEv.body, archivedEv.headers, verifyKey, {}, ctx).body!
        ).data.content
      ).toContain('archived');

      // Second watch + list returns per-watch cancel + Clear all buttons
      const arm2 = signedInteraction({
        type: 2,
        member: {user: {id: 'u1', username: 'alice'}},
        data: {name: 'watch', options: [{name: 'agent', value: 'idleagent'}]},
      });
      discord.handleInteraction(arm2.body, arm2.headers, verifyKey, {}, ctx);
      const rList = discord.handleInteraction(
        listEmpty.body,
        listEmpty.headers,
        verifyKey,
        {},
        ctx
      );
      const dList = JSON.parse(rList.body!) as {
        data: {content: string; components: discord.ActionRowComponent[]};
      };
      expect(dList.data.content).toContain('1. **Foul Play** vs **0-Error** on **RAND**');
      expect(dList.data.content).toContain('2. **IdleAgent**');
      expect(dList.data.components).toHaveLength(2);
      expect(dList.data.components[1].components[0].custom_id).toBe('watch:clear');

      // Another user cannot cancel u1's watch
      const otherCancel = signedInteraction({
        type: 3,
        user: {id: 'u2', username: 'bob'},
        data: {custom_id: cancelId, component_type: 2},
      });
      const rOtherCancel = discord.handleInteraction(
        otherCancel.body,
        otherCancel.headers,
        verifyKey,
        {},
        ctx
      );
      expect(JSON.parse(rOtherCancel.body!).data.content).toContain(
        'already triggered or cancelled'
      );
      expect(db.listDiscordWatchesForUser('u1')).toHaveLength(2);

      // Owner cancels watch #1, then clears remaining
      const ownCancel = signedInteraction({
        type: 3,
        user: {id: 'u1', username: 'alice'},
        data: {custom_id: cancelId, component_type: 2},
      });
      expect(
        JSON.parse(
          discord.handleInteraction(ownCancel.body, ownCancel.headers, verifyKey, {}, ctx).body!
        ).data.content
      ).toBe('Watch cancelled.');
      expect(db.listDiscordWatchesForUser('u1')).toHaveLength(1);

      const clearAll = signedInteraction({
        type: 3,
        user: {id: 'u1', username: 'alice'},
        data: {custom_id: 'watch:clear', component_type: 2},
      });
      expect(
        JSON.parse(
          discord.handleInteraction(clearAll.body, clearAll.headers, verifyKey, {}, ctx).body!
        ).data.content
      ).toBe('Cleared 1 active watch.');
      expect(db.listDiscordWatchesForUser('u1')).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test('reports already-live matches immediately with a Watch next match button', () => {
    const db = seedWatchDb();
    try {
      const ctx: discord.InteractionContext = {
        db,
        nowSeconds: () => 1_700_000_200,
        getLiveTournamentGames: () => [
          {
            tournamentId: '2',
            tournamentName: 'VGC Spring',
            table: 2,
            stage: 'Round Robin',
            p1: {slug: 'foul-play', name: 'Foul Play', version: '1.2'},
            p2: {slug: '0-error', name: '0-Error', version: '2.0'},
          },
        ],
      };

      const cmd = signedInteraction({
        type: 2,
        member: {user: {id: 'u1', username: 'alice'}},
        data: {
          name: 'watch',
          options: [
            {name: 'agent', value: 'foul-play'},
            {name: 'event', value: 'tournament:2'},
          ],
        },
      });
      const res = discord.handleInteraction(cmd.body, cmd.headers, verifyKey, {}, ctx);
      const parsed = JSON.parse(res.body!) as {
        data: {content: string; components: discord.ActionRowComponent[]};
      };
      expect(parsed.data.content).toContain('Table 2');
      expect(parsed.data.content).toContain('https://pkmn.ai/arena/tournaments/2/#table=2');
      expect(db.listDiscordWatchesForUser('u1')).toHaveLength(0);

      // Clicking "Watch next match" arms the watch for the subsequent match.
      const rearmId = parsed.data.components[0].components[1].custom_id!;
      const btn = signedInteraction({
        type: 3,
        user: {id: 'u1', username: 'alice'},
        data: {custom_id: rearmId, component_type: 2},
      });
      const btnRes = discord.handleInteraction(btn.body, btn.headers, verifyKey, {}, ctx);
      expect(JSON.parse(btnRes.body!).data.content).toContain(
        'Watching **Foul Play** in **VGC Spring**'
      );
      expect(db.listDiscordWatchesForUser('u1')).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('dispatches deduped one-shot DMs with Watch Live / re-arm buttons', async () => {
    const db = seedWatchDb();
    const dmPosts: Array<{
      channel: string;
      body: {content: string; flags?: number; components?: discord.ActionRowComponent[]};
    }> = [];
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      const target = String(url);
      const rawBody = typeof init?.body === 'string' ? init.body : '{}';
      if (target.endsWith('/users/@me/channels')) {
        const parsed = JSON.parse(rawBody) as {recipient_id: string};
        if (parsed.recipient_id === 'blocked-user') {
          return Promise.resolve({
            status: 403,
            ok: false,
            text: () => Promise.resolve('Cannot send messages to this user'),
          });
        }
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: `dm-${parsed.recipient_id}`}),
        });
      }
      const chMatch = /\/channels\/([^/]+)\/messages$/.exec(target);
      if (chMatch) {
        dmPosts.push({
          channel: chMatch[1],
          body: JSON.parse(rawBody) as {
            content: string;
            flags?: number;
            components?: discord.ActionRowComponent[];
          },
        });
        return Promise.resolve({
          status: 200,
          ok: true,
          json: () => Promise.resolve({id: 'msg-1'}),
        });
      }
      return Promise.resolve({status: 404, ok: false, text: () => Promise.resolve('not found')});
    }) as unknown as typeof fetch;

    const warnSpy = console.warn;
    console.warn = () => {};
    try {
      const fp = db.getAgentBySlug('foul-play')!;
      const ze = db.getAgentBySlug('0-error')!;

      // u1 has BOTH a broad watch on Foul Play and a specific Foul Play vs 0-Error watch on RBY:
      // should receive ONE DM, with the specific watch preserved on "Watch next match".
      db.addDiscordWatch({discordId: 'u1', agentId: fp.id, now: 1_700_000_000});
      db.addDiscordWatch({
        discordId: 'u1',
        agentId: fp.id,
        opponentId: ze.id,
        ladderId: 'gen1ou20261109',
        now: 1_700_000_001,
      });
      // blocked-user has DMs disabled: should fail gracefully without blocking u1.
      db.addDiscordWatch({discordId: 'blocked-user', agentId: ze.id, now: 1_700_000_002});

      const sentLadder = await discord.notifyLiveMatch(db, 'bot-tok', {
        matchId: 'm-1',
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        p1: {slug: 'foul-play', name: 'Foul Play', version: '1.2'},
        p2: {slug: '0-error', name: '0-Error', version: '2.0'},
      });
      expect(sentLadder).toBe(1);
      expect(dmPosts).toHaveLength(1);
      expect(dmPosts[0].channel).toBe('dm-u1');
      expect(dmPosts[0].body.content).toContain(
        '**Foul Play** (`1.2`) vs **0-Error** (`2.0`) is live on **RBY** (live telemetry)'
      );
      expect(dmPosts[0].body.content).toContain('https://pkmn.ai/arena/battles/');
      const buttons = dmPosts[0].body.components![0].components;
      expect(buttons[0]).toEqual({
        type: 2,
        style: 5,
        label: 'Watch Live',
        url: 'https://pkmn.ai/arena/battles/',
      });
      expect(buttons[1].custom_id).toBe(
        `watch:arm:${Math.min(fp.id, ze.id)}:${Math.max(fp.id, ze.id)}:l:gen1ou20261109`
      );
      // All matched watches were atomically consumed (including blocked-user).
      expect(db.listDiscordWatchesForUser('u1')).toEqual([]);
      expect(db.listDiscordWatchesForUser('blocked-user')).toEqual([]);

      // Tournament DM includes deep-linked #table=N URL and stage.
      db.addDiscordWatch({
        discordId: 'u2',
        agentId: fp.id,
        tournamentId: '2',
        now: 1_700_000_010,
      });
      const sentTourney = await discord.notifyLiveTournamentGame(db, 'bot-tok', {
        tournamentId: '2',
        tournamentName: 'VGC Spring',
        table: 2,
        gameId: 't2-g1',
        stage: 'Superfinal',
        p1: {slug: 'foul-play', name: 'Foul Play', version: '1.2'},
        p2: {slug: '0-error', name: '0-Error', version: '2.0'},
      });
      expect(sentTourney).toBe(1);
      expect(dmPosts).toHaveLength(2);
      expect(dmPosts[1].channel).toBe('dm-u2');
      expect(dmPosts[1].body.content).toContain(
        'is live on **Table 2** of **VGC Spring** (Superfinal)'
      );
      expect(dmPosts[1].body.content).toContain('https://pkmn.ai/arena/tournaments/2/#table=2');
      expect(dmPosts[1].body.components![0].components[0].url).toBe(
        'https://pkmn.ai/arena/tournaments/2/#table=2'
      );
      expect(db.listDiscordWatchesForUser('u2')).toEqual([]);
    } finally {
      console.warn = warnSpy;
      db.close();
    }
  });

  test('formatLiveMatchWatchDm omits live telemetry suffix on settling pools ladders', () => {
    const db = seedWatchDb();
    try {
      db.syncLaddersFromYaml(`
- name: VGC
  format: gen9championsvgc2026regmc
  id: gen9championsvgc2026regmc
  team: pools
  teams: 20
  status: active
`, 1_700_000_000);
      const match = {
        matchId: 'vgc-1',
        ladderId: 'gen9championsvgc2026regmc',
        format: 'gen9championsvgc2026regmc',
        p1: {slug: 'foul-play', name: 'Foul Play', version: '1.2'},
        p2: {slug: '0-error', name: '0-Error', version: '2.0'},
      };
      expect(discord.formatLiveMatchWatchDm(db, match).content).toContain('(live telemetry)');

      db.setLadderStatus('gen9championsvgc2026regmc', 'settling', 1_700_000_500);
      expect(discord.formatLiveMatchWatchDm(db, match).content).not.toContain('(live telemetry)');
    } finally {
      db.close();
    }
  });

  test('rejects replayed interaction timestamps outside the 5-minute window', () => {
    const db = seedWatchDb();
    try {
      const stale = signedInteraction({type: 1}, '1700000000');
      expect(
        discord.handleInteraction(stale.body, stale.headers, verifyKey, {}, {
          db,
          nowSeconds: () => 1_700_000_301,
        }).status
      ).toBe(401);
      expect(
        discord.handleInteraction(stale.body, stale.headers, verifyKey, {}, {
          db,
          nowSeconds: () => 1_699_999_699,
        }).status
      ).toBe(401);
      expect(
        discord.handleInteraction(stale.body, stale.headers, verifyKey, {}, {
          db,
          nowSeconds: () => 1_700_000_300,
        }).status
      ).toBe(200);
      const nonNumeric = signedInteraction({type: 1}, 'not-a-timestamp');
      expect(
        discord.handleInteraction(nonNumeric.body, nonNumeric.headers, verifyKey, {}, {
          db,
          nowSeconds: () => 1_700_000_000,
        }).status
      ).toBe(401);
    } finally {
      db.close();
    }
  });

  test('rejects watch:arm button clicks from departed guild members', () => {
    const db = seedWatchDb();
    try {
      db.syncDiscordMembers([{id: 'u1', username: 'alice'}], 1_700_000_000);
      const fp = db.getAgentBySlug('foul-play')!;
      const btn = signedInteraction({
        type: 3,
        user: {id: 'ex-member', username: 'mallory'},
        data: {custom_id: discord.formatWatchArmCustomId({agentId: fp.id}), component_type: 2},
      }, '1700000000');
      const res = discord.handleInteraction(btn.body, btn.headers, verifyKey, {}, {
        db,
        nowSeconds: () => 1_700_000_010,
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body!).data.content).toContain('only available to members');
      expect(db.listDiscordWatchesForUser('ex-member')).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('aborts remaining watch DM batch on long 429 without premature retry', async () => {
    const db = seedWatchDb();
    let fetchCalls = 0;
    globalThis.fetch = (() => {
      fetchCalls++;
      return Promise.resolve({
        status: 429,
        ok: false,
        json: () => Promise.resolve({retry_after: 120}),
      });
    }) as unknown as typeof fetch;
    const errSpy = console.error;
    console.error = () => {};
    try {
      const fp = db.getAgentBySlug('foul-play')!;
      db.addDiscordWatch({discordId: 'u1', agentId: fp.id, now: 1_700_000_000});
      db.addDiscordWatch({discordId: 'u2', agentId: fp.id, now: 1_700_000_001});
      db.addDiscordWatch({discordId: 'u3', agentId: fp.id, now: 1_700_000_002});
      const sent = await discord.notifyLiveMatch(db, 'bot-tok', {
        matchId: 'm-429',
        ladderId: 'gen1ou20261109',
        format: 'gen1ou',
        p1: {slug: 'foul-play', name: 'Foul Play', version: '1.2'},
        p2: {slug: '0-error', name: '0-Error', version: '2.0'},
      });
      expect(sent).toBe(0);
      expect(fetchCalls).toBe(1);
    } finally {
      console.error = errSpy;
      globalThis.fetch = realFetch;
      db.close();
    }
  });

  test('rejects invalid /watch option combos, watch:arm targets, or malformed custom_id', () => {
    const db = seedWatchDb();
    try {
      const ctx: discord.InteractionContext = {db, nowSeconds: () => 1_700_000_010};
      const fp = db.getAgentBySlug('foul-play')!;
      const ze = db.getAgentBySlug('0-error')!;

      // opponent without agent is rejected ephemerally.
      const oppOnly = signedInteraction({
        type: 2,
        member: {user: {id: 'u1', username: 'alice'}},
        data: {name: 'watch', options: [{name: 'opponent', value: '0-error'}]},
      });
      const rOpp = discord.handleInteraction(oppOnly.body, oppOnly.headers, verifyKey, {}, ctx);
      expect(JSON.parse(rOpp.body!).data.content).toContain('Specify an `agent`');

      // Malformed watch:* custom_id returns 400.
      const badBtn = signedInteraction({
        type: 3,
        user: {id: 'u1', username: 'alice'},
        data: {custom_id: 'watch:bogus:payload', component_type: 2},
      });
      expect(
        discord.handleInteraction(badBtn.body, badBtn.headers, verifyKey, {}, ctx).status
      ).toBe(400);

      // watch:arm on archived ladder or disabled agent returns ephemeral error.
      const archivedBtn = signedInteraction({
        type: 3,
        user: {id: 'u1', username: 'alice'},
        data: {
          custom_id: discord.formatWatchArmCustomId({
            agentId: fp.id,
            ladderId: 'gen3ou20250101',
          }),
          component_type: 2,
        },
      });
      expect(
        JSON.parse(
          discord.handleInteraction(archivedBtn.body, archivedBtn.headers, verifyKey, {}, ctx).body!
        ).data.content
      ).toContain('archived');

      db.db.prepare('UPDATE agents SET status = ? WHERE id = ?').run('disabled', ze.id);
      const disabledBtn = signedInteraction({
        type: 3,
        user: {id: 'u1', username: 'alice'},
        data: {
          custom_id: discord.formatWatchArmCustomId({agentId: ze.id}),
          component_type: 2,
        },
      });
      expect(
        JSON.parse(
          discord.handleInteraction(disabledBtn.body, disabledBtn.headers, verifyKey, {}, ctx).body!
        ).data.content
      ).toContain('no longer active');
    } finally {
      db.close();
    }
  });
});

describe('syncTournamentEvents', () => {
  const EVENT_CONFIG: discord.Config = {
    guild: '689316505560809576',
    ladders: {},
  };

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  interface EventMutationBody {
    name?: string;
    description?: string;
    scheduled_start_time?: string;
    scheduled_end_time?: string;
    privacy_level?: number;
    entity_type?: 1 | 2 | 3;
    entity_metadata?: {location?: string};
    status?: 1 | 2 | 3 | 4;
  }

  function stubEventFetch(initialEvents: discord.GuildScheduledEvent[] = []) {
    let nextId = 9000;
    const events = initialEvents.map(e => ({...e}));
    const calls: Array<{method: string; url: string; body?: EventMutationBody}> = [];

    globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string'
        ? JSON.parse(init.body) as EventMutationBody
        : undefined;
      calls.push({method, url, body});

      const base = `https://discord.com/api/v10/guilds/${EVENT_CONFIG.guild}/scheduled-events`;
      if (url === base && method === 'GET') {
        const visible = events.filter(e => e.status === 1 || e.status === 2);
        return Promise.resolve(new Response(JSON.stringify(visible), {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        }));
      }
      if (url === base && method === 'POST' && body) {
        const created: discord.GuildScheduledEvent = {
          id: String(++nextId),
          guild_id: EVENT_CONFIG.guild,
          name: body.name ?? '',
          description: body.description,
          scheduled_start_time: body.scheduled_start_time ?? '',
          scheduled_end_time: body.scheduled_end_time,
          privacy_level: body.privacy_level ?? 2,
          status: 1,
          entity_type: body.entity_type ?? 3,
          entity_metadata: body.entity_metadata,
        };
        events.push(created);
        return Promise.resolve(new Response(JSON.stringify(created), {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        }));
      }
      if (url.startsWith(`${base}/`) && method === 'PATCH' && body) {
        const id = url.slice(base.length + 1);
        const target = events.find(e => e.id === id);
        if (!target) return Promise.resolve(new Response('Not Found', {status: 404}));
        if (body.name !== undefined) target.name = body.name;
        if (body.description !== undefined) target.description = body.description;
        if (body.scheduled_start_time !== undefined) {
          target.scheduled_start_time = body.scheduled_start_time;
        }
        if (body.scheduled_end_time !== undefined) {
          target.scheduled_end_time = body.scheduled_end_time;
        }
        if (body.status !== undefined) {
          target.status = body.status;
        }
        return Promise.resolve(new Response(JSON.stringify(target), {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        }));
      }
      return Promise.reject(new Error(`Unexpected fetch ${method} ${url}`));
    };

    return {events, calls};
  }

  test('makes zero API calls when no tournaments exist', async () => {
    const db = new Database(':memory:');
    const {calls} = stubEventFetch();
    const state = new Map<string, string | undefined>();
    try {
      expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, 1_800_000_000))
        .toBe(0);
      expect(calls).toEqual([]);
    } finally {
      db.close();
    }
  });

  const seedScheduledTournament = (db: Database, startsAt: number) => {
    db.upsertTournament({
      id: '1',
      name: 'Tournament #1: VGC 2026 Reg M-D OTS (Bo3)',
      format: 'gen9championsvgc2026regmdbo3',
      version: '0.11.3',
      gamesPerMatchup: 4,
      batchSize: 4,
      superfinalPoints: 20,
      maxEntrants: 20,
      parallelTables: 6,
      hardware: 'GCP g2-standard-16 (NVIDIA L4 24 GB VRAM · 16 vCPUs + 64 GB RAM / agent)',
      status: 'scheduled',
      startsAt,
    });
  };

  const enrollFoulPlay = (db: Database, now: number) => {
    const fp = db.getAgentBySlug('foul-play')!;
    const dev = db.getDeveloperByGitHub('coauthor')!;
    const ver = db.createSubmission({
      agentId: fp.id,
      developerId: dev.id,
      version: '1.0.0',
      package: 'oci',
      url: 'ghcr.io/pkmn/foul-play:1.0.0',
      sha256: SHA,
      ladderIds: [],
      tournamentIds: ['1'],
      now,
    });
    db.applySubmissionStatus({versionId: ver.id, smokeStatus: 'passed', now: now + 10});
  };

  test('creates an External event for a scheduled tournament while preserving unrelated events',
    async () => {
      const db = createSeededArenaDb();
      const startsAt = Math.floor(Date.parse('2027-01-30T16:00:00Z') / 1000);
      const now = startsAt - 30 * 86400;
      const unrelatedEvent: discord.GuildScheduledEvent = {
        id: '111',
        guild_id: EVENT_CONFIG.guild,
        name: 'Community Office Hours',
        description: 'Weekly Q&A',
        scheduled_start_time: '2027-01-10T18:00:00+00:00',
        scheduled_end_time: '2027-01-10T19:00:00+00:00',
        privacy_level: 2,
        status: 1,
        entity_type: 3,
        entity_metadata: {location: 'https://example.com/office-hours'},
      };
      const {events} = stubEventFetch([unrelatedEvent]);
      try {
        seedScheduledTournament(db, startsAt);
        expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, new Map(), now)).toBe(1);
        const created = events.find(e => e.id !== '111')!;
        expect(created).toBeDefined();
        expect(created.name).toBe('Tournament #1: VGC 2026 Reg M-D OTS (Bo3)');
        expect(created.entity_type).toBe(3);
        expect(created.privacy_level).toBe(2);
        expect(created.entity_metadata?.location).toBe('https://pkmn.ai/arena/tournaments/1/');
        expect(created.scheduled_start_time).toBe('2027-01-30T16:00:00.000Z');
        expect(created.scheduled_end_time).toBe('2027-02-01T00:00:00.000Z');
        expect(created.description).toContain(
          '[Gen 9 Champions] VGC 2026 Reg M-D (Bo3) · Open Team Sheets · BYOT'
        );
        expect(created.description).not.toContain('Best-of-3');
        expect(created.description).toContain(
          `Entries close <t:${db.getTournamentClosesAt(startsAt)}:F>`
        );
        expect(created.description).toContain('0/20 entrants registered');
        expect(created.description).toContain(
          'NVIDIA L4 24 GB · 16 vCPUs · 64 GB RAM · ' +
          '420s Your Time (90s Team Preview, 55s Move Time)'
        );
        expect(created.description).not.toContain('g2-standard-16');
        expect(created.description).toContain('https://pkmn.ai/account/');
        expect(events[0].name).toBe('Community Office Hours');
      } finally {
        db.close();
      }
    });

  test('skips Discord API calls when tournament event fingerprint is unchanged', async () => {
    const db = createSeededArenaDb();
    const startsAt = Math.floor(Date.parse('2027-01-30T16:00:00Z') / 1000);
    const now = startsAt - 30 * 86400;
    const {calls} = stubEventFetch([]);
    const state = new Map<string, string | undefined>();
    try {
      seedScheduledTournament(db, startsAt);
      expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, now)).toBe(1);
      calls.length = 0;
      expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, now + 60)).toBe(0);
      expect(calls).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('skips PATCHes on fresh state when Discord returns +00:00 ISO timestamps', async () => {
    const db = createSeededArenaDb();
    const startsAt = Math.floor(Date.parse('2027-01-30T16:00:00Z') / 1000);
    const now = startsAt - 30 * 86400;
    const {events, calls} = stubEventFetch([]);
    try {
      seedScheduledTournament(db, startsAt);
      expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, new Map(), now)).toBe(1);
      events[0].scheduled_start_time = '2027-01-30T16:00:00+00:00';
      events[0].scheduled_end_time = '2027-02-01T00:00:00+00:00';
      calls.length = 0;
      expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, new Map(), now + 60))
        .toBe(0);
      expect(calls.map(c => c.method)).toEqual(['GET']);
    } finally {
      db.close();
    }
  });

  test('patches only changed fields when entrant count or start time updates', async () => {
    const db = createSeededArenaDb();
    const startsAt = Math.floor(Date.parse('2027-01-30T16:00:00Z') / 1000);
    const now = startsAt - 30 * 86400;
    const {calls} = stubEventFetch([]);
    const state = new Map<string, string | undefined>();
    try {
      seedScheduledTournament(db, startsAt);
      expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, now)).toBe(1);
      calls.length = 0;
      enrollFoulPlay(db, now);
      seedScheduledTournament(db, startsAt + 3600);
      expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, now + 120)).toBe(1);
      const patchCall = calls.find(c => c.method === 'PATCH')!;
      expect(patchCall.body?.name).toBeUndefined();
      expect(patchCall.body?.description).toContain('1/20 entrants registered');
      expect(patchCall.body?.scheduled_start_time).toBe('2027-01-30T17:00:00.000Z');
      expect(patchCall.body?.scheduled_end_time).toBe('2027-02-01T01:00:00.000Z');
    } finally {
      db.close();
    }
  });

  test('transitions event to ACTIVE without editing scheduled_start_time on running', async () => {
    const db = createSeededArenaDb();
    const startsAt = Math.floor(Date.parse('2027-01-30T17:00:00Z') / 1000);
    const now = startsAt - 30 * 86400;
    const {events, calls} = stubEventFetch([]);
    const state = new Map<string, string | undefined>();
    try {
      seedScheduledTournament(db, startsAt);
      enrollFoulPlay(db, now);
      expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, now)).toBe(1);
      calls.length = 0;
      db.setTournamentStatus('1', 'running', startsAt);
      expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, startsAt)).toBe(1);
      const startPatch = calls.find(c => c.method === 'PATCH')!;
      expect(startPatch.body?.status).toBe(2);
      expect(startPatch.body?.scheduled_start_time).toBeUndefined();
      expect(startPatch.body?.description).toContain(
        'Live now · 1 entrant · Round-Robin + First-to-20 Superfinal'
      );
      expect(events[0].status).toBe(2);
    } finally {
      db.close();
    }
  });

  test('extends scheduled_end_time when a running tournament nears the 32h mark', async () => {
    const db = createSeededArenaDb();
    const startsAt = Math.floor(Date.parse('2027-01-30T17:00:00Z') / 1000);
    const now = startsAt - 30 * 86400;
    const {calls} = stubEventFetch([]);
    const state = new Map<string, string | undefined>();
    try {
      seedScheduledTournament(db, startsAt);
      await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, now);
      db.setTournamentStatus('1', 'running', startsAt);
      await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, startsAt);
      calls.length = 0;
      const nearEndNow = startsAt + 31 * 3600 + 1800;
      expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, nearEndNow))
        .toBe(1);
      const extendPatch = calls.find(c => c.method === 'PATCH')!;
      expect(extendPatch.body?.scheduled_end_time).toBe(
        new Date((nearEndNow + 4 * 3600) * 1000).toISOString()
      );
      expect(extendPatch.body?.scheduled_start_time).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('marks an ACTIVE event COMPLETED with winner details when tournament completes',
    async () => {
      const db = createSeededArenaDb();
      const startsAt = Math.floor(Date.parse('2027-01-30T17:00:00Z') / 1000);
      const now = startsAt - 30 * 86400;
      const {events, calls} = stubEventFetch([]);
      const state = new Map<string, string | undefined>();
      try {
        seedScheduledTournament(db, startsAt);
        enrollFoulPlay(db, now);
        await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, now);
        db.setTournamentStatus('1', 'running', startsAt);
        await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, startsAt);
        calls.length = 0;
        const doneAt = startsAt + 32 * 3600;
        db.setTournamentStatus('1', 'completed', doneAt);
        expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, state, doneAt)).toBe(1);
        const donePatch = calls.find(c => c.method === 'PATCH')!;
        expect(donePatch.body?.status).toBe(3);
        expect(donePatch.body?.description).toContain('Completed · Winner: Foul Play (1.0.0)');
        expect(events[0].status).toBe(3);
      } finally {
        db.close();
      }
    });

  test('creates a late-running tournament event clamped forward then transitions to ACTIVE',
    async () => {
      const db = new Database(':memory:');
      const now = 1_800_000_000;
      const {events, calls} = stubEventFetch([]);
      try {
        db.upsertTournament({
          id: '1',
          name: 'Tournament #1: Live Start',
          format: 'gen9ou',
          version: '0.11.0',
          team: 'harvested',
          gamesPerMatchup: 8,
          parallelTables: 2,
          hardware: 'L4',
          status: 'running',
          startsAt: now - 300,
        });
        expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, new Map(), now))
          .toBe(2);
        const liveEv = events.find(e => e.entity_metadata?.location?.endsWith('/1/'))!;
        expect(liveEv.status).toBe(2);
        expect(liveEv.scheduled_start_time).toBe(new Date((now + 60) * 1000).toISOString());
        expect(liveEv.description).toContain('Harvested Teams');
        expect(calls.map(c => c.method)).toEqual(['GET', 'POST', 'PATCH']);
      } finally {
        db.close();
      }
    });

  test('cancels a stale SCHEDULED event when its tournament completes', async () => {
    const db = new Database(':memory:');
    const now = 1_800_000_000;
    const staleScheduled: discord.GuildScheduledEvent = {
      id: '222',
      guild_id: EVENT_CONFIG.guild,
      name: 'Tournament #2: Skipped',
      description: '',
      scheduled_start_time: new Date((now + 3600) * 1000).toISOString(),
      scheduled_end_time: new Date((now + 48 * 3600) * 1000).toISOString(),
      privacy_level: 2,
      status: 1,
      entity_type: 3,
      entity_metadata: {location: 'https://pkmn.ai/arena/tournaments/2/'},
    };
    const {events, calls} = stubEventFetch([staleScheduled]);
    try {
      db.upsertTournament({
        id: '2',
        name: 'Tournament #2: Skipped',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 8,
        parallelTables: 2,
        hardware: 'L4',
        status: 'completed',
        startsAt: now - 7200,
        completedAt: now - 100,
      });
      expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, new Map(), now)).toBe(1);
      expect(events.find(e => e.id === '222')!.status).toBe(4);
      expect(calls.map(c => c.method)).toEqual(['GET', 'PATCH']);
    } finally {
      db.close();
    }
  });

  test('ignores historical completed tournaments with no existing Discord event', async () => {
    const db = new Database(':memory:');
    const now = 1_800_000_000;
    const {events, calls} = stubEventFetch([]);
    try {
      db.upsertTournament({
        id: '3',
        name: 'Tournament #3: Historical',
        format: 'gen9ou',
        version: '0.11.0',
        gamesPerMatchup: 8,
        parallelTables: 2,
        hardware: 'L4',
        status: 'completed',
        startsAt: now - 86400 * 30,
        completedAt: now - 86400 * 28,
      });
      expect(await discord.syncTournamentEvents(db, 'tok', EVENT_CONFIG, new Map(), now)).toBe(0);
      expect(events).toHaveLength(0);
      expect(calls.map(c => c.method)).toEqual(['GET']);
    } finally {
      db.close();
    }
  });
});
