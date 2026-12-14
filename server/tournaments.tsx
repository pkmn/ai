import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {Team} from '@pkmn/sets';
import * as site from 'site';

import type * as db from '../db';
import {Renderer, header, injectLiveBanner} from '../static/build';
import * as fmt from '../static/ui/format';
import * as tourUi from '../static/ui/tournaments';
import * as util from '../static/util';
import {getDex} from '../teams';

import * as arena from './arena';
import {bundleClient} from './bundle';
import * as render from './render';
import {humanizePackedTeam} from './teams';

export type LiveBroadcast = arena.LiveBroadcast;

const TOURNAMENTS_STYLE = fs.readFileSync(util.root('static', 'style', 'tournaments.css'), 'utf8');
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

    const ownPokemon = requested => {
      const pokemon = {...requested};
      const name = pokemon.ident.slice(pokemon.ident.indexOf(':') + 1).trim();
      battle.parseDetails(name, pokemon.ident, pokemon.details, pokemon);
      battle.parseHealth(pokemon.condition, pokemon);
      return pokemon;
    };

    const applyTeam = () => {
      if (!battle) return;
      const list = sidePokemon[currentSide];
      battle.myPokemon = Array.isArray(list) ? list.map(ownPokemon) : null;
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

    // Ported from pkmn/randbats/extension/index.js using arena-bundled stats JSON instead of
    // live upstream feeds so tooltips stay pinned to the exact arena @pkmn/sim ruleset.
    const installRandbatsTooltips = () => {
      const proto = window.BattleTooltips && window.BattleTooltips.prototype;
      if (!proto || typeof proto.showPokemonTooltip !== 'function') return;
      const originalTooltip = proto.showPokemonTooltip;
      proto.showPokemonTooltip = function (clientPokemon) {
        const original = originalTooltip.apply(this, arguments);
        // Unlike Showdown's player client, our spectator viewer populates battle.myPokemon
        // (serverPokemon) for the near active slot; render randbats tooltips on both sides.
        if (!clientPokemon) return original;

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
      previous: () => battle && battle.seekBy(-1),
      next: () => battle && battle.seekBy(1),
      end: () => {
        if (!battle) return;
        battle.seekTurn(Infinity);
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
        applyTeam();
        battle.seekTurn(turn);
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
      sidePokemon = {
        p1: Array.isArray(msg.p1Pokemon)
          ? msg.p1Pokemon
          : (currentSide === 'p1' && Array.isArray(msg.pokemon) ? msg.pokemon : null),
        p2: Array.isArray(msg.p2Pokemon)
          ? msg.p2Pokemon
          : (currentSide === 'p2' && Array.isArray(msg.pokemon) ? msg.pokemon : null),
      };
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
        if (Array.isArray(msg.p1Pokemon)) sidePokemon.p1 = msg.p1Pokemon;
        if (Array.isArray(msg.p2Pokemon)) sidePokemon.p2 = msg.p2Pokemon;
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
        if (Array.isArray(msg.p1Pokemon)) sidePokemon.p1 = msg.p1Pokemon;
        if (Array.isArray(msg.p2Pokemon)) sidePokemon.p2 = msg.p2Pokemon;
        if (Array.isArray(msg.pokemon)) sidePokemon[currentSide] = msg.pokemon;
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
          applyTeam();
        } else {
          battle.seekTurn(target);
        }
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
      installRandbatsTooltips();

      showStatus('Waiting for battle…');
      notifyApp({type: 'ready'});
    };

    void boot();
  })();
