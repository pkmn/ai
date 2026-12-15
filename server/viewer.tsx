import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import * as util from '../static/util';

const VIEWER_STYLE = fs.readFileSync(util.root('static', 'style', 'viewer.css'), 'utf8');
const RANDBATS_DIR = util.root('static', 'randbats');
const RANDBATS_FILES = fs.existsSync(RANDBATS_DIR)
  ? fs.readdirSync(RANDBATS_DIR).filter(f => f.endsWith('.json')).sort()
  : [];
const RANDBATS_FORMATS = RANDBATS_FILES.map(f => f.slice(0, -'.json'.length));

const VIEWER_SCRIPT = `
  (() => {
    'use strict';

    const makeMemStorage = () => {
      const m = new Map();
      return {
        get length() { return m.size; },
        key: i => Array.from(m.keys())[i] ?? null,
        getItem: k => (m.has(String(k)) ? m.get(String(k)) : null),
        setItem: (k, v) => { m.set(String(k), String(v)); },
        removeItem: k => { m.delete(String(k)); },
        clear: () => { m.clear(); },
      };
    };
    for (const prop of ['localStorage', 'sessionStorage']) {
      try {
        void window[prop];
      } catch {
        Object.defineProperty(window, prop, {value: makeMemStorage(), configurable: true});
      }
    }
    try {
      void document.cookie;
    } catch {
      let jar = '';
      Object.defineProperty(document, 'cookie', {
        get: () => jar,
        set: v => { jar = String(v); },
        configurable: true,
      });
    }

    const ASSETS = 'https://play.pokemonshowdown.com';
    const STYLES = ['/style/battle.css?a7', '/style/utilichart.css?a7'];
    const SCRIPTS = [
      '/js/lib/ps-polyfill.js',
      '/config/config.js?a7',
      '/js/lib/jquery-1.11.0.min.js',
      '/js/lib/html-sanitizer-minified.js',
      '/js/battle-sound.js',
      '/js/battledata.js?a7',
      '/data/pokedex-mini.js?a7',
      '/data/pokedex-mini-bw.js?a7',
      '/data/graphics.js?a7',
      '/data/pokedex.js?a7',
      '/data/moves.js?a7',
      '/data/abilities.js?a7',
      '/data/items.js?a7',
      '/data/teambuilder-tables.js?a7',
      '/js/battle-tooltips.js?a7',
      '/js/battle.js?a7',
    ];

    const SPEEDS = {
      slow: {fade: 500, shown: 1000},
      normal: {fade: 300, shown: 1},
      fast: {fade: 50, shown: 1},
      hyperfast: {fade: 40, shown: 1},
    };

    const SCENE_WIDTH = 640;
    const ASSET_TIMEOUT_MILLIS = 4000;
    const RANDBATS_FORMATS = new Set(${JSON.stringify(RANDBATS_FORMATS)});
    const appOrigin = new URL(location.href).origin;
    const externalNodes = [];
    const randbatsData = Object.create(null);
    const randbatsRequested = new Set();

    document.addEventListener('error', event => {
      const image = event.target;
      if (!(image instanceof HTMLImageElement) || image.dataset.arenaRetried) return;
      const sprite = /^(.*\\/sprites\\/[^/]+\\/)([a-z0-9]+)-[^/.]+(\\.[a-z]+)$/.exec(image.src);
      if (!sprite) return;
      image.dataset.arenaRetried = 'true';
      image.src = sprite[1] + sprite[2] + sprite[3];
    }, true);

    const el = {
      stage: document.getElementById('stage'),
      battle: document.getElementById('battle'),
      log: document.getElementById('log'),
      start: document.getElementById('start'),
      status: document.getElementById('status'),
      controls: document.getElementById('controls'),
      toggle: document.getElementById('toggle'),
      turn: document.getElementById('turn'),
      live: document.getElementById('live'),
      speed: document.getElementById('speed'),
      sound: document.getElementById('sound'),
    };

    let battle = null;
    let offline = false;
    let offlineEnded = false;
    let offlineTurn = 0;
    let live = false;
    let muted = true;
    let controlsBound = false;
    let sideLines = {p1: [], p2: []};
    let sidePokemon = {p1: null, p2: null};
    let sideTeam = {p1: null, p2: null};
    let sideInitialItems = {p1: Object.create(null), p2: Object.create(null)};
    let currentSide = 'p1';

    const escLog = str => String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

    const formatIdent = rawIdent => {
      const s = String(rawIdent || '').trim();
      const colon = s.indexOf(':');
      if (colon < 0) return escLog(s);
      const slot = s.slice(0, colon).trim();
      const nick = s.slice(colon + 1).trim();
      return '<tt>' + escLog(slot) + '</tt> ' + escLog(nick);
    };

    const renderOfflineLog = lines => {
      let turn = 0;
      let ended = false;
      const rows = [];
      for (const line of lines) {
        if (!line || line[0] !== '|') continue;
        const parts = line.split('|');
        const cmd = parts[1] || '';
        if (cmd === 'turn') {
          const n = Number(parts[2]);
          if (Number.isInteger(n) && n >= 0) turn = n;
          rows.push('<h2 class="battle-history">Turn ' + escLog(parts[2]) + '</h2>');
        } else if (cmd === 'tier' && parts[2]) {
          rows.push('<div class="battle-history"><strong>' + escLog(parts[2]) + '</strong></div>');
        } else if (cmd === 'player' && parts[2] && parts[3]) {
          rows.push(
            '<div class="battle-history"><tt>' + escLog(parts[2]) + '</tt> <strong>' +
            escLog(parts[3]) + '</strong></div>'
          );
        } else if (cmd === 'poke' && parts[2] && parts[3]) {
          const species = parts[3].split(',')[0].trim();
          rows.push(
            '<div class="battle-history"><em><tt>' + escLog(parts[2]) + '</tt> ' +
            escLog(species) + '</em></div>'
          );
        } else if ((cmd === 'switch' || cmd === 'drag' || cmd === 'replace') && parts[2]) {
          const species = (parts[3] || '').split(',')[0].trim();
          const hp = (parts[4] || '').trim();
          rows.push(
            '<div class="battle-history">' + formatIdent(parts[2]) +
            (species ? ' — <strong>' + escLog(species) + '</strong>' : '') +
            (hp ? ' <em>(' + escLog(hp) + ')</em>' : '') + '</div>'
          );
        } else if (cmd === 'move' && parts[2] && parts[3]) {
          const target = (parts[4] || '').trim();
          rows.push(
            '<div class="battle-history">' + formatIdent(parts[2]) +
            ' used <strong>' + escLog(parts[3]) + '</strong>' +
            (target && target !== parts[2] ? ' on ' + formatIdent(target) : '') + '!</div>'
          );
        } else if ((cmd === '-damage' || cmd === '-heal') && parts[2] && parts[3]) {
          rows.push(
            '<div class="battle-history"><em>(' + formatIdent(parts[2]) + ': ' +
            escLog(parts[3]) + ')</em></div>'
          );
        } else if (cmd === 'faint' && parts[2]) {
          rows.push(
            '<div class="battle-history"><strong>' + formatIdent(parts[2]) +
            ' fainted!</strong></div>'
          );
        } else if (cmd === 'win' && parts[2]) {
          ended = true;
          rows.push(
            '<div class="battle-history"><strong>' + escLog(parts[2]) +
            ' won the battle!</strong></div>'
          );
        } else if (cmd === 'tie') {
          ended = true;
          rows.push('<div class="battle-history"><strong>Tie between players!</strong></div>');
        }
      }
      offlineTurn = turn;
      offlineEnded = ended;
      el.log.innerHTML = rows.length ? '<div class="inner">' + rows.join('') + '</div>' : '';
      el.log.scrollTop = live ? el.log.scrollHeight : 0;
    };

    const readable = line => !line.startsWith('|request|') && !line.startsWith('|ai|');

    const recordInitialItems = (side, list) => {
      if (!Array.isArray(list)) return;
      const items = sideInitialItems[side];
      for (const mon of list) {
        if (!mon || typeof mon !== 'object') continue;
        if (
          typeof mon.ident === 'string' &&
          mon.ident &&
          typeof mon.item === 'string' &&
          mon.item
        ) {
          if (!items[mon.ident]) items[mon.ident] = mon.item;
        }
      }
    };

    const ownPokemon = (requested, side) => {
      const pokemon = {...requested};
      const ident = typeof pokemon.ident === 'string' ? pokemon.ident : '';
      const name = ident.slice(ident.indexOf(':') + 1).trim();
      if (
        battle &&
        typeof battle.parseDetails === 'function' &&
        typeof pokemon.details === 'string'
      ) {
        battle.parseDetails(name, ident, pokemon.details, pokemon);
      }
      if (
        battle &&
        typeof battle.parseHealth === 'function' &&
        typeof pokemon.condition === 'string'
      ) {
        battle.parseHealth(pokemon.condition, pokemon);
      }
      const remembered = side && ident ? sideInitialItems[side][ident] : '';
      pokemon.initialItem = pokemon.item || remembered || '';
      return pokemon;
    };

    const applyTeam = () => {
      if (!battle) return;
      sideTeam = {
        p1: Array.isArray(sidePokemon.p1)
          ? sidePokemon.p1.map(mon => ownPokemon(mon, 'p1'))
          : null,
        p2: Array.isArray(sidePokemon.p2)
          ? sidePokemon.p2.map(mon => ownPokemon(mon, 'p2'))
          : null,
      };
      battle.myPokemon = sideTeam[currentSide] ? sideTeam[currentSide].slice() : null;
    };

    const notifyApp = msg => {
      if (window.parent !== window) {
        window.parent.postMessage(msg, appOrigin);
      }
    };

    const normalizeRandbatsFormat = (rawFormat, gameType) => {
      if (!window.toID) return '';
      let format = window.toID(rawFormat);
      if (!format || !format.includes('random')) return '';
      const gen = Number(format.charAt(3));
      const champions = format.includes('champions');
      if (gameType && !['singles', 'doubles'].includes(gameType)) {
        format = 'gen' + gen + (champions ? 'champions' : '') + 'randomdoublesbattle';
      } else if (format.includes('monotype') || format.includes('unrated')) {
        format = 'gen' + gen + (champions ? 'champions' : '') + 'randombattle';
      } else if (format.endsWith('blitz')) {
        format = format.slice(0, -5);
      }
      return format;
    };

    const requestRandbatsData = format => {
      if (!format || !RANDBATS_FORMATS.has(format)) return;
      if (randbatsData[format] || randbatsRequested.has(format)) return;
      randbatsRequested.add(format);
      notifyApp({type: 'randbats', format});
    };

    const requestRandbatsFromLines = lines => {
      if (!Array.isArray(lines) || lines.length === 0) return;
      let tier = '';
      let gameType = '';
      for (const line of lines) {
        if (line.startsWith('|tier|')) {
          tier = line.slice(6).trim();
        } else if (line.startsWith('|gametype|')) {
          gameType = line.slice(10).trim();
        } else if (line === '|start' || line.startsWith('|turn|')) {
          break;
        }
      }
      if (tier) requestRandbatsData(normalizeRandbatsFormat(tier, gameType));
    };

    const indexRandbatsData = json => {
      const data = Object.create(null);
      for (const name in json) {
        if (!Object.prototype.hasOwnProperty.call(json, name)) continue;
        const pokemon = json[name];
        // Zoroark has an actual level, but Illusion Level Mod makes the server lie about its level
        // until revealed; bucket it under 0 for lookup and pass clientPokemon.level for stats.
        const bucketLevel = name.startsWith('Zoroark') ? 0 : pokemon.level;
        if (!data[bucketLevel]) data[bucketLevel] = Object.create(null);
        // Dex.forGen is unnecessary here because we only need forme/battleOnly identity.
        const species = window.Dex.species.get(name);
        const id = window.toID(species.forme === 'Gmax'
          ? species.baseSpecies
          : species.battleOnly || species.name);
        if (!data[bucketLevel][id]) data[bucketLevel][id] = [];
        data[bucketLevel][id].push(Object.assign({name}, pokemon));
      }
      return data;
    };

    const tr = num => num >>> 0;

    const calcRandbatsStat = (ctx, stat, base, iv, ev, level) => {
      if (ctx.gen < 3) iv = Math.floor(iv / 2) * 2;
      if (stat === 'hp') {
        if (ctx.champions) {
          return tr((2 * base + 31 + Math.max(2 * ev - 1, 0)) * level / 100) + level + 10;
        }
        const val = base === 1
          ? base
          : tr(tr(2 * base + iv + tr(ev / 4) + 100) * level / 100 + 10);
        return ctx.letsgo ? val + 20 : val;
      }
      if (ctx.champions) return tr((2 * base + 31 + Math.max(2 * ev - 1, 0)) * level / 100) + 5;
      const val = tr(tr(2 * base + iv + tr(ev / 4)) * level / 100 + 5);
      return ctx.letsgo ? tr(val * 102 / 100) + 20 : val;
    };

    const hasHiddenPower = moves => {
      for (const move in moves) {
        if (move.startsWith('Hidden Power')) return true;
      }
      return false;
    };

    const filterRandbatsRoles = (roles, clientPokemon) => {
      const all = Object.entries(roles);
      if (!clientPokemon) return all;
      const possible = [];
      const moveTrack = Array.isArray(clientPokemon.moveTrack) ? clientPokemon.moveTrack : [];
      outer: for (const role of all) {
        if (
          clientPokemon.terastallized &&
          role[1].teraTypes &&
          !role[1].teraTypes[clientPokemon.terastallized]
        ) continue;
        for (const moveslot of moveTrack) {
          if (
            !role[1].moves[moveslot[0]] &&
            (moveslot[0] !== 'Hidden Power' || !hasHiddenPower(role[1].moves))
          ) {
            continue outer;
          }
        }
        possible.push(role);
      }
      return possible;
    };

    const displayRandbatsOptions = (stats, multi) => {
      const buf = [];
      for (const key in stats) {
        if (stats[key] === 0 || (multi && key === 'Ally Switch')) continue;
        buf.push(
          escLog(key) +
          (stats[key] >= 1 ? '' : ' <small>(' + Math.round(stats[key] * 100) + '%)</small>')
        );
      }
      return buf.join(', ');
    };

    const displayRandbatsStats = (ctx, species, data, level, noHP) => {
      const stats = Object.create(null);
      for (const stat in species.baseStats) {
        stats[stat] = calcRandbatsStat(
          ctx,
          stat,
          species.baseStats[stat],
          'ivs' in data && stat in data.ivs ? data.ivs[stat] : (ctx.gen < 3 ? 30 : 31),
          'evs' in data && stat in data.evs
            ? data.evs[stat]
            : (ctx.gen < 3 ? 255 : ctx.letsgo ? 0 : ctx.champions ? 11 : 85),
          level
        );
      }
      let buf = '<p>';
      for (const statName of window.Dex.statNamesExceptHP) {
        if (ctx.gen === 1 && statName === 'spd') continue;
        const known = ctx.gen === 1 || (ctx.gen === 2 && noHP) ||
          ('ivs' in data && statName in data.ivs) || ('evs' in data && statName in data.evs);
        const statLabel = ctx.gen === 1 && statName === 'spa' ? 'spc' : statName;
        buf += statName === 'atk' ? '<small>' : '<small> / ';
        buf += '' + window.BattleTextParser.statShortName(statLabel) + '&nbsp;</small>';
        const italic = !known && (statName === 'atk' || statName === 'spe');
        buf += (italic ? '<i>' : '') + stats[statName] + (italic ? '</i>' : '');
      }
      buf += '</p>';
      return buf;
    };

    const displayRandbatsSet = (ctx, species, data, level, name, clientPokemon) => {
      const noHP = !(data.moves && hasHiddenPower(data.moves));
      let buf = '<div class="randbats-tooltip">';
      if (name) buf += '<p><b>' + escLog(name) + '</b></p>';
      const multi = !['singles', 'doubles'].includes(ctx.gameType);
      if (data.roles) {
        const roles = filterRandbatsRoles(data.roles, clientPokemon);
        if (!roles.length) return '';
        for (let i = 0; i < roles.length; i++) {
          const role = roles[i];
          buf += i === 0 ? '<div>' : '<div class="randbats-role">';
          buf += '<p><span class="randbats-role-name">' + escLog(role[0]) + '</span> ' +
            '<small>(' + Math.round(role[1].weight * 100) + '%)</small></p>';
          if (ctx.gen >= 3 && !ctx.letsgo) {
            buf += '<p><small>Abilities:</small> ' +
              displayRandbatsOptions(role[1].abilities) + '</p>';
          }
          if (ctx.gen >= 2 && !(ctx.letsgo && !role[1].items)) {
            buf += '<p><small>Items:</small> ' +
              (role[1].items ? displayRandbatsOptions(role[1].items) : '(No Item)') + '</p>';
          }
          if (ctx.gen === 9 && 'teraTypes' in role[1]) {
            buf += '<p><small>Tera Types:</small> ' +
              displayRandbatsOptions(role[1].teraTypes) + '</p>';
          }
          buf += '<p><small>Moves:</small> ' +
            displayRandbatsOptions(role[1].moves, multi) + '</p>';
          buf += displayRandbatsStats(ctx, species, role[1], level, noHP) + '</div>';
        }
      } else {
        if (ctx.gen >= 3 && !ctx.letsgo) {
          buf += '<p><small>Abilities:</small> ' + displayRandbatsOptions(data.abilities) + '</p>';
        }
        if (ctx.gen >= 2 && !(ctx.letsgo && !data.items)) {
          buf += '<p><small>Items:</small> ' +
            (data.items ? displayRandbatsOptions(data.items) : '(No Item)') + '</p>';
        }
        buf += '<p><small>Moves:</small> ' + displayRandbatsOptions(data.moves, multi) + '</p>';
        buf += displayRandbatsStats(ctx, species, data, level, noHP);
      }
      buf += '</div>';
      return buf;
    };

    const applyNature = (val, stat, nature) => {
      if (!nature) return val;
      if (nature.plus === stat) return tr((((val * 110) >>> 0) % 65536) / 100);
      if (nature.minus === stat) return tr((((val * 90) >>> 0) % 65536) / 100);
      return val;
    };

    const calcFormeStats = (battleInstance, formeName, entry, level) => {
      if (!entry || !entry.evs || !window.Dex) return entry && entry.stats;
      const dex = battleInstance && battleInstance.dex ? battleInstance.dex : window.Dex;
      if (!dex || !dex.species) return entry.stats;
      const species = dex.species.get(formeName);
      if (!species || !species.exists || !species.baseStats) return entry.stats;
      const rawFormat = window.toID ? window.toID(battleInstance && battleInstance.tier) : '';
      const gen = (battleInstance && battleInstance.gen) || Number(rawFormat.charAt(3)) || 9;
      const champions = rawFormat.includes('champions');
      const letsgo = rawFormat.includes('letsgo');
      const ctx = {gen, letsgo, champions};
      const defaultIv = gen < 3 ? 30 : 31;
      const defaultEv = gen < 3 ? 252 : 0;
      const natureKey = gen >= 3 && entry.nature
        ? entry.nature.charAt(0).toUpperCase() + entry.nature.slice(1).toLowerCase()
        : '';
      const nature = natureKey && window.BattleNatures
        ? window.BattleNatures[natureKey] || null
        : null;
      const out = {};
      for (const stat of ['atk', 'def', 'spa', 'spd', 'spe']) {
        const iv = champions
          ? 31
          : (entry.ivs && entry.ivs[stat] !== undefined ? entry.ivs[stat] : defaultIv);
        const ev = entry.evs[stat] !== undefined ? entry.evs[stat] : defaultEv;
        const baseVal = calcRandbatsStat(ctx, stat, species.baseStats[stat], iv, ev, level);
        out[stat] = gen >= 3 ? applyNature(baseVal, stat, nature) : baseVal;
      }
      return out;
    };

    const findSideTeamEntry = (battleInstance, clientPokemon, sideid) => {
      const list = sideTeam[sideid];
      if (!Array.isArray(list) || list.length === 0 || !clientPokemon) return null;
      if (clientPokemon.ident && clientPokemon.details) {
        for (const entry of list) {
          if (entry.ident === clientPokemon.ident && entry.details === clientPokemon.details) {
            return entry;
          }
        }
      }
      if (clientPokemon.ident) {
        for (const entry of list) {
          if (entry.ident === clientPokemon.ident) return entry;
        }
      }
      if (clientPokemon.details) {
        for (const entry of list) {
          if (entry.details === clientPokemon.details) return entry;
        }
      }
      const toId = window.toID;
      if (toId && clientPokemon.speciesForme) {
        const targetId = toId(clientPokemon.speciesForme);
        for (const entry of list) {
          if (entry.speciesForme && toId(entry.speciesForme) === targetId) return entry;
        }
        const dex = battleInstance && battleInstance.dex ? battleInstance.dex : window.Dex;
        if (dex && dex.species) {
          const targetBase = toId(dex.species.get(clientPokemon.speciesForme).baseSpecies);
          if (targetBase) {
            for (const entry of list) {
              if (!entry.speciesForme) continue;
              const entryBase = toId(dex.species.get(entry.speciesForme).baseSpecies);
              if (entryBase === targetBase) return entry;
            }
          }
        }
      }
      return null;
    };

    const buildTurnServerPokemon = (battleInstance, clientPokemon, entry) => {
      const resolved = {...entry};
      const dex = battleInstance && battleInstance.dex ? battleInstance.dex : window.Dex;
      const curForme =
        (clientPokemon.volatiles && clientPokemon.volatiles.formechange)
          ? clientPokemon.volatiles.formechange[1]
          : (clientPokemon.speciesForme || entry.speciesForme || '');
      if (curForme) resolved.speciesForme = curForme;

      const knownMax = typeof entry.maxhp === 'number' && entry.maxhp > 0 ? entry.maxhp : 0;
      const hasRealHp = Boolean(
        clientPokemon.ident &&
        clientPokemon.maxhp &&
        clientPokemon.maxhp !== 100 &&
        clientPokemon.maxhp !== 48
      );
      if (clientPokemon.fainted) {
        resolved.hp = 0;
        resolved.maxhp = hasRealHp ? clientPokemon.maxhp : (knownMax || clientPokemon.maxhp || 100);
        resolved.fainted = true;
      } else if (hasRealHp) {
        resolved.hp = clientPokemon.hp;
        resolved.maxhp = clientPokemon.maxhp;
        resolved.fainted = false;
      } else if (knownMax) {
        if (!clientPokemon.ident || !clientPokemon.maxhp) {
          resolved.hp = knownMax;
        } else {
          const curHp = typeof clientPokemon.hp === 'number'
            ? clientPokemon.hp
            : clientPokemon.maxhp;
          resolved.hp = Math.round((curHp * knownMax) / clientPokemon.maxhp);
        }
        resolved.maxhp = knownMax;
        resolved.fainted = false;
      }
      resolved.status = clientPokemon.status || '';
      resolved.terastallized = clientPokemon.terastallized || '';
      if (clientPokemon.terastallized) {
        resolved.teraType = clientPokemon.terastallized;
      }

      if (clientPokemon.item) {
        resolved.item = clientPokemon.item;
      } else if (clientPokemon.prevItem) {
        resolved.item = '';
      } else {
        resolved.item = entry.initialItem || entry.item || '';
      }

      const baseAbility = entry.baseAbility || entry.ability || '';
      resolved.baseAbility = baseAbility;
      let ability = clientPokemon.ability || '';
      if (
        !ability &&
        curForme &&
        entry.speciesForme &&
        window.toID &&
        window.toID(curForme) !== window.toID(entry.speciesForme) &&
        dex &&
        dex.species
      ) {
        const formeSpecies = dex.species.get(curForme);
        if (formeSpecies && formeSpecies.abilities) {
          const vals = Object.values(formeSpecies.abilities);
          if (vals.length === 1 && vals[0]) ability = vals[0];
        }
      }
      resolved.ability = ability || baseAbility;

      if (
        curForme &&
        entry.speciesForme &&
        entry.evs &&
        window.toID &&
        window.toID(curForme) !== window.toID(entry.speciesForme)
      ) {
        resolved.stats = calcFormeStats(
          battleInstance,
          curForme,
          entry,
          clientPokemon.level || entry.level || 100
        );
      }
      return resolved;
    };

    const renderActiveMoveList = (tooltips, serverPokemon, moveTrack) => {
      const dex = tooltips.battle && tooltips.battle.dex ? tooltips.battle.dex : window.Dex;
      const matched = new Set();
      let buf = '<p class="tooltip-section">';
      for (const moveid of serverPokemon.moves) {
        const move = dex && dex.moves ? dex.moves.get(moveid) : null;
        const moveName = move && move.name ? move.name : String(moveid);
        let line = '&#8226; ' + escLog(moveName);
        if (Array.isArray(moveTrack)) {
          for (let i = 0; i < moveTrack.length; i++) {
            const row = moveTrack[i];
            if (!row) continue;
            const isHiddenPowerMatch =
              moveName.startsWith('Hidden Power ') && row[0] === 'Hidden Power';
            if (row[0] === moveName || isHiddenPowerMatch) {
              matched.add(i);
              if (typeof tooltips.getPPUseText === 'function') {
                line = tooltips.getPPUseText([moveName, row[1]], true);
              }
              break;
            }
          }
        }
        buf += line + '<br />';
      }
      if (Array.isArray(moveTrack)) {
        for (let i = 0; i < moveTrack.length; i++) {
          if (matched.has(i) || !moveTrack[i]) continue;
          if (typeof tooltips.getPPUseText === 'function') {
            buf += tooltips.getPPUseText(moveTrack[i]) + '<br />';
          } else {
            buf += '&#8226; ' + escLog(moveTrack[i][0]) + '<br />';
          }
        }
      }
      buf += '</p>';
      return buf;
    };

    // Enhances Showdown's tooltips in two ways:
    // 1. For the currently watched side (battle.mySide), supplies turn-consistent serverPokemon
    //    on both active and sidebar/bench Pokemon regardless of battle.atQueueEnd, and renders
    //    all 4 moves on active Pokemon (Showdown hides active moves assuming move buttons exist).
    // 2. For the opponent's side in Random Battles, appends possible roles ported from
    //    pkmn/randbats/extension/index.js using arena-bundled stats JSON pinned to @pkmn/sim.
    const installViewerTooltips = () => {
      const proto = window.BattleTooltips && window.BattleTooltips.prototype;
      if (!proto || typeof proto.showPokemonTooltip !== 'function') return;
      const originalTooltip = proto.showPokemonTooltip;
      proto.showPokemonTooltip = function (clientPokemon, serverPokemon, isActive, illusionIndex) {
        const isOwnSide = Boolean(
          clientPokemon &&
          clientPokemon.side &&
          this.battle &&
          clientPokemon.side === this.battle.mySide
        );
        let resolvedServer = null;
        let fromSideTeam = false;
        if (isOwnSide) {
          const entry = findSideTeamEntry(this.battle, clientPokemon, clientPokemon.side.sideid);
          if (entry) {
            resolvedServer = buildTurnServerPokemon(this.battle, clientPokemon, entry);
            fromSideTeam = true;
          } else if (serverPokemon && this.battle.atQueueEnd) {
            resolvedServer = serverPokemon;
          }
        } else if ((!clientPokemon || !clientPokemon.side) && serverPokemon) {
          resolvedServer = serverPokemon;
        }

        const renderActiveMoves = Boolean(
          isActive &&
          clientPokemon &&
          resolvedServer &&
          Array.isArray(resolvedServer.moves) &&
          resolvedServer.moves.length > 0 &&
          !(clientPokemon.volatiles && clientPokemon.volatiles.transform)
        );
        const savedMoveTrack = renderActiveMoves ? clientPokemon.moveTrack : null;
        const hadQueueEnd = this.battle ? this.battle.atQueueEnd : false;
        let original;
        try {
          if (fromSideTeam && this.battle) this.battle.atQueueEnd = true;
          if (renderActiveMoves) clientPokemon.moveTrack = [];
          original = originalTooltip.call(
            this,
            clientPokemon,
            resolvedServer,
            isActive,
            illusionIndex
          );
        } finally {
          if (fromSideTeam && this.battle) this.battle.atQueueEnd = hadQueueEnd;
          if (renderActiveMoves) clientPokemon.moveTrack = savedMoveTrack;
        }

        if (renderActiveMoves) {
          original += renderActiveMoveList(this, resolvedServer, savedMoveTrack);
        }

        // Only append randbats role hints on the opponent's side; the watched side already has
        // its exact stats, item, ability, Tera type, and moves.
        if (!clientPokemon || isOwnSide || resolvedServer) return original;

        try {
          const rawFormat = window.toID(this.battle && this.battle.tier);
          if (!rawFormat || !rawFormat.includes('random')) return original;

          const gameType = this.battle.gameType;
          const format = normalizeRandbatsFormat(rawFormat, gameType);
          if (!randbatsData[format]) {
            requestRandbatsData(format);
            return original;
          }

          const gen = Number(rawFormat.charAt(3));
          if (!Number.isInteger(gen) || gen < 1 || gen > 9) return original;
          const ctx = {
            gen,
            gameType,
            letsgo: rawFormat.includes('letsgo'),
            champions: rawFormat.includes('champions'),
          };

          const species = window.Dex.forGen(gen).species.get(
            clientPokemon.volatiles && clientPokemon.volatiles.formechange
              ? clientPokemon.volatiles.formechange[1]
              : clientPokemon.speciesForme
          );
          if (!species) return original;

          const byLevel = randbatsData[format][
            species.baseSpecies === 'Zoroark' ? 0 : clientPokemon.level
          ];
          if (!byLevel) return original;

          let id = window.toID(species.forme === 'Gmax'
            ? species.baseSpecies
            : species.battleOnly || species.name);
          let forme = clientPokemon.speciesForme;
          if (!byLevel[id]) {
            id = window.toID(species.baseSpecies);
            forme = species.baseSpecies;
          }

          let sets = byLevel[id];
          if (!sets) return original;
          if (id === 'greninja' && 'greninjabond' in byLevel) {
            sets = sets.concat(byLevel.greninjabond);
          }

          if (sets.length === 1) {
            return original + displayRandbatsSet(
              ctx, species, sets[0], clientPokemon.level, undefined, clientPokemon
            );
          }
          if (window.toID(forme) !== id) {
            const match = [];
            for (const set of sets) {
              if (set.name === forme) {
                match.push(displayRandbatsSet(
                  ctx, species, set, clientPokemon.level, undefined, clientPokemon
                ));
              }
            }
            if (match.length === 1) return original + match[0];
          }
          let buf = original;
          for (const set of sets) {
            buf += displayRandbatsSet(
              ctx, species, set, clientPokemon.level, set.name, clientPokemon
            );
          }
          return buf;
        } catch {
          return original;
        }
      };
    };

    const showStatus = text => {
      el.status.textContent = text;
      el.status.hidden = text === '';
    };

    const applyTheme = dark => {
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
      document.documentElement.classList.toggle('dark', dark);
    };

    const fitScene = () => {
      if (!el.stage.clientWidth) return;
      el.stage.style.setProperty('--scene-scale', String(el.stage.clientWidth / SCENE_WIDTH));
    };

    const loadStyle = stylePath => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = ASSETS + stylePath;
      externalNodes.push(link);
      const styleAnchor = document.getElementById('viewer-style');
      document.head.insertBefore(link, styleAnchor);
    };

    const loadScript = scriptPath => new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = ASSETS + scriptPath;
      script.async = false;
      externalNodes.push(script);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        script.remove();
        reject(new Error('Timed out loading ' + scriptPath));
      }, ASSET_TIMEOUT_MILLIS);
      script.onload = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      script.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        script.remove();
        reject(new Error('Could not load ' + scriptPath));
      };
      document.head.appendChild(script);
    });

    const clearExternalNodes = () => {
      while (externalNodes.length > 0) {
        const node = externalNodes.pop();
        if (node && node.parentNode) node.parentNode.removeChild(node);
      }
    };

    const isPlaying = () =>
      Boolean(battle && !battle.paused && !(battle.ended && battle.atQueueEnd));

    const applySpeed = () => {
      if (!battle) return;
      const s = SPEEDS[el.speed.value] || SPEEDS.normal;
      battle.messageFadeTime = s.fade;
      battle.messageShownTime = s.shown;
      battle.scene.updateAcceleration();
    };

    const applySound = () => {
      try {
        if (window.BattleSound) window.BattleSound.setMute(muted);
      } catch {}
      if (battle) battle.setMute(muted);
      el.sound.setAttribute('aria-pressed', String(!muted));
      el.sound.title = muted ? 'Sound is off' : 'Sound is on';
    };

    const describeTurn = () => {
      if (offline) {
        if (sideLines.p1.length === 0 && sideLines.p2.length === 0) return '';
        if (offlineEnded && !live) return 'Finished';
        if (offlineTurn > 0) return 'Turn ' + offlineTurn;
        return live ? 'Starting' : 'Start';
      }
      if (!battle) return '';
      if (battle.ended && battle.atQueueEnd) return 'Finished';
      if (battle.turn > 0) return 'Turn ' + battle.turn;
      if (live) return 'Starting';
      return battle.stepQueue.some(line => line.startsWith('|teampreview'))
        ? 'Team preview'
        : 'Start';
    };

    const playbackState = () => {
      if (offline) {
        if (sideLines.p1.length === 0 && sideLines.p2.length === 0) return 'waiting';
        if (offlineEnded && !live) return 'finished';
        return 'watching';
      }
      if (!battle) return 'waiting';
      if (battle.ended && battle.atQueueEnd) return 'finished';
      return battle.started ? 'watching' : 'waiting';
    };

    const render = () => {
      if (offline) {
        el.turn.textContent = describeTurn();
        el.live.hidden = !live;
        el.live.dataset.following = 'true';
        el.start.hidden = true;
        notifyApp({type: 'playback', state: playbackState(), turn: offlineTurn});
        return;
      }
      if (!battle) return;
      const playing = isPlaying();
      el.toggle.dataset.playing = String(playing);
      el.toggle.title = playing ? 'Pause' : 'Play';
      el.toggle.setAttribute('aria-label', playing ? 'Pause' : 'Play');
      el.turn.textContent = describeTurn();
      el.live.hidden = !live;
      el.live.dataset.following = String(!battle.paused && battle.seeking === null);
      if (battle.started) el.start.hidden = true;
      notifyApp({type: 'playback', state: playbackState(), turn: battle.turn});
    };

    const play = () => {
      if (!battle) return;
      if (battle.ended && battle.atQueueEnd) {
        battle.reset();
        applyTeam();
      }
      battle.play();
    };

    const actions = {
      start: () => {
        if (!battle) return;
        battle.reset();
        applyTeam();
      },
      previous: () => {
        if (!battle) return;
        battle.seekBy(-1);
        applyTeam();
      },
      next: () => {
        if (!battle) return;
        battle.seekBy(1);
        applyTeam();
      },
      end: () => {
        if (!battle) return;
        battle.seekTurn(Infinity);
        applyTeam();
        if (live && battle.paused && !(battle.ended && battle.atQueueEnd)) battle.play();
      },
      toggle: () => (isPlaying() ? battle.pause() : play()),
      switch: () => {
        if (offline) {
          if (sideLines.p1.length === 0 && sideLines.p2.length === 0) return;
          currentSide = currentSide === 'p2' ? 'p1' : 'p2';
          renderOfflineLog(sideLines[currentSide]);
          return;
        }
        if (!battle) return;
        currentSide = currentSide === 'p2' ? 'p1' : 'p2';
        battle.stepQueue = sideLines[currentSide].slice();
        if (!battle.started) {
          battle.setViewpoint(currentSide);
          applyTeam();
          return;
        }
        const turn = battle.ended && battle.atQueueEnd ? Infinity : battle.turn;
        const wasPaused = battle.paused;
        battle.reset();
        battle.setViewpoint(currentSide);
        battle.seekTurn(turn);
        applyTeam();
        if (!wasPaused && !(battle.ended && battle.atQueueEnd)) battle.play();
      },
      sound: () => {
        muted = !muted;
        applySound();
      },
    };

    const bindControlEvents = () => {
      if (controlsBound) return;
      controlsBound = true;
      el.controls.addEventListener('click', event => {
        const btn = event.target instanceof Element ? event.target.closest('button') : null;
        const act = btn ? actions[btn.dataset.action] : undefined;
        if (!act) return;
        act();
        render();
      });
      el.speed.addEventListener('change', () => {
        applySpeed();
        notifyApp({type: 'speed', speed: el.speed.value});
      });
      el.start.addEventListener('click', () => {
        play();
        render();
      });
    };

    const enableControls = () => {
      for (const control of el.controls.querySelectorAll('button, select')) {
        control.disabled = false;
      }
      bindControlEvents();
    };

    const enableOfflineControls = () => {
      for (const control of el.controls.querySelectorAll('button, select')) {
        control.disabled = control.getAttribute('data-action') !== 'switch';
      }
      bindControlEvents();
    };

    const isLines = val => Array.isArray(val) && val.every(x => typeof x === 'string');

    const SPLIT_LINE_RE = /^\\|split\\|p([1234])\\n(.*)\\n(.*)|.+/gm;

    const splitPerspectives = rawLines => {
      if (!rawLines || rawLines.length === 0) return {p1: [], p2: []};
      const p1 = [];
      const p2 = [];
      for (const m of rawLines.join('\\n').matchAll(SPLIT_LINE_RE)) {
        const player = m[1] ? parseInt(m[1], 10) : 0;
        if (player) {
          const p1Line = player === 1 ? m[2] : m[3];
          const p2Line = player === 2 ? m[2] : m[3];
          if (p1Line) p1.push(p1Line);
          if (p2Line) p2.push(p2Line);
        } else {
          p1.push(m[0]);
          p2.push(m[0]);
        }
      }
      return {p1, p2};
    };

    const resolveSides = msg => {
      const hasP1 = isLines(msg.p1Lines);
      const hasP2 = isLines(msg.p2Lines);
      const fallback = (!hasP1 || !hasP2) && isLines(msg.lines)
        ? splitPerspectives(msg.lines)
        : {p1: [], p2: []};
      return {
        p1: (hasP1 ? msg.p1Lines : fallback.p1).filter(readable),
        p2: (hasP2 ? msg.p2Lines : fallback.p2).filter(readable),
      };
    };

    const loadBattle = msg => {
      if (battle) {
        battle.destroy();
        el.battle.innerHTML = '';
        el.log.innerHTML = '';
      }
      live = Boolean(msg.live);
      currentSide = msg.side === 'p2' ? 'p2' : 'p1';
      sideLines = resolveSides(msg);
      if (sideLines.p1.length === 0 && sideLines.p2.length === 0) {
        battle = null;
        offlineTurn = 0;
        offlineEnded = false;
        delete document.documentElement.dataset.hasLog;
        el.log.innerHTML = '';
        el.start.hidden = true;
        for (const control of el.controls.querySelectorAll('button, select')) {
          control.disabled = true;
        }
        el.turn.textContent = '';
        el.live.hidden = true;
        showStatus('Waiting for battle…');
        if (offline) document.body.dataset.settled = 'true';
        notifyApp({type: 'playback', state: 'waiting'});
        return;
      }
      if (offline) {
        document.documentElement.dataset.hasLog = 'true';
        renderOfflineLog(sideLines[currentSide]);
        enableOfflineControls();
        showStatus('Battle viewer offline — showing battle log.');
        document.body.dataset.settled = 'true';
        render();
        return;
      }
      sideInitialItems = {p1: Object.create(null), p2: Object.create(null)};
      sidePokemon = {
        p1: Array.isArray(msg.p1Pokemon)
          ? msg.p1Pokemon
          : (currentSide === 'p1' && Array.isArray(msg.pokemon) ? msg.pokemon : null),
        p2: Array.isArray(msg.p2Pokemon)
          ? msg.p2Pokemon
          : (currentSide === 'p2' && Array.isArray(msg.pokemon) ? msg.pokemon : null),
      };
      recordInitialItems('p1', sidePokemon.p1);
      recordInitialItems('p2', sidePokemon.p2);
      let hash = 0;
      for (const line of sideLines.p1) {
        for (let i = 0; i < line.length; i++) {
          hash = ((hash << 5) - hash + line.charCodeAt(i)) | 0;
        }
      }
      const battleId = 'battle-' + ((Math.abs(hash) % 999999) + 1);
      window.BattleSound.setMute(muted);
      battle = new window.Battle({
        id: battleId,
        $frame: window.$(el.battle),
        $logFrame: window.$(el.log),
        log: sideLines[currentSide].slice(),
        paused: !live,
      });
      requestRandbatsFromLines(sideLines[currentSide]);
      battle.subscribe(render);
      if (currentSide === 'p2') battle.setViewpoint('p2');
      applyTeam();
      applySound();
      applySpeed();
      enableControls();
      showStatus('');
      el.start.hidden = live;
      if (live && msg.seekEnd !== false) actions.end();
      render();
    };

    const onMessage = event => {
      if (event.source !== window.parent || event.origin !== appOrigin) return;
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'load' && (isLines(msg.lines) || isLines(msg.p1Lines))) {
        loadBattle(msg);
      } else if (msg.type === 'append' && (battle || offline) && live) {
        const added = resolveSides(msg);
        const addP1 = added.p1;
        const addP2 = added.p2;
        sideLines.p1.push(...addP1);
        sideLines.p2.push(...addP2);
        if (Array.isArray(msg.p1Pokemon)) {
          sidePokemon.p1 = msg.p1Pokemon;
          recordInitialItems('p1', sidePokemon.p1);
        }
        if (Array.isArray(msg.p2Pokemon)) {
          sidePokemon.p2 = msg.p2Pokemon;
          recordInitialItems('p2', sidePokemon.p2);
        }
        if (offline) {
          renderOfflineLog(sideLines[currentSide]);
          if (sideLines[currentSide].length > 0) {
            document.documentElement.dataset.hasLog = 'true';
            enableOfflineControls();
            showStatus('Battle viewer offline — showing battle log.');
          }
          render();
          return;
        }
        applyTeam();
        const toAdd = currentSide === 'p2' ? addP2 : addP1;
        requestRandbatsFromLines(toAdd);
        toAdd.forEach(line => battle.add(line));
        render();
      } else if (msg.type === 'end' && (battle || offline)) {
        live = false;
        render();
      } else if (msg.type === 'theme' && typeof msg.dark === 'boolean') {
        applyTheme(msg.dark);
        if (offline) {
          setTimeout(() => {
            document.body.dataset.settled = 'true';
          }, 0);
        }
      } else if (msg.type === 'speed' && Object.hasOwn(SPEEDS, msg.speed)) {
        el.speed.value = msg.speed;
        applySpeed();
      } else if (msg.type === 'team' && battle) {
        if (Array.isArray(msg.p1Pokemon)) {
          sidePokemon.p1 = msg.p1Pokemon;
          recordInitialItems('p1', sidePokemon.p1);
        }
        if (Array.isArray(msg.p2Pokemon)) {
          sidePokemon.p2 = msg.p2Pokemon;
          recordInitialItems('p2', sidePokemon.p2);
        }
        if (Array.isArray(msg.pokemon)) {
          sidePokemon[currentSide] = msg.pokemon;
          recordInitialItems(currentSide, sidePokemon[currentSide]);
        }
        applyTeam();
      } else if (
        msg.type === 'seek' &&
        battle &&
        typeof msg.turn === 'number' &&
        Number.isFinite(msg.turn)
      ) {
        const target = Math.max(0, Math.floor(msg.turn));
        if (target === 0) {
          battle.reset();
        } else {
          battle.seekTurn(target);
        }
        applyTeam();
        render();
      } else if (msg.type === 'seekEnd' && (battle || offline)) {
        if (offline) {
          el.log.scrollTop = el.log.scrollHeight;
        } else {
          actions.end();
        }
        render();
      } else if (
        msg.type === 'randbats' &&
        typeof msg.format === 'string' &&
        RANDBATS_FORMATS.has(msg.format) &&
        msg.data &&
        typeof msg.data === 'object'
      ) {
        randbatsRequested.delete(msg.format);
        if (window.Dex && window.toID) {
          randbatsData[msg.format] = indexRandbatsData(msg.data);
        }
      } else if (
        msg.type === 'randbats-error' &&
        typeof msg.format === 'string'
      ) {
        randbatsRequested.delete(msg.format);
      }
    };

    const boot = async () => {
      window.exports = window;
      applyTheme(window.matchMedia('(prefers-color-scheme: dark)').matches);
      STYLES.forEach(loadStyle);
      new ResizeObserver(fitScene).observe(el.stage);
      fitScene();
      window.addEventListener('message', onMessage);

      const enterOfflineMode = () => {
        clearExternalNodes();
        offline = true;
        document.documentElement.dataset.offline = 'true';
        el.status.dataset.offline = 'true';
        showStatus('Battle viewer offline (play.pokemonshowdown.com unreachable).');
        notifyApp({type: 'ready'});
        setTimeout(() => {
          document.body.dataset.settled = 'true';
        }, 50);
      };

      try {
        await Promise.all(SCRIPTS.map(loadScript));
      } catch {
        enterOfflineMode();
        return;
      }
      if (typeof window.Battle !== 'function' || typeof window.$ !== 'function') {
        enterOfflineMode();
        return;
      }
      if (window.Dex) {
        window.Dex.resourcePrefix = ASSETS + '/';
        window.Dex.fxPrefix = ASSETS + '/fx/';
      }
      if (window.BattleEffects) {
        for (const fx of Object.values(window.BattleEffects)) {
          if (fx && typeof fx.url === 'string' && fx.url.startsWith('//')) {
            fx.url = 'https:' + fx.url;
          }
        }
      }
      if (window.BattleScene && window.BattleScene.prototype) {
        window.BattleScene.prototype.preloadEffects = () => {};
      }
      installViewerTooltips();

      showStatus('Waiting for battle…');
      notifyApp({type: 'ready'});
    };

    void boot();
  })();
`;

const VIEWER_SCRIPT_HASH =
  `'sha256-${crypto.createHash('sha256').update(VIEWER_SCRIPT, 'utf8').digest('base64')}'`;

// Delivered via `<meta>` so every build pins the exact inline `VIEWER_SCRIPT` digest without
// coupling `config/nginx.conf` reloads to viewer edits or tripping WebKit's opaque-origin `'self'`
// block inside `sandbox="allow-scripts"`. Frame-level directives (`sandbox`, `frame-ancestors`)
// live in `config/nginx.conf` because browsers reject them in `<meta>`.
export const META_CSP = [
  "default-src 'none'",
  `script-src ${VIEWER_SCRIPT_HASH} ${util.SHOWDOWN_ORIGIN}`,
  `style-src 'unsafe-inline' ${util.SHOWDOWN_ORIGIN}`,
  `img-src ${util.SHOWDOWN_ORIGIN} data:`,
  `media-src ${util.SHOWDOWN_ORIGIN}`,
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export function renderPage(publicDir: string) {
  const viewerDoc = (
    <html lang='en'>
      <head>
        <meta charset='utf-8' />
        <meta name='viewport' content='width=device-width, initial-scale=1' />
        <meta name='robots' content='noindex' />
        <meta http-equiv='Content-Security-Policy' content={META_CSP} />
        <link rel='preconnect' href={util.SHOWDOWN_ORIGIN} />
        <title>Battle Viewer | pkmn.ai</title>
        <style id='viewer-style'>{VIEWER_STYLE}</style>
      </head>
      <body>
        <div className='arena-stage' id='stage'>
          <div className='battle' id='battle' />
          <button className='arena-start' id='start' type='button' hidden={true}>
            <svg viewBox='0 0 24 24' aria-hidden='true'>
              <path d='M7 5l12 7-12 7z' />
            </svg>
            Play replay
          </button>
          <p className='arena-status' id='status' role='status'>Loading battle viewer…</p>
        </div>

        <div className='arena-controls' id='controls' role='toolbar' aria-label='Playback controls'>
          <div className='arena-group'>
            <button
              type='button'
              className='arena-btn'
              data-action='start'
              aria-label='First turn'
              title='First turn'
              disabled={true}
            >
              <svg viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M5.5 6H8v12H5.5zM18.5 6L9 12l9.5 6z' />
              </svg>
            </button>
            <button
              type='button'
              className='arena-btn'
              data-action='previous'
              aria-label='Previous turn'
              title='Previous turn'
              disabled={true}
            >
              <svg viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M16 6L6.5 12l9.5 6z' />
              </svg>
            </button>
            <button
              type='button'
              className='arena-btn'
              data-action='toggle'
              id='toggle'
              aria-label='Play'
              title='Play'
              data-playing='false'
              disabled={true}
            >
              <svg className='icon-play' viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M7 5l12 7-12 7z' />
              </svg>
              <svg className='icon-pause' viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M6.5 5H10v14H6.5zm7.5 0h3.5v14H14z' />
              </svg>
            </button>
            <button
              type='button'
              className='arena-btn'
              data-action='next'
              aria-label='Next turn'
              title='Next turn'
              disabled={true}
            >
              <svg viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M8 6l9.5 6L8 18z' />
              </svg>
            </button>
            <button
              type='button'
              className='arena-btn'
              data-action='end'
              aria-label='Jump to end'
              title='Jump to end'
              disabled={true}
            >
              <svg viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M5.5 6L15 12l-9.5 6zM16 6h2.5v12H16z' />
              </svg>
            </button>
          </div>

          <p className='arena-turn' id='turn' />
          <span className='arena-live' id='live' hidden={true}>{'\u25cf'} LIVE</span>

          <div className='arena-group arena-end'>
            <button
              type='button'
              className='arena-btn'
              data-action='switch'
              aria-label='Switch viewpoint'
              title='Switch viewpoint'
              disabled={true}
            >
              <svg viewBox='0 0 24 24' aria-hidden='true'>
                <path
                  className='stroke'
                  d='M4 7.5h15M15.5 4L19 7.5 15.5 11M20 16.5H5M8.5 13L5 16.5 8.5 20'
                />
              </svg>
            </button>
            <span className='arena-speed'>
              <select id='speed' aria-label='Playback speed' disabled={true}>
                <option value='slow'>Slow</option>
                <option value='normal' selected={true}>Normal</option>
                <option value='fast'>Fast</option>
                <option value='hyperfast'>Hyperfast</option>
              </select>
              <svg viewBox='0 0 24 24' aria-hidden='true'>
                <path className='stroke' d='M6.5 9.5L12 15l5.5-5.5' />
              </svg>
            </span>
            <button
              type='button'
              className='arena-btn'
              data-action='sound'
              id='sound'
              aria-label='Sound'
              aria-pressed='false'
              title='Sound is off'
              disabled={true}
            >
              <svg className='icon-muted' viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M4 9.5v5h3.5L12 19V5L7.5 9.5z' />
                <path className='stroke' d='M15.5 9.5l5 5m0-5l-5 5' />
              </svg>
              <svg className='icon-sound' viewBox='0 0 24 24' aria-hidden='true'>
                <path d='M4 9.5v5h3.5L12 19V5L7.5 9.5z' />
                <path
                  className='stroke'
                  d='M15 9a4.2 4.2 0 0 1 0 6m2.6-8.6a8 8 0 0 1 0 11.2'
                />
              </svg>
            </button>
          </div>
        </div>

        <div className='battle-log' id='log' aria-label='Battle log' />

        <script>{VIEWER_SCRIPT}</script>
      </body>
    </html>
  );
  util.writeFileAtomic(
    path.join(publicDir, 'arena', 'viewer', 'index.html'),
    `<!doctype html>\n${String(viewerDoc)}`
  );
  const randbatsOutDir = path.join(publicDir, 'arena', 'viewer', 'randbats');
  fs.mkdirSync(randbatsOutDir, {recursive: true});
  const keep = new Set(RANDBATS_FILES);
  for (const entry of fs.readdirSync(randbatsOutDir)) {
    if (!keep.has(entry)) fs.unlinkSync(path.join(randbatsOutDir, entry));
  }
  for (const file of RANDBATS_FILES) {
    util.copyFileAtomic(path.join(RANDBATS_DIR, file), path.join(randbatsOutDir, file));
  }
}