`;

export const speciesToMinispriteSlug = util.speciesToMinispriteSlug;
export const parsePackedTeamSpecies = tourUi.parsePackedTeamSpecies;
export type PackedTeamSet = tourUi.PackedTeamSet;
export type RoundRobinQualification = tourUi.RoundRobinQualification;

const EV_STAT_KEYS = [
  ['hp', 'HP'],
  ['atk', 'Atk'],
  ['def', 'Def'],
  ['spa', 'SpA'],
  ['spd', 'SpD'],
  ['spe', 'Spe'],
] as const;

function formatStatTable(
  stats: Partial<Record<'hp' | 'atk' | 'def' | 'spa' | 'spd' | 'spe', number>> | undefined,
  defaultVal: number
): string | undefined {
  if (!stats) return undefined;
  const out: string[] = [];
  for (const [k, label] of EV_STAT_KEYS) {
    const num = stats[k];
    if (num === undefined || !Number.isFinite(num) || num === defaultVal) continue;
    out.push(`${num} ${label}`);
  }
  return out.length > 0 ? out.join(' / ') : undefined;
}

export function parsePackedTeamSets(
  packed?: string,
  formatOrDex: string | ReturnType<typeof getDex> = 'gen9'
): PackedTeamSet[] {
  if (!packed?.trim()) return [];
  const dex = typeof formatOrDex === 'string' ? getDex(formatOrDex) : formatOrDex;
  try {
    const parsed = packed.includes('|') ? Team.unpack(packed, dex) : Team.import(packed, dex);
    if (parsed && parsed.team.length > 0) {
      return parsed.team
        .filter(s => Boolean(s.species || s.name))
        .map(s => {
          const species = (s.species || s.name)!;
          const item = s.item ? (dex.items.get(s.item).name || s.item) : undefined;
          const ability = s.ability ? (dex.abilities.get(s.ability).name || s.ability) : undefined;
          const moves = (s.moves ?? [])
            .filter(Boolean)
            .map(m => dex.moves.get(m).name || m);
          const evs = formatStatTable(s.evs, 0);
          const ivs = formatStatTable(s.ivs, 31);
          const teraType = (s as {teraType?: string}).teraType || undefined;
          return {
            name: s.name || species,
            species,
            ...(item ? {item} : {}),
            ...(ability ? {ability} : {}),
            moves,
            ...(s.nature ? {nature: s.nature} : {}),
            ...(evs ? {evs} : {}),
            ...(s.gender ? {gender: s.gender} : {}),
            ...(ivs ? {ivs} : {}),
            ...(s.shiny ? {shiny: true} : {}),
            ...(s.level !== undefined && s.level > 0 ? {level: s.level} : {}),
            ...(teraType ? {teraType} : {}),
          };
        });
    }
  } catch {}
  return tourUi.parsePackedTeamSetsRaw(packed);
}

export function computeRoundRobinQualification(
  entrants: readonly db.TournamentEntrantView[],
  rrPairs: readonly db.TournamentPairRecord[],
  gamesPerMatchup: number,
  sfParticipants?: ReadonlySet<number>
): Map<number, RoundRobinQualification> {
  return tourUi.computeRoundRobinQualification(entrants, rrPairs, gamesPerMatchup, sfParticipants);
}

export interface SuperfinalSide {
  entrant: db.TournamentEntrantView;
  points: number;
  wins: number;
  needed: number;
}

export interface SuperfinalSummary {
  p1: SuperfinalSide;
  p2: SuperfinalSide;
  ties: number;
  played: number;
  total: number;
  clinchTarget: number;
  completed: boolean;
  clinchedBy?: 'p1' | 'p2';
}

export function computeSuperfinalSummary(
  entrants: readonly db.TournamentEntrantView[],
  sfPairs: readonly db.TournamentPairRecord[],
  status: db.TournamentStatus,
  superfinalPoints?: number
): SuperfinalSummary | undefined {
  if (entrants.length < 2) return undefined;
  const byVer = new Map(entrants.map(e => [e.versionId, e]));
  const orderByVer = new Map(entrants.map((e, idx) => [e.versionId, idx]));
  const sfPair = sfPairs[0];
  let p1Entrant: db.TournamentEntrantView;
  let p2Entrant: db.TournamentEntrantView;
  let p1Wins = 0;
  let p2Wins = 0;
  let ties = 0;

  if (sfPair) {
    const low = byVer.get(sfPair.lowVersionId);
    const high = byVer.get(sfPair.highVersionId);
    if (!low || !high) return undefined;
    // Follow `entrants` ordering (already sorted by final_rank, points, S-B, Elo, seed).
    const lowFirst = (orderByVer.get(low.versionId) ?? 0) <= (orderByVer.get(high.versionId) ?? 0);
    p1Entrant = lowFirst ? low : high;
    p2Entrant = lowFirst ? high : low;
    p1Wins = lowFirst ? sfPair.lowWins : sfPair.highWins;
    p2Wins = lowFirst ? sfPair.highWins : sfPair.lowWins;
    ties = sfPair.ties;
  } else {
    p1Entrant = entrants[0];
    p2Entrant = entrants[1];
  }

  const played = p1Wins + p2Wins + ties;
  const p1Points = p1Wins + 0.5 * ties;
  const p2Points = p2Wins + 0.5 * ties;
  const completed = status === 'completed';
  const hasTarget = superfinalPoints !== undefined && superfinalPoints > 0;
  let total: number;
  let clinchTarget: number;
  let clinchedBy: 'p1' | 'p2' | undefined;
  let p1Needed: number;
  let p2Needed: number;
  if (hasTarget) {
    clinchTarget = superfinalPoints;
    clinchedBy = p1Points >= clinchTarget && p1Points > p2Points
      ? 'p1'
      : p2Points >= clinchTarget && p2Points > p1Points
        ? 'p2'
        : completed && p1Points !== p2Points
          ? (p1Points > p2Points ? 'p1' : 'p2')
          : undefined;
    const regulationGames = superfinalPoints * 2;
    total = completed && played > 0
      ? (clinchedBy ? Math.max(regulationGames, played) : played)
      : Math.max(regulationGames, !clinchedBy && played >= regulationGames ? played + 1 : played);
    const suddenDeath = !clinchedBy && !completed && p1Points >= clinchTarget &&
      p1Points === p2Points;
    p1Needed = clinchedBy || completed ? 0 : suddenDeath ? 1 : Math.max(0, clinchTarget - p1Points);
    p2Needed = clinchedBy || completed ? 0 : suddenDeath ? 1 : Math.max(0, clinchTarget - p2Points);
  } else {
    // Preserve the 100-game series denominator when a Superfinal finishes early by clinching 50.5,
    // while still supporting shorter completed test/custom series.
    total = completed && played > 0
      ? (p1Points >= 50.5 || p2Points >= 50.5 ? Math.max(100, played) : played)
      : Math.max(100, played);
    clinchTarget = total / 2 + 0.5;
    clinchedBy = p1Points >= clinchTarget
      ? 'p1'
      : p2Points >= clinchTarget
        ? 'p2'
        : completed && p1Points !== p2Points
          ? (p1Points > p2Points ? 'p1' : 'p2')
          : undefined;
    p1Needed = clinchedBy || completed ? 0 : Math.max(0, clinchTarget - p1Points);
    p2Needed = clinchedBy || completed ? 0 : Math.max(0, clinchTarget - p2Points);
  }

  return {
    p1: {entrant: p1Entrant, points: p1Points, wins: p1Wins, needed: p1Needed},
    p2: {entrant: p2Entrant, points: p2Points, wins: p2Wins, needed: p2Needed},
    ties,
    played,
    total,
    clinchTarget,
    completed,
    ...(clinchedBy ? {clinchedBy} : {}),
  };
}

export interface UpcomingTournamentMatch {
  code: string;
  stage: 'Round Robin' | 'Superfinal';
  p1: db.TournamentEntrantView;
  p2: db.TournamentEntrantView;
  etaSeconds?: number;
}

function buildBergerPairs(count: number): Array<[number, number]> {
  if (count < 2) return [];
  const list: number[] = [];
  for (let i = 0; i < count; i++) list.push(i);
  if (list.length % 2 === 1) list.push(-1);
  const n = list.length;
  const pairs: Array<[number, number]> = [];
  for (let r = 0; r < n - 1; r++) {
    for (let i = 0; i < n / 2; i++) {
      const a = list[i];
      const b = list[n - 1 - i];
      if (a >= 0 && b >= 0) pairs.push([a, b]);
    }
    const last = list.pop()!;
    list.splice(1, 0, last);
  }
  return pairs;
}

export function computeUpcomingTournamentMatches(opts: {
  entrants: readonly db.TournamentEntrantView[];
  rrPairs: readonly db.TournamentPairRecord[];
  sfSummary?: SuperfinalSummary;
  gamesPerMatchup: number;
  parallelTables: number;
  liveTables: readonly arena.BroadcastTable[];
  status: db.TournamentStatus;
  avgMatchSeconds?: number;
  limit?: number;
}): UpcomingTournamentMatch[] {
  const {
    entrants,
    rrPairs,
    sfSummary,
    gamesPerMatchup,
    parallelTables,
    liveTables,
    status,
    avgMatchSeconds,
    limit = 30,
  } = opts;
  if (status === 'completed' || entrants.length < 2) return [];

  const livePairCounts = new Map<string, number>();
  for (const tb of liveTables) {
    if (tb.stage === 'Superfinal' || !tb.p1 || !tb.p2) continue;
    const a = entrants.find(e => e.agentSlug === tb.p1!.slug || e.agentName === tb.p1!.name);
    const b = entrants.find(e => e.agentSlug === tb.p2!.slug || e.agentName === tb.p2!.name);
    if (!a || !b) continue;
    const key = `${Math.min(a.versionId, b.versionId)}:${Math.max(a.versionId, b.versionId)}`;
    livePairCounts.set(key, (livePairCounts.get(key) ?? 0) + 1);
  }

  const playedByPair = new Map<string, number>();
  for (const p of rrPairs) {
    playedByPair.set(`${p.lowVersionId}:${p.highVersionId}`, p.lowWins + p.highWins + p.ties);
  }

  const bySeed = [...entrants].sort((a, b) => a.seed - b.seed || a.versionId - b.versionId);
  const berger = buildBergerPairs(bySeed.length);
  const out: UpcomingTournamentMatch[] = [];
  const stepSeconds = avgMatchSeconds !== undefined && avgMatchSeconds > 0
    ? avgMatchSeconds / Math.max(1, parallelTables)
    : undefined;

  for (let cycle = 1; cycle <= gamesPerMatchup && out.length < limit; cycle++) {
    for (const [ia, ib] of berger) {
      if (out.length >= limit) break;
      const ea = bySeed[ia];
      const eb = bySeed[ib];
      const key = `${Math.min(ea.versionId, eb.versionId)}:${Math.max(ea.versionId, eb.versionId)}`;
      const done = (playedByPair.get(key) ?? 0) + (livePairCounts.get(key) ?? 0);
      if (done >= cycle) continue;
      const swap = cycle % 2 === 0;
      const idx = out.length;
      out.push({
        code: `RR${cycle}`,
        stage: 'Round Robin',
        p1: swap ? eb : ea,
        p2: swap ? ea : eb,
        ...(stepSeconds !== undefined ? {etaSeconds: Math.round((idx + 1) * stepSeconds)} : {}),
      });
    }
  }

  if (out.length === 0 && sfSummary && !sfSummary.clinchedBy) {
    const liveSf = liveTables.filter(tb => tb.stage === 'Superfinal').length;
    const startGame = sfSummary.played + liveSf + 1;
    for (let g = startGame; g <= sfSummary.total && out.length < limit; g++) {
      const swap = g % 2 === 0;
      const idx = out.length;
      out.push({
        code: `SF${g}`,
        stage: 'Superfinal',
        p1: swap ? sfSummary.p2.entrant : sfSummary.p1.entrant,
        p2: swap ? sfSummary.p1.entrant : sfSummary.p2.entrant,
        ...(avgMatchSeconds !== undefined && avgMatchSeconds > 0
          ? {etaSeconds: Math.round((idx + 1) * avgMatchSeconds)}
          : {}),
      });
    }
  }

  return out;
}

export interface TournamentSpeciesUsage {
  species: string;
  slug: string;
  appearances: number;
  totalSides: number;
  usagePct: number;
  topItem?: string;
  topAbility?: string;
  topTera?: string;
  topMoves: string[];
}

export function computeTournamentUsageStats(
  outcomes: readonly db.TournamentTeamOutcomeRow[],
  format = 'gen9'
): TournamentSpeciesUsage[] {
  const stats = new Map<string, {
    species: string;
    appearances: number;
    items: Map<string, number>;
    abilities: Map<string, number>;
    teras: Map<string, number>;
    moves: Map<string, number>;
  }>();
  const dex = getDex(format);
  let totalSides = 0;

  const ingestSide = (packed: string | undefined) => {
    const sets = parsePackedTeamSets(packed, dex);
    if (sets.length === 0) return;
    totalSides++;
    const seen = new Set<string>();
    for (const s of sets.slice(0, 6)) {
      const key = s.species.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      let rec = stats.get(key);
      if (!rec) {
        rec = {
          species: s.species,
          appearances: 0,
          items: new Map(),
          abilities: new Map(),
          teras: new Map(),
          moves: new Map(),
        };
        stats.set(key, rec);
      }
      rec.appearances++;
      if (s.item) rec.items.set(s.item, (rec.items.get(s.item) ?? 0) + 1);
      if (s.ability) rec.abilities.set(s.ability, (rec.abilities.get(s.ability) ?? 0) + 1);
      if (s.teraType) rec.teras.set(s.teraType, (rec.teras.get(s.teraType) ?? 0) + 1);
      for (const mv of s.moves) {
        rec.moves.set(mv, (rec.moves.get(mv) ?? 0) + 1);
      }
    }
  };

  for (const row of outcomes) {
    ingestSide(row.p1Team);
    ingestSide(row.p2Team);
  }
  if (totalSides === 0) return [];

  const topKeys = (m: Map<string, number>, count: number): string[] =>
    [...m.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, count)
      .map(([k]) => k);

  return [...stats.values()]
    .map(r => {
      const topItem = topKeys(r.items, 1)[0];
      const topAbility = topKeys(r.abilities, 1)[0];
      const topTera = topKeys(r.teras, 1)[0];
      return {
        species: r.species,
        slug: speciesToMinispriteSlug(r.species),
        appearances: r.appearances,
        totalSides,
        usagePct: (r.appearances / totalSides) * 100,
        ...(topItem ? {topItem} : {}),
        ...(topAbility ? {topAbility} : {}),
        ...(topTera ? {topTera} : {}),
        topMoves: topKeys(r.moves, 3),
      };
    })
    .sort((a, b) => b.appearances - a.appearances || a.species.localeCompare(b.species));
}

export function formatEtaCompact(seconds: number): string {
  const totalMins = Math.max(1, Math.round(seconds / 60));
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return remH > 0 ? `~${days}d ${remH}h` : `~${days}d`;
  }
  if (hours > 0) return mins > 0 ? `~${hours}h ${mins}m` : `~${hours}h`;
  return `~${mins}m`;
}

const parseLatestTurnFromLines = tourUi.parseLatestTurnFromLines;

function renderPartyMinisprites(
  packed?: string,
  opts?: {
    ownerName?: string;
    scope?: 'live' | 'row';
    slot?: 'p1' | 'p2';
    format?: string;
    table?: number;
  }
): util.Child {
  return tourUi.renderPartyMinisprites(packed, {
    ownerName: opts?.ownerName,
    scope: opts?.scope,
    slot: opts?.slot,
    table: opts?.table,
    humanize: raw => humanizePackedTeam(raw, opts?.format),
  });
}

function renderClockSide(
  slot: 'p1' | 'p2',
  clock: arena.BroadcastClock & {team?: string},
  timer: arena.TimerSettings,
  committed = false,
  format?: string
): util.Html {
  return tourUi.renderClockSide({
    slot,
    clock,
    startingBankSeconds: timer.startingSeconds,
    maxTurnSeconds: timer.maxPerTurnSeconds,
    committed,
    humanize: raw => humanizePackedTeam(raw, format),
  });
}

function extractLiveTables(
  tournamentId: string,
  broadcast?: arena.LiveBroadcast
): arena.BroadcastTable[] {
  if (broadcast?.tournamentId !== tournamentId) return [];
  const norm = arena.normalizeLiveBroadcast(broadcast);
  return norm.tables.filter(tb => !tb.idle && tb.live !== false && Boolean(tb.p1 && tb.p2));
}

function renderBroadcastSectionHtml(
  tournament: db.TournamentRow,
  broadcast?: arena.LiveBroadcast
): {
  node: util.Html;
  isActive: boolean;
  normalized?: arena.LiveBroadcast;
  selectedTable?: number;
  viewerInit?: {
    lines: string[];
    p1Lines?: string[];
    p2Lines?: string[];
    p1Pokemon?: unknown[];
    p2Pokemon?: unknown[];
    live: boolean;
    side: 'p1';
  };
} {
  const isActive = broadcast?.tournamentId === tournament.id;
  const norm = isActive && broadcast ? arena.normalizeLiveBroadcast(broadcast) : undefined;
  const selected = norm?.tables.find(tb => !tb.idle && tb.p1 && tb.p2) ??
    norm?.tables.find(tb => tb.p1 && tb.p2) ??
    norm?.tables[0];

  const p1Clock = selected?.p1 ?? norm?.p1;
  const p2Clock = selected?.p2 ?? norm?.p2;
  const hasActiveBroadcast = Boolean(norm && p1Clock && p2Clock);
  const broadcastAiHtml = norm && p1Clock && p2Clock
    ? render.renderAiPanelHtml(
      p1Clock.name,
      p2Clock.name,
      selected?.p1?.info,
      selected?.p2?.info,
      selected?.winHistory
    )
    : '';
  const timer = arena.timerSettingsForFormat(tournament.format, tournament.rules);
  const isLive = selected
    ? (!selected.idle && selected.live !== false)
    : Boolean(norm && norm.live !== false);
  const seriesLeft = selected?.seriesLeftHtml ?? norm?.seriesLeftHtml ?? '<strong>Replay</strong>';
  const seriesRight = selected?.seriesRightHtml ??
    norm?.seriesRightHtml ??
    '<span class="muted">—</span>';

  // Sandboxed Showdown replay iframe (`sandbox="allow-scripts"` without `allow-same-origin`)
  // isolates third-party battle client DOM/scripts from `pkmn.ai` session cookies.
  const node = (
    <>
      <div id='table-nav-wrap'>
        {norm && norm.tables.length > 0 && tourUi.renderTableNavNode(
          tournament.id,
          norm.tables,
          selected?.table ?? 1
        )}
      </div>
      <div className='broadcast'>
        <div className='series-bar'>
          <span id='series-left'>{util.raw(seriesLeft)}</span>
          <span id='series-right'>{util.raw(seriesRight)}</span>
        </div>
        {norm && p1Clock && p2Clock ? (
          <div className='clock-bar' id='clock-bar'>
            {renderClockSide(
              'p1', p1Clock, timer, isLive && !p1Clock.thinking && p2Clock.thinking,
              tournament.format
            )}
            {renderClockSide(
              'p2', p2Clock, timer, isLive && !p2Clock.thinking && p1Clock.thinking,
              tournament.format
            )}
          </div>
        ) : (
          <div className='clock-bar hide' id='clock-bar' />
        )}
        <div className='team-sheet-drawer hide' id='live-team-sheet' />
        {broadcastAiHtml ? (
          <div className='ai-panel' id='broadcast-ai'>{util.raw(broadcastAiHtml)}</div>
        ) : (
          <div className='ai-panel hide' id='broadcast-ai' />
        )}
        <div className='viewer-wrap'>
          <iframe
            id='ps-viewer-frame'
            className='viewer-frame'
            src={hasActiveBroadcast ? '/arena/viewer/' : undefined}
            title='Pokémon Showdown battle viewer'
            sandbox='allow-scripts'
          />
        </div>
      </div>
    </>
  );

  if (!norm || !p1Clock || !p2Clock) {
    return {node, isActive: false};
  }

  const lines = selected?.lines ?? norm.lines;
  const p1Lines = selected?.p1Lines ?? norm.p1Lines;
  const p2Lines = selected?.p2Lines ?? norm.p2Lines;
  const p1Pokemon = selected?.p1?.pokemon;
  const p2Pokemon = selected?.p2?.pokemon;

  return {
    node,
    isActive: true,
    normalized: norm,
    selectedTable: selected?.table ?? 1,
    viewerInit: {
      lines,
      p1Lines,
      p2Lines,
      p1Pokemon,
      p2Pokemon,
      live: isLive,
      side: 'p1',
    },
  };
}

function renderSuperfinalBannerNode(
  sf: SuperfinalSummary | undefined,
  bestOf: number,
  links: render.AgentLinkContext
): util.Child {
  if (!sf) return undefined;
  const p1Href = render.resolveAgentHref(links, sf.p1.entrant.agentSlug, sf.p1.entrant.agentName);
  const p2Href = render.resolveAgentHref(links, sf.p2.entrant.agentSlug, sf.p2.entrant.agentName);
  const unit = bestOf > 1 ? 'Match' : 'Game';
  const p1Pct = sf.total > 0 ? Math.min(100, (sf.p1.points / sf.total) * 100) : 0;
  const p2Pct = sf.total > 0 ? Math.min(100 - p1Pct, (sf.p2.points / sf.total) * 100) : 0;
  const clinchLeft = sf.total > 0 ? Math.min(99, (sf.clinchTarget / sf.total) * 100) : 50.5;
  const targetLabel = Number.isInteger(sf.clinchTarget)
    ? String(sf.clinchTarget)
    : sf.clinchTarget.toFixed(1);
  let clinchText: string;
  if (sf.clinchedBy === 'p1') {
    clinchText = `${sf.p1.entrant.agentName} clinched`;
  } else if (sf.clinchedBy === 'p2') {
    clinchText = `${sf.p2.entrant.agentName} clinched`;
  } else if (sf.completed) {
    clinchText = 'Series tied';
  } else if (sf.p1.points === sf.p2.points) {
    clinchText = sf.p1.points >= sf.clinchTarget
      ? `First to ${targetLabel} · Sudden death, next win clinches`
      : `First to ${targetLabel} · Tied, ${sf.p1.needed.toFixed(1)} needed`;
  } else {
    const leader = sf.p1.points > sf.p2.points ? sf.p1 : sf.p2;
    clinchText =
      `First to ${targetLabel} · ` +
      `${leader.entrant.agentName} needs ${leader.needed.toFixed(1)}`;
  }

  return (
    <div className='sf-banner' id='superfinal-banner'>
      <div className='sf-banner-head'>
        <strong>Superfinal · {unit} {sf.played} / {sf.total}</strong>
        <span className='muted'>{clinchText}</span>
      </div>
      <div className='sf-banner-score'>
        <div>
          {fmt.renderAgentLink(sf.p1.entrant.agentName, p1Href, true)}{' '}
          <code className='muted'>{sf.p1.entrant.version}</code>
          <div className='sf-side-sub muted'>
            {sf.p1.wins}–{sf.ties}–{sf.p2.wins}
          </div>
        </div>
        <div className='sf-score-mid'>
          <span className={sf.p1.points > sf.p2.points ? 'yes' : undefined}>
            {sf.p1.points.toFixed(1)}
          </span>
          <span className='muted'> – </span>
          <span className={sf.p2.points > sf.p1.points ? 'yes' : undefined}>
            {sf.p2.points.toFixed(1)}
          </span>
        </div>
        <div className='sf-side-right'>
          {fmt.renderAgentLink(sf.p2.entrant.agentName, p2Href, true)}{' '}
          <code className='muted'>{sf.p2.entrant.version}</code>
          <div className='sf-side-sub muted'>
            {sf.p2.wins}–{sf.ties}–{sf.p1.wins}
          </div>
        </div>
      </div>
      <div className='sf-bar-track'>
        <div className='sf-bar-p1' style={`width:${p1Pct.toFixed(1)}%`} />
        <div className='sf-bar-gap' />
        <div className='sf-bar-p2' style={`width:${p2Pct.toFixed(1)}%`} />
        <div
          className='sf-bar-clinch'
          style={`left:${clinchLeft.toFixed(1)}%`}
          title={`Clinch threshold: ${targetLabel} pts`}
        />
      </div>
    </div>
  );
}

function renderTournamentStandingsNode(opts: {
  tournament: db.TournamentRow;
  entrants: db.TournamentEntrantView[];
  hasSuperfinal: boolean;
  qualification: ReadonlyMap<number, RoundRobinQualification>;
  sfSummary?: SuperfinalSummary;
  liveTables: arena.BroadcastTable[];
  links: render.AgentLinkContext;
}): util.Html {
  const {
    tournament,
    entrants,
    hasSuperfinal,
    qualification,
    sfSummary,
    liveTables,
    links,
  } = opts;
  if (entrants.length === 0) {
    return (
      <div id='standings-body'>
        <p className='empty-state muted'>No entrants registered yet.</p>
      </div>
    );
  }

  if (tournament.status === 'scheduled') {
    const ordered = [...entrants].sort(
      (a, b) => a.submittedAt - b.submittedAt || a.seed - b.seed
    );
    return (
      <div id='standings-body'>
        <util.PaginatedTable
          head={(
            <tr>
              <th>#</th>
              <th>Agent</th>
              <th className='num'>Submitted</th>
            </tr>
          )}
          pager={{
            id: 'standings-pager',
            label: 'Entrants pagination',
            total: ordered.length,
            singular: 'entrant',
            plural: 'entrants',
          }}
        >
          {ordered.map((e, idx) => {
            const href = render.resolveAgentHref(links, e.agentSlug, e.agentName);
            return (
              <tr className={idx >= util.TABLE_PAGE_SIZE ? 'hide' : undefined}>
                <td><strong>{idx + 1}</strong></td>
                <td>
                  {fmt.renderAgentLink(e.agentName, href, true)}{' '}
                  <code className='muted'>{e.version}</code>
                </td>
                <td className='num muted'>
                  <util.Time
                    epoch={e.submittedAt}
                    format='date'
                    title={[{prefix: 'Submitted ', epoch: e.submittedAt}]}
                  />
                </td>
              </tr>
            );
          })}
        </util.PaginatedTable>
      </div>
    );
  }

  const isMultiGame = tournament.bestOf > 1;
  const wtlTitle = isMultiGame
    ? `Best-of-${tournament.bestOf} match Wins – Ties – Losses`
    : 'Standalone individual game Wins – Ties – Losses';

  const standingsDisplay: tourUi.TournamentStandingDisplay[] = entrants.map((e, idx) => ({
    rank: e.finalRank ?? idx + 1,
    versionId: e.versionId,
    slug: e.agentSlug,
    name: e.agentName,
    version: e.version,
    elo: Math.round(e.elo),
    ci95: Math.round(1.96 * e.se),
    points: e.points,
    sonnebornBerger: Math.round(e.sonnebornBerger),
    wins: e.gameWins,
    losses: e.gameLosses,
    ties: e.gameTies,
  }));
  const resolveHref = (slug: string, name: string) => render.resolveAgentHref(links, slug, name);

  const rrTable = (
    <div id='standings-rr' className='tour-pane'>
      <div id='standings-body'>
        {tourUi.renderStandingsBodyInner({
          status: tournament.status,
          bestOf: tournament.bestOf,
          gamesPerMatchup: tournament.gamesPerMatchup,
          hasSuperfinal,
          standings: standingsDisplay,
          qualification,
          liveTables,
          resolveHref,
        })}
      </div>
    </div>
  );

  if (!hasSuperfinal || !sfSummary) {
    return rrTable;
  }

  const sfRows = [
    {
      rank: sfSummary.p1.points >= sfSummary.p2.points ? 1 : 2,
      ent: sfSummary.p1.entrant,
      wins: sfSummary.p1.wins,
      ties: sfSummary.ties,
      losses: sfSummary.p2.wins,
      pts: sfSummary.p1.points,
      needed: sfSummary.p1.needed,
      clinched: sfSummary.clinchedBy === 'p1',
    },
    {
      rank: sfSummary.p2.points > sfSummary.p1.points ? 1 : 2,
      ent: sfSummary.p2.entrant,
      wins: sfSummary.p2.wins,
      ties: sfSummary.ties,
      losses: sfSummary.p1.wins,
      pts: sfSummary.p2.points,
      needed: sfSummary.p2.needed,
      clinched: sfSummary.clinchedBy === 'p2',
    },
  ].sort((a, b) => b.pts - a.pts);

  return (
    <>
      <nav className='subnav tour-subnav' aria-label='Standings stage'>
        <ul>
          <li>
            <input
              type='radio'
              name='standings-stage'
              id='st-stage-rr'
              value='rr'
              data-standings-stage='rr'
              checked
            />
            <label htmlFor='st-stage-rr'>Round Robin</label>
          </li>
          {' — '}
          <li>
            <input
              type='radio'
              name='standings-stage'
              id='st-stage-sf'
              value='sf'
              data-standings-stage='sf'
            />
            <label htmlFor='st-stage-sf'>Superfinal</label>
          </li>
        </ul>
      </nav>
      {rrTable}
      <div id='standings-sf' className='tour-pane hide'>
        <div className='table-wrap'>
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Finalist</th>
                <th className='num' title={wtlTitle}>W–T–L</th>
                <th className='num'>Points</th>
                <th className='num'>Clinch</th>
              </tr>
            </thead>
            <tbody>
              {sfRows.map(r => {
                const href = render.resolveAgentHref(links, r.ent.agentSlug, r.ent.agentName);
                const clinchCell: util.Child = r.clinched
                  ? <span className='yes'>Clinched</span>
                  : sfSummary.clinchedBy
                    ? <span className='muted'>—</span>
                    : <span className='muted'>+{r.needed.toFixed(1)}</span>;
                return (
                  <tr>
                    <td><strong>{r.rank}</strong></td>
                    <td>
                      {fmt.renderAgentLink(r.ent.agentName, href, true)}{' '}
                      <code className='muted'>{r.ent.version}</code>
                    </td>
                    <td className='num'>{r.wins}–{r.ties}–{r.losses}</td>
                    <td className='num'>
                      <strong>{r.pts.toFixed(1)}</strong>{' '}
                      <span className='muted'>/ {sfSummary.total}</span>
                    </td>
                    <td className='num'>{clinchCell}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

function renderTournamentCrosstableNode(opts: {
  bestOf?: number;
  entrants: db.TournamentEntrantView[];
  pairs: db.TournamentPairRecord[];
  liveTables: arena.BroadcastTable[];
  links: render.AgentLinkContext;
}): {node: util.Html; isEmpty: boolean} {
  const {bestOf, entrants, pairs, liveTables, links} = opts;
  const res = tourUi.renderCrosstableBodyInner({
    bestOf: bestOf ?? 1,
    entrants: entrants.map(e => ({
      versionId: e.versionId,
      slug: e.agentSlug,
      name: e.agentName,
      version: e.version,
    })),
    pairs: pairs.map(p => ({
      stage: 'Round Robin',
      lowVersionId: p.lowVersionId,
      highVersionId: p.highVersionId,
      lowWins: p.lowWins,
      highWins: p.highWins,
      ties: p.ties,
    })),
    liveTables,
    resolveHref: (slug, name) => render.resolveAgentHref(links, slug, name),
  });
  return {
    isEmpty: res.isEmpty,
    node: <div id='crosstable-body'>{res.node}</div>,
  };
}

function renderTournamentResultNode(
  g: db.TournamentGameView,
  bestOf = 1
): {
  p1Won: boolean;
  p2Won: boolean;
  node: util.Child;
} {
  return tourUi.renderTournamentResultNode(g, bestOf);
}

function renderTournamentGameDetailNode(
  g: db.TournamentGameView,
  bestOf: number,
  gameLogUrls: ReadonlyArray<string | undefined>
): util.Html {
  return tourUi.renderTournamentGameDetailNode(g, bestOf, gameLogUrls);
}

function renderTournamentScheduleNode(
  upcoming: readonly UpcomingTournamentMatch[],
  liveTables: readonly arena.BroadcastTable[],
  links: render.AgentLinkContext
): util.Html {
  return (
    <div id='games-tab-upcoming' className='tour-pane hide'>
      <div className='table-wrap'>
        <table>
          <thead>
            <tr>
              <th>Slot</th>
              <th>Player 1</th>
              <th>Player 2</th>
              <th>Status</th>
              <th className='num'>Estimated Start</th>
            </tr>
          </thead>
          <tbody>
            {liveTables.map(tb => {
              const p1 = tb.p1!;
              const p2 = tb.p2!;
              const codePrefix = tb.stage === 'Superfinal' ? 'SF' : 'RR';
              const codeNum = tb.stage === 'Superfinal'
                ? (tb.matchupGame ?? 1)
                : (tb.cycle ?? 1);
              const p1Href = p1.slug ? render.resolveAgentHref(links, p1.slug, p1.name) : undefined;
              const p2Href = p2.slug ? render.resolveAgentHref(links, p2.slug, p2.name) : undefined;
              return (
                <tr className='live-game-row'>
                  <td><code>{`${codePrefix}${codeNum}`}</code></td>
                  <td>{fmt.renderAgentLink(p1.name, p1Href, false)}</td>
                  <td>{fmt.renderAgentLink(p2.name, p2Href, false)}</td>
                  <td>
                    <a href='#live' className='live-pill' data-live-table={tb.table}>
                      {'\u25cf'} T{tb.table}
                    </a>
                  </td>
                  <td className='num muted'>—</td>
                </tr>
              );
            })}
            {upcoming.map((u, idx) => {
              const p1Href = render.resolveAgentHref(links, u.p1.agentSlug, u.p1.agentName);
              const p2Href = render.resolveAgentHref(links, u.p2.agentSlug, u.p2.agentName);
              return (
                <tr>
                  <td><code>{u.code}</code></td>
                  <td>
                    {fmt.renderAgentLink(u.p1.agentName, p1Href, false)}{' '}
                    <code className='muted'>{u.p1.version}</code>
                  </td>
                  <td>
                    {fmt.renderAgentLink(u.p2.agentName, p2Href, false)}{' '}
                    <code className='muted'>{u.p2.version}</code>
                  </td>
                  <td className='muted'>{idx === 0 ? 'Up next' : 'Queued'}</td>
                  <td className='num muted'>
                    {u.etaSeconds !== undefined ? formatEtaCompact(u.etaSeconds) : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function renderTournamentUsageNode(usage: readonly TournamentSpeciesUsage[]): util.Html {
  const hasItem = usage.some(u => Boolean(u.topItem));
  const hasAbility = usage.some(u => Boolean(u.topAbility));
  const hasTera = usage.some(u => Boolean(u.topTera));
  const hasMoves = usage.some(u => u.topMoves.length > 0);
  return (
    <div id='games-tab-usage' className='tour-pane hide'>
      <div className='table-wrap'>
        <table className='usage-table'>
          <thead>
            <tr>
              <th className='sortable' data-ucol='0' data-utype='str'>Species</th>
              <th className='num sortable' data-ucol='1' data-utype='num'>Usage</th>
              {hasItem && <th>Common Item</th>}
              {hasAbility && <th>Common Ability</th>}
              {hasTera && <th>Common Tera</th>}
              {hasMoves && <th>Common Moves</th>}
            </tr>
          </thead>
          <tbody>
            {usage.map(u => (
              <tr>
                <td data-val={u.species}>
                  {util.renderSpeciesMinisprites([u.species])}{' '}
                  <strong>{u.species}</strong>
                </td>
                <td className='num' data-val={u.usagePct.toFixed(2)}>
                  {u.usagePct.toFixed(1)}%{' '}
                  <span className='muted'>({u.appearances})</span>
                </td>
                {hasItem && <td className='muted'>{u.topItem ?? '—'}</td>}
                {hasAbility && <td className='muted'>{u.topAbility ?? '—'}</td>}
                {hasTera && <td className='muted'>{u.topTera ?? '—'}</td>}
                {hasMoves && (
                  <td className='muted'>
                    {u.topMoves.length > 0 ? u.topMoves.join(', ') : '—'}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function renderTournamentGamesNode(opts: {
  tournament: db.TournamentRow;
  games: db.TournamentGameView[];
  liveTables: arena.BroadcastTable[];
  upcoming: readonly UpcomingTournamentMatch[];
  usage: readonly TournamentSpeciesUsage[];
  totalCompletedCount: number;
  links: render.AgentLinkContext;
  logFiles?: ReadonlySet<string>;
  nowSec: number;
}): util.Html {
  const {
    tournament,
    games,
    liveTables,
    upcoming,
    usage,
    totalCompletedCount,
    links,
    logFiles,
    nowSec,
  } = opts;
  const {publicDir} = links;
  const isMultiGame = tournament.bestOf > 1;
  const unitSingular = isMultiGame ? 'match' : 'game';
  const unitPlural = isMultiGame ? 'matches' : 'games';
  const resolvedLogs = logFiles ?? arena.listTournamentLogFiles(publicDir, tournament.id);
  const tourPrefix = `/arena/tournaments/${encodeURIComponent(tournament.id)}/`;

  const liveRows = liveTables.map((tb, idx) => {
    const p1 = tb.p1!;
    const p2 = tb.p2!;
    const codePrefix = tb.stage === 'Superfinal' ? 'SF' : 'RR';
    const codeNum = tb.stage === 'Superfinal' ? (tb.matchupGame ?? 1) : (tb.cycle ?? 1);
    const gameCode = `${codePrefix}${codeNum}`;
    const p1Href = p1.slug ? render.resolveAgentHref(links, p1.slug, p1.name) : undefined;
    const p2Href = p2.slug ? render.resolveAgentHref(links, p2.slug, p2.name) : undefined;
    const turn = parseLatestTurnFromLines(tb.lines);
    const tip = turn !== undefined
      ? `Spectate live on ${tb.label} (Turn ${turn})`
      : `Spectate live on ${tb.label}`;
    const rowCls = idx >= util.TABLE_PAGE_SIZE ? 'live-game-row hide' : 'live-game-row';

    return (
      <tr className={rowCls} data-live-game-table={tb.table}>
        <td>
          <a href='#live' className='subtle' data-live-table={tb.table} title={tip}>
            <code>{gameCode}</code>
          </a>
        </td>
        <td>{fmt.renderAgentLink(p1.name, p1Href, false)}</td>
        <td>
          {renderPartyMinisprites(p1.team, {
            ownerName: p1.name, scope: 'live', slot: 'p1', format: tournament.format,
            table: tb.table,
          }) ?? '\u00a0'}
        </td>
        <td>{fmt.renderAgentLink(p2.name, p2Href, false)}</td>
        <td>
          {renderPartyMinisprites(p2.team, {
            ownerName: p2.name, scope: 'live', slot: 'p2', format: tournament.format,
            table: tb.table,
          }) ?? '\u00a0'}
        </td>
        <td className='center'>
          <a href='#live' className='live-pill' data-live-table={tb.table} title={tip}>
            {'\u25cf'} T{tb.table}
          </a>
        </td>
        <td className='num muted'>—</td>
      </tr>
    );
  });

  const completedRows = games.map((g, idx) => {
    const codePrefix = g.stage === 'Superfinal' ? 'SF' : 'RR';
    const codeNum = g.stage === 'Superfinal' ? g.matchupGame : g.cycle;
    const gameCode = `${codePrefix}${codeNum}`;
    const singleLogRel = `${g.id}.log.json`;
    const singleLogUrl = resolvedLogs.has(singleLogRel)
      ? `${tourPrefix}${encodeURIComponent(singleLogRel)}`
      : undefined;
    const gameLogUrls = g.games.map(gm => {
      const gRel = `${g.id}-g${gm.gameNumber}.log.json`;
      if (resolvedLogs.has(gRel)) return `${tourPrefix}${encodeURIComponent(gRel)}`;
      return gm.gameNumber === 1 && g.games.length === 1 ? singleLogUrl : undefined;
    });

    const {p1Won, p2Won, node: resNode} = renderTournamentResultNode(g, tournament.bestOf);

    const p1Href = render.resolveAgentHref(links, g.p1.slug, g.p1.name);
    const p2Href = render.resolveAgentHref(links, g.p2.slug, g.p2.name);
    const completedAt = g.completedAt ?? 0;
    const rel = fmt.formatRelativeTime(nowSec, completedAt);
    const rowCls = liveTables.length + idx >= util.TABLE_PAGE_SIZE
      ? 'battle-row hide'
      : 'battle-row';

    return (
      <>
        <tr
          className={rowCls}
          data-game-id={g.id}
          tabIndex={0}
          aria-expanded='false'
        >
          <td>
            <span className='battle-toggle' aria-hidden='true'>{'\u25b8'}</span>
            <code title={g.id}>{gameCode}</code>
          </td>
          <td>{fmt.renderAgentLink(g.p1.name, p1Href, p1Won)}</td>
          <td>
            {renderPartyMinisprites(g.p1.team, {
              ownerName: g.p1.name, scope: 'row', slot: 'p1', format: tournament.format,
            }) ?? '\u00a0'}
          </td>
          <td>{fmt.renderAgentLink(g.p2.name, p2Href, p2Won)}</td>
          <td>
            {renderPartyMinisprites(g.p2.team, {
              ownerName: g.p2.name, scope: 'row', slot: 'p2', format: tournament.format,
            }) ?? '\u00a0'}
          </td>
          <td className='center'>{resNode}</td>
          <td
            className='num muted'
            data-ts={g.completedAt}
            {...util.localizedTitle([{epoch: completedAt}])}
          >
            {rel}
          </td>
        </tr>
        <tr className='battle-detail-row hide' data-detail-for={g.id}>
          <td colSpan={7}>
            <div className='team-sheet-drawer hide' data-row-team-sheet={g.id} />
            {renderTournamentGameDetailNode(g, tournament.bestOf, gameLogUrls)}
          </td>
        </tr>
      </>
    );
  });

  const archive = arena.resolveTournamentArchive(publicDir, tournament.id);
  const jsonHref = `/arena/tournaments/${encodeURIComponent(tournament.id)}/index.json`;
  const countStr = totalCompletedCount.toLocaleString('en-US');
  const totalGameRows = liveTables.length + Math.max(totalCompletedCount, games.length);
  const hasUpcoming = upcoming.length > 0;
  const hasUsage = usage.length > 0;
  const showGamesTabs = hasUpcoming || hasUsage;

  return (
    <>
      {showGamesTabs && (
        <nav className='subnav tour-subnav' aria-label='Games view'>
          <ul>
            <li>
              <input
                type='radio'
                name='games-tab'
                id='gtab-completed'
                value='completed'
                data-games-tab='completed'
                checked
              />
              <label htmlFor='gtab-completed'>Completed ({countStr})</label>
            </li>
            {hasUpcoming && (
              <>
                {' — '}
                <li>
                  <input
                    type='radio'
                    name='games-tab'
                    id='gtab-upcoming'
                    value='upcoming'
                    data-games-tab='upcoming'
                  />
                  <label htmlFor='gtab-upcoming'>Upcoming ({upcoming.length})</label>
                </li>
              </>
            )}
            {hasUsage && (
              <>
                {' — '}
                <li>
                  <input
                    type='radio'
                    name='games-tab'
                    id='gtab-usage'
                    value='usage'
                    data-games-tab='usage'
                  />
                  <label htmlFor='gtab-usage'>Usage ({usage.length})</label>
                </li>
              </>
            )}
          </ul>
        </nav>
      )}
      <div id='games-tab-completed' className='tour-pane'>
        <util.PaginatedTable
          tbodyId='games-tbody'
          head={(
            <tr>
              <th>{isMultiGame ? 'Match' : 'Game'}</th>
              <th>Player 1</th>
              <th>{'\u00a0'}</th>
              <th>Player 2</th>
              <th>{'\u00a0'}</th>
              <th className='center'>Result</th>
              <th className='num'>Completed</th>
            </tr>
          )}
          pager={{
            id: 'games-pager',
            label: isMultiGame ? 'Matches pagination' : 'Games pagination',
            total: totalGameRows,
            singular: unitSingular,
            plural: unitPlural,
            prevLabel: '\u2190 Newer',
            nextLabel: 'Older \u2192',
            server: true,
          }}
        >
          {liveRows.length === 0 && completedRows.length === 0 ? (
            <tr className='empty-row'>
              <td colSpan={7} className='center muted'>
                No completed {unitPlural} yet.
              </td>
            </tr>
          ) : (
            [...liveRows, ...completedRows]
          )}
        </util.PaginatedTable>
        <p className='meta meta-archive' id='games-archive-meta'>
          {archive ? (
            <>
              Archive: <a href={archive.href}><code>{archive.name}</code></a> (
              <span id='games-count'>{countStr}</span> {unitPlural}) ·{' '}
              <a href={jsonHref}><code>index.json</code></a>
            </>
          ) : (
            <>
              Data: <a href={jsonHref}><code>index.json</code></a> (
              <span id='games-count'>{countStr}</span> {unitPlural}
              {tournament.status !== 'completed' && '; replay archive published upon completion'}
              )
            </>
          )}
        </p>
      </div>
      {hasUpcoming && renderTournamentScheduleNode(upcoming, liveTables, links)}
      {hasUsage && renderTournamentUsageNode(usage)}
    </>
  );
}

const VIEWER_SCRIPT_HASH =
  `'sha256-${crypto.createHash('sha256').update(VIEWER_SCRIPT, 'utf8').digest('base64')}'`;

// Delivered via `<meta>` so every build pins the exact inline `VIEWER_SCRIPT` digest without
// coupling `config/nginx.conf` reloads to viewer edits or tripping WebKit's opaque-origin `'self'`
// block inside `sandbox="allow-scripts"`. Frame-level directives (`sandbox`, `frame-ancestors`)
// live in `config/nginx.conf` because browsers reject them in `<meta>`.
export const VIEWER_META_CSP = [
  "default-src 'none'",
  `script-src ${VIEWER_SCRIPT_HASH} ${util.SHOWDOWN_ORIGIN}`,
  `style-src 'unsafe-inline' ${util.SHOWDOWN_ORIGIN}`,
  `img-src ${util.SHOWDOWN_ORIGIN} data:`,
  `media-src ${util.SHOWDOWN_ORIGIN}`,
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export function renderBattleViewerPage(publicDir: string) {
  const viewerDoc = (
    <html lang='en'>
      <head>
        <meta charset='utf-8' />
        <meta name='viewport' content='width=device-width, initial-scale=1' />
        <meta name='robots' content='noindex' />
        <meta http-equiv='Content-Security-Policy' content={VIEWER_META_CSP} />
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

export function formatTournamentName(name: string): string {
  return name
    .replace(/^Tournament #\d+:\s*/i, '')
    .replace(/\(?\bBO(\d+)\b\)?/gi, '(Bo$1)');
}

export function renderArenaTournamentsSummaryHtml(opts: {
  db: db.Database;
  links: render.AgentLinkContext;
  tournaments?: db.TournamentRow[];
  entrantsByTournament?: ReadonlyMap<string, db.TournamentEntrantView[]>;
}): string {
  const {db, links, entrantsByTournament} = opts;
  const tournaments = opts.tournaments ?? db.getTournaments();
  if (tournaments.length === 0) {
    return String(<p className='empty-state muted'>No tournaments scheduled yet.</p>);
  }

  const sorted = [...tournaments].sort(
    (a, b) => a.startsAt - b.startsAt || a.id.localeCompare(b.id)
  );

  return String(
    <util.PaginatedTable
      head={(
        <tr>
          <th>Date</th>
          <th>Name</th>
          <th>Winner</th>
          <th className='num'>Entrants</th>
        </tr>
      )}
      pager={{
        id: 'tournaments-pager',
        label: 'Tournaments pagination',
        total: sorted.length,
        singular: 'tournament',
        plural: 'tournaments',
      }}
    >
      {sorted.map((t, idx) => {
        const tourHref = `/arena/tournaments/${encodeURIComponent(t.id)}/`;
        const entrants =
          entrantsByTournament?.get(t.id) ?? db.getTournamentEntrants(t.id);
        const hideCls = idx >= util.TABLE_PAGE_SIZE ? 'hide' : undefined;
        const dateCell = t.status === 'running' ? (
          <td>
            <a href={tourHref} className='live-pill'>{'\u25cf'} LIVE</a>
          </td>
        ) : (
          <td>
            <util.Time
              epoch={t.startsAt}
              format='date'
              title={[{prefix: 'Starts ', epoch: t.startsAt}]}
            />
          </td>
        );
        const displayName = formatTournamentName(t.name);

        let winnerCell: util.Child = <td className='muted'>-</td>;
        if (t.status === 'completed') {
          const winner = entrants.find(e => e.finalRank === 1) ?? entrants[0];
          if (winner) {
            const wHref = render.resolveAgentHref(
              links,
              winner.agentSlug,
              winner.agentName,
              arena.formatToLadderSlot(t.format)
            );
            winnerCell = (
              <td>
                {fmt.renderAgentLink(winner.agentName, wHref, true)}{' '}
                <code className='muted'>{winner.version}</code>
              </td>
            );
          }
        }

        return (
          <tr className={hideCls}>
            {dateCell}
            <td>
              <a href={tourHref} className='subtle'><strong>{displayName}</strong></a>
            </td>
            {winnerCell}
            <td className='num'>{entrants.length}</td>
          </tr>
        );
      })}
    </util.PaginatedTable>
  );
}

function renderTournamentRulesNode(staticDir: string, tournamentId: string): util.Child {
  if (!/^[A-Za-z0-9_-]+$/.test(tournamentId)) return undefined;
  const rulesPath = path.join(staticDir, 'tours', `${tournamentId}.dj`);
  if (!fs.existsSync(rulesPath)) return undefined;
  const body = site.html
    .render(fs.readFileSync(rulesPath, 'utf8'))
    .replace(/href="([^"]+\.txt)\/"/g, 'href="$1"')
    .replace(/<table\b/g, '<div class="table-wrap"><table')
    .replace(/<\/table>/g, '</table></div>')
    .trim();
  if (!body) return undefined;
  return <section className='tour-rules'>{util.raw(body)}</section>;
}

function describeTournament(
  t: Pick<db.TournamentRow, 'name' | 'status'>,
  fmtTitle: string,
  entrants: readonly db.TournamentEntrantView[],
  sfSummary?: SuperfinalSummary
): string {
  const n = entrants.length;
  if (t.status === 'scheduled') {
    if (n > 0) {
      const noun = n === 1 ? 'entrant' : 'entrants';
      return (
        `${t.name} (${fmtTitle}) — upcoming Pokémon Showdown AI and bot tournament on pkmn.ai ` +
        `with ${n} ${noun}, schedule, and rules.`
      );
    }
    return (
      `${t.name} (${fmtTitle}) — upcoming Pokémon Showdown AI and bot tournament on pkmn.ai: ` +
      'schedule, rules, and entrants.'
    );
  }
  if (t.status === 'completed') {
    const winner = sfSummary?.clinchedBy
      ? sfSummary[sfSummary.clinchedBy].entrant
      : sfSummary && sfSummary.p1.points !== sfSummary.p2.points
        ? (sfSummary.p1.points > sfSummary.p2.points ? sfSummary.p1 : sfSummary.p2).entrant
        : (entrants.find(e => e.finalRank === 1) ?? entrants[0]);
    if (winner) {
      const noun = n === 1 ? 'agent' : 'agents';
      return (
        `${t.name} (${fmtTitle}) — completed Pokémon Showdown AI and bot tournament on pkmn.ai ` +
        `(${n} ${noun}, won by ${winner.agentName}), with final standings and replays.`
      );
    }
    return (
      `${t.name} (${fmtTitle}) — completed Pokémon Showdown AI and bot tournament on pkmn.ai, ` +
      'with final standings, crosstable, and replays.'
    );
  }
  if (n > 0) {
    const noun = n === 1 ? 'agent' : 'agents';
    return (
      `${t.name} (${fmtTitle}) — live Pokémon Showdown AI and bot tournament on pkmn.ai ` +
      `featuring ${n} ${noun}, standings, and battle replays.`
    );
  }
  return (
    `${t.name} (${fmtTitle}) — live Pokémon Showdown AI and bot tournament on pkmn.ai: ` +
    'standings, crosstable, and battle replays.'
  );
}

function hasOpenTeamSheets(format: string, rules: readonly string[]): boolean {
  const [baseFormat, inlineRaw] = format.split('@@@');
  const baseId = util.toID(baseFormat);
  let ots = baseId.includes('vgc') && /bo\d+$/.test(baseId);
  const allRules = [
    ...(inlineRaw ? inlineRaw.split(',') : []),
    ...rules,
  ];
  for (const rawRule of allRules) {
    const trimmed = rawRule.trim();
    if (!trimmed) continue;
    const negated = trimmed.startsWith('!');
    const id = util.toID(trimmed);
    if (id === 'openteamsheets' || id === 'forceopenteamsheets') {
      ots = !negated;
    }
  }
  return ots;
}

export function renderTournamentPage(opts: {
  db: db.Database;
  renderer: Renderer;
  tournament: db.TournamentRow;
  links: render.AgentLinkContext;
  staticDir?: string;
  tournamentBroadcast?: arena.LiveBroadcast;
  liveTournament?: {id: string; name: string};
  arenaRestarting?: boolean;
  nowSec?: number;
}): {html: string; json: arena.TournamentDocument} {
  const {
    db,
    renderer,
    tournament: t,
    links: baseLinks,
    staticDir = util.root('static'),
    tournamentBroadcast,
    liveTournament,
    arenaRestarting,
    nowSec = Math.floor(Date.now() / 1000),
  } = opts;
  const ladderHash = arena.formatToLadderSlot(t.format);
  const links: render.AgentLinkContext = ladderHash ? {...baseLinks, ladderHash} : baseLinks;
  const {publicDir} = links;

  const allTournaments = db.getTournaments();
  const entrants = db.getTournamentEntrants(t.id);
  const games = db.getTournamentGames(t.id, util.TABLE_PAGE_SIZE);
  const rrPairs = db.getTournamentCrosstable(t.id, 'Round Robin');
  const sfPairs = db.getTournamentCrosstable(t.id, 'Superfinal');
  const broadcastRes = renderBroadcastSectionHtml(t, tournamentBroadcast);
  const liveTables = extractLiveTables(t.id, tournamentBroadcast);
  const hasSf = sfPairs.length > 0 ||
    games.some(g => g.stage === 'Superfinal') ||
    liveTables.some(tb => tb.stage === 'Superfinal') ||
    Boolean(broadcastRes.normalized?.seriesLeftHtml.includes('Superfinal'));

  const isMultiGame = t.bestOf > 1;
  const n = entrants.length;
  const rrTotal = n >= 2 ? ((n * (n - 1)) / 2) * t.gamesPerMatchup : 0;
  const fmtTitle = render.FORMAT_TITLES[t.format] ?? t.format;
  const fmtShort = fmtTitle.replace(/^\[Gen \d+ Champions\]\s*/i, '');
  const fmtTooltip = `${fmtTitle} (${t.format}) · @pkmn/sim ${t.version}`;
  const timer = arena.timerSettingsForFormat(t.format, t.rules);
  const rrUnit = isMultiGame ? `Bo${t.bestOf} matches` : 'games';
  const sfUnit = isMultiGame ? 'match' : 'game';
  let sfPlayed = 0;
  for (const p of sfPairs) sfPlayed += p.lowWins + p.highWins + p.ties;
  const sfSuffix = t.superfinalPoints !== undefined
    ? (t.superfinalPoints > 0
      ? ` + First-to-${t.superfinalPoints} Superfinal`
      : hasSf
        ? ' + Superfinal'
        : '')
    : hasSf
      ? (sfPlayed > 0 && t.status === 'completed'
        ? ` + ${sfPlayed}-${sfUnit} Superfinal`
        : ' + Superfinal')
      : '';
  const structureLabel = `Round-Robin${sfSuffix}`;
  const structureTooltip = rrTotal > 0
    ? `G=${t.gamesPerMatchup} (${rrTotal.toLocaleString('en-US')} ${rrUnit})${sfSuffix}`
    : `G=${t.gamesPerMatchup}${sfSuffix}`;
  const teamTags: string[] = [];
  if (t.team === 'harvested') teamTags.push('Harvested Teams');
  else if (t.team === 'pools') teamTags.push('Shared Team Pool');
  else if (t.team === 'random') teamTags.push('Random Teams');
  else teamTags.push('Custom Teams');
  if (hasOpenTeamSheets(t.format, t.rules)) teamTags.push('Open Team Sheets');
  const teamSummary = teamTags.join(' · ');
  const shortHardware = fmt.formatShortHardware(t.hardware);

  const closesAt = db.getTournamentClosesAt(t.startsAt);

  let rrCompleted = 0;
  for (const p of rrPairs) rrCompleted += p.lowWins + p.highWins + p.ties;
  let sfCompleted = 0;
  for (const p of sfPairs) sfCompleted += p.lowWins + p.highWins + p.ties;
  const completedCount = rrCompleted + sfCompleted;

  const sfSummary = hasSf
    ? computeSuperfinalSummary(entrants, sfPairs, t.status, t.superfinalPoints)
    : undefined;
  const sfParticipants = sfSummary
    ? new Set([sfSummary.p1.entrant.versionId, sfSummary.p2.entrant.versionId])
    : undefined;
  const qualification = computeRoundRobinQualification(
    entrants,
    rrPairs,
    t.gamesPerMatchup,
    sfParticipants
  );
  const teamOutcomes = t.status !== 'scheduled' ? db.getTournamentTeamOutcomes(t.id) : [];
  const usage = computeTournamentUsageStats(teamOutcomes, t.format);

  // Estimate rolling average match wall-clock duration from completed tournament timestamps.
  let avgMatchSeconds: number | undefined;
  if (t.status === 'running' && completedCount > 0) {
    const elapsed = Math.max(60, nowSec - t.startsAt);
    avgMatchSeconds = Math.max(15, (elapsed / completedCount) * Math.max(1, t.parallelTables));
  }
  const upcoming = computeUpcomingTournamentMatches({
    entrants,
    rrPairs,
    sfSummary,
    gamesPerMatchup: t.gamesPerMatchup,
    parallelTables: t.parallelTables,
    liveTables,
    status: t.status,
    avgMatchSeconds,
  });

  const progressSub: util.Child =
    t.status === 'running' && rrTotal > 0 ? (() => {
      const inSf = hasSf && sfSummary !== undefined;
      const done = inSf ? sfSummary.played : rrCompleted;
      const total = inSf ? sfSummary.total : rrTotal;
      const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
      const rem = Math.max(0, total - done);
      const etaSeconds = rem > 0 && avgMatchSeconds !== undefined
        ? (rem * avgMatchSeconds) / Math.max(1, inSf ? 1 : t.parallelTables)
        : undefined;
      return (
        <>
          {inSf ? 'Superfinal' : 'Progress'}:{' '}
          <strong>{done.toLocaleString('en-US')} / {total.toLocaleString('en-US')}</strong>{' '}
          ({pct}%)
          {etaSeconds !== undefined && <> · {formatEtaCompact(etaSeconds)} left</>}
        </>
      );
    })() : undefined;

  const schedulePrimary: util.Child = t.status === 'scheduled' ? (
    <>Starts <util.Time epoch={t.startsAt} format='datetime' /></>
  ) : t.completedAt ? (
    <>
      Completed{' '}
      <util.Time
        epoch={t.completedAt}
        format='date'
        title={[{prefix: 'Completed ', epoch: t.completedAt}]}
      />
    </>
  ) : (
    <>Started <util.Time epoch={t.startsAt} format='datetime' /></>
  );
  const scheduleSub: util.Child = t.status === 'scheduled' ? (
    <>Entries close <util.Time epoch={closesAt} format='datetime' /></>
  ) : t.completedAt ? (
    <>
      Started{' '}
      <util.Time
        epoch={t.startsAt}
        format='date'
        title={[{prefix: 'Started ', epoch: t.startsAt}]}
      />
    </>
  ) : progressSub;

  const standingsNode = renderTournamentStandingsNode({
    tournament: t,
    entrants,
    hasSuperfinal: hasSf,
    qualification,
    sfSummary,
    liveTables,
    links,
  });
  const crossRes = renderTournamentCrosstableNode({
    bestOf: t.bestOf,
    entrants,
    pairs: rrPairs,
    liveTables,
    links,
  });

  const logFiles = arena.listTournamentLogFiles(publicDir, t.id);

  const gamesNode = renderTournamentGamesNode({
    tournament: t,
    games,
    liveTables,
    upcoming,
    usage,
    totalCompletedCount: completedCount,
    links,
    logFiles,
    nowSec,
  });

  const agentLinks: Record<string, string> = {};
  for (const e of entrants) {
    const href = render.resolveAgentHref(links, e.agentSlug, e.agentName);
    if (href) agentLinks[e.agentSlug] = href;
  }

  const json = arena.buildTournamentDocument(db, publicDir, t, 10_000, {
    entrants,
    games,
    rrPairs,
    sfPairs,
    logFiles,
    includeGames: false,
  });

  const pageInit = {
    tournamentId: t.id,
    format: t.format,
    ladderHash,
    bestOf: t.bestOf,
    gamesPerMatchup: t.gamesPerMatchup,
    startingBankSeconds: timer.startingSeconds,
    maxTurnSeconds: timer.maxPerTurnSeconds,
    isVgcTimer: timer.timeoutAutoChoose,
    status: t.status,
    hasSuperfinal: hasSf,
    selectedTable: broadcastRes.selectedTable ?? 1,
    completedGames: json.completedGames,
    archiveHref: json.archiveHref,
    entrants: entrants.map(e => ({
      versionId: e.versionId,
      slug: e.agentSlug,
      name: e.agentName,
      version: e.version,
      submittedAt: e.submittedAt,
    })),
    standings: json.standings,
    crosstable: json.crosstable,
    agentLinks,
    broadcast: broadcastRes.normalized,
  };

  const content = (
    <>
      <div className='event-bar'>
        <select id='event-select' className='min-select' aria-label='Tournament event'>
          {allTournaments.map(other => {
            const href = `/arena/tournaments/${encodeURIComponent(other.id)}/`;
            return (
              <option value={href} selected={other.id === t.id}>
                {other.name}
              </option>
            );
          })}
        </select>
      </div>

      <div className='tour-meta'>
        <div className='tour-meta-grid'>
          <div className='tour-meta-cell'>
            <div className='tour-meta-label'>Format</div>
            <div className='tour-meta-val' title={fmtTooltip}>{fmtShort}</div>
            <div className='tour-meta-sub'>{teamSummary}</div>
          </div>
          <div className='tour-meta-cell'>
            <div className='tour-meta-label'>Entrants</div>
            <div className='tour-meta-val tour-meta-num'>
              {n}
              {t.status === 'scheduled' && t.maxEntrants !== undefined && (
                <span className='tour-meta-cap'> / {t.maxEntrants} cap</span>
              )}
            </div>
            <div className='tour-meta-sub' title={structureTooltip}>{structureLabel}</div>
          </div>
          <div className='tour-meta-cell'>
            <div className='tour-meta-label'>Schedule</div>
            <div className='tour-meta-val'>{schedulePrimary}</div>
            {scheduleSub && <div className='tour-meta-sub'>{scheduleSub}</div>}
          </div>
        </div>
        <div className='tour-meta-specs'>
          <span>
            <strong>Clock:</strong>{' '}
            {timer.addPerTurnSeconds > 0
              ? `${timer.startingSeconds}s bank (+${timer.addPerTurnSeconds}s/turn)`
              : `${timer.startingSeconds}s Your Time (` +
                `${timer.maxFirstTurnSeconds}s Team Preview, ` +
                `${timer.maxPerTurnSeconds}s Move Time)`}
          </span>
          <span title={t.hardware}>
            <strong>Hardware:</strong> {shortHardware}
          </span>
        </div>
      </div>

      {renderTournamentRulesNode(staticDir, t.id)}

      {renderSuperfinalBannerNode(sfSummary, t.bestOf, links)}

      <section id='live' className={broadcastRes.isActive ? undefined : 'hide'}>
        {broadcastRes.node}
      </section>

      <section id='standings'>
        <h2>
          <a href='#standings' className='subtle'>
            {t.status === 'scheduled' ? 'Entrants' : 'Standings'}
          </a>
        </h2>
        {standingsNode}
      </section>

      <section id='crosstable' className={crossRes.isEmpty ? 'hide' : undefined}>
        <h2><a href='#crosstable' className='subtle'>Crosstable</a></h2>
        {crossRes.node}
      </section>

      <section id='games' className={t.status === 'scheduled' ? 'hide' : undefined}>
        <h2><a href='#games' className='subtle'>{isMultiGame ? 'Matches' : 'Games'}</a></h2>
        {gamesNode}
      </section>

      <script id='tournament-init' type='application/json'>
        {util.raw(util.safeJson({viewerInit: broadcastRes.viewerInit, pageInit}))}
      </script>
      <script>{util.raw(bundleClient('client-tournament'))}</script>
    </>
  );

  const pageHeader = injectLiveBanner(
    header(<a href='/arena/' className='subtle'>Tournaments</a>),
    liveTournament ?? db.getRunningTournament(),
    arenaRestarting
  );
  const html = renderer.render({
    id: 'tournaments',
    title: `${t.name} | pkmn.ai`,
    description: describeTournament(t, fmtTitle, entrants, sfSummary),
    header: pageHeader,
    path: `/arena/tournaments/${t.id}/`,
    style: `${render.ARENA_STYLE}\n${TOURNAMENTS_STYLE}`,
    preconnect: [util.SHOWDOWN_ORIGIN],
    content,
  });

  return {html, json};
}
