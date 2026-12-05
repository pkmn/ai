import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {Team} from '@pkmn/sets';
import * as site from 'site';

import type * as db from '../db';
import {Renderer, header, injectLiveBanner} from '../static/build';
import * as util from '../static/util';
import {getDex} from '../teams';

import * as arena from './arena';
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

    const calcRandbatsStat = (gen, stat, base, iv, ev, level, letsgo, champions) => {
      if (gen < 3) iv = Math.floor(iv / 2) * 2;
      if (stat === 'hp') {
        if (champions) {
          return tr((2 * base + 31 + Math.max(2 * ev - 1, 0)) * level / 100) + level + 10;
        }
        const val = base === 1
          ? base
          : tr(tr(2 * base + iv + tr(ev / 4) + 100) * level / 100 + 10);
        return letsgo ? val + 20 : val;
      }
      if (champions) return tr((2 * base + 31 + Math.max(2 * ev - 1, 0)) * level / 100) + 5;
      const val = tr(tr(2 * base + iv + tr(ev / 4)) * level / 100 + 5);
      return letsgo ? tr(val * 102 / 100) + 20 : val;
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

    const displayRandbatsStats = (gen, letsgo, champions, species, data, level, noHP) => {
      const stats = Object.create(null);
      for (const stat in species.baseStats) {
        stats[stat] = calcRandbatsStat(
          gen,
          stat,
          species.baseStats[stat],
          'ivs' in data && stat in data.ivs ? data.ivs[stat] : (gen < 3 ? 30 : 31),
          'evs' in data && stat in data.evs
            ? data.evs[stat]
            : (gen < 3 ? 255 : letsgo ? 0 : champions ? 11 : 85),
          level,
          letsgo,
          champions
        );
      }
      let buf = '<p>';
      for (const statName of window.Dex.statNamesExceptHP) {
        if (gen === 1 && statName === 'spd') continue;
        const known = gen === 1 || (gen === 2 && noHP) ||
          ('ivs' in data && statName in data.ivs) || ('evs' in data && statName in data.evs);
        const statLabel = gen === 1 && statName === 'spa' ? 'spc' : statName;
        buf += statName === 'atk' ? '<small>' : '<small> / ';
        buf += '' + window.BattleTextParser.statShortName(statLabel) + '&nbsp;</small>';
        const italic = !known && (statName === 'atk' || statName === 'spe');
        buf += (italic ? '<i>' : '') + stats[statName] + (italic ? '</i>' : '');
      }
      buf += '</p>';
      return buf;
    };

    const displayRandbatsSet = (
      gen,
      gameType,
      letsgo,
      champions,
      species,
      data,
      level,
      name,
      clientPokemon
    ) => {
      let noHP = true;
      if (data.moves) {
        for (const move in data.moves) {
          if (move.startsWith('Hidden Power')) {
            noHP = false;
            break;
          }
        }
      }
      let buf = '<div class="randbats-tooltip">';
      if (name) buf += '<p><b>' + escLog(name) + '</b></p>';
      const multi = !['singles', 'doubles'].includes(gameType);
      if (data.roles) {
        const roles = filterRandbatsRoles(data.roles, clientPokemon);
        if (!roles.length) return '';
        for (let i = 0; i < roles.length; i++) {
          const role = roles[i];
          buf += i === 0 ? '<div>' : '<div class="randbats-role">';
          buf += '<p><span class="randbats-role-name">' + escLog(role[0]) + '</span> ' +
            '<small>(' + Math.round(role[1].weight * 100) + '%)</small></p>';
          if (gen >= 3 && !letsgo) {
            buf += '<p><small>Abilities:</small> ' +
              displayRandbatsOptions(role[1].abilities) + '</p>';
          }
          if (gen >= 2 && !(letsgo && !role[1].items)) {
            buf += '<p><small>Items:</small> ' +
              (role[1].items ? displayRandbatsOptions(role[1].items) : '(No Item)') + '</p>';
          }
          if (gen === 9 && 'teraTypes' in role[1]) {
            buf += '<p><small>Tera Types:</small> ' +
              displayRandbatsOptions(role[1].teraTypes) + '</p>';
          }
          buf += '<p><small>Moves:</small> ' +
            displayRandbatsOptions(role[1].moves, multi) + '</p>';
          buf += displayRandbatsStats(gen, letsgo, champions, species, role[1], level, noHP) +
            '</div>';
        }
      } else {
        if (gen >= 3 && !letsgo) {
          buf += '<p><small>Abilities:</small> ' + displayRandbatsOptions(data.abilities) + '</p>';
        }
        if (gen >= 2 && !(letsgo && !data.items)) {
          buf += '<p><small>Items:</small> ' +
            (data.items ? displayRandbatsOptions(data.items) : '(No Item)') + '</p>';
        }
        buf += '<p><small>Moves:</small> ' + displayRandbatsOptions(data.moves, multi) + '</p>';
        buf += displayRandbatsStats(gen, letsgo, champions, species, data, level, noHP);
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
      proto.showPokemonTooltip = function (clientPokemon, serverPokemon) {
        const original = originalTooltip.apply(this, arguments);
        if (!clientPokemon || serverPokemon) return original;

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
          const letsgo = rawFormat.includes('letsgo');
          const champions = rawFormat.includes('champions');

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
              gen, gameType, letsgo, champions, species, sets[0],
              clientPokemon.level, undefined, clientPokemon
            );
          }
          if (window.toID(forme) !== id) {
            const match = [];
            for (const set of sets) {
              if (set.name === forme) {
                match.push(displayRandbatsSet(
                  gen, gameType, letsgo, champions, species, set,
                  clientPokemon.level, undefined, clientPokemon
                ));
              }
            }
            if (match.length === 1) return original + match[0];
          }
          let buf = original;
          for (const set of sets) {
            buf += displayRandbatsSet(
              gen, gameType, letsgo, champions, species, set,
              clientPokemon.level, set.name, clientPokemon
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

export function parsePackedTeamSpecies(packed?: string): string[] {
  if (!packed?.trim()) return [];
  const out: string[] = [];
  for (const chunk of packed.split(']')) {
    if (!chunk.trim()) continue;
    const fields = chunk.split('|');
    const species = fields[1]?.trim() || fields[0]?.trim() || '';
    if (species) out.push(species);
  }
  return out;
}

export interface PackedTeamSet {
  name: string;
  species: string;
  item?: string;
  ability?: string;
  moves: string[];
  nature?: string;
  evs?: string;
  gender?: string;
  ivs?: string;
  shiny?: boolean;
  level?: number;
  teraType?: string;
}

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

function parsePackedSpread(raw: string | undefined, defaultVal: number): string | undefined {
  if (!raw?.trim()) return undefined;
  const parts = raw.split(',');
  const out: string[] = [];
  for (let i = 0; i < EV_STAT_KEYS.length; i++) {
    const tok = parts[i]?.trim();
    if (!tok) continue;
    const num = Number(tok);
    if (!Number.isFinite(num) || num === defaultVal) continue;
    out.push(`${num} ${EV_STAT_KEYS[i][1]}`);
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
  const out: PackedTeamSet[] = [];
  for (const chunk of packed.split(']')) {
    if (!chunk.trim()) continue;
    const f = chunk.split('|');
    const nick = f[0]?.trim() || '';
    const species = f[1]?.trim() || nick;
    if (!species) continue;
    const item = f[2]?.trim() || undefined;
    const ability = f[3]?.trim() || undefined;
    const moves = (f[4] ?? '')
      .split(',')
      .map(m => m.trim())
      .filter(Boolean);
    const nature = f[5]?.trim() || undefined;
    const evs = parsePackedSpread(f[6], 0);
    const gender = f[7]?.trim() || undefined;
    const ivs = parsePackedSpread(f[8], 31);
    const shiny = f[9]?.trim() === 'S' ? true : undefined;
    const levelRaw = f[10]?.trim();
    const levelNum = levelRaw ? Number(levelRaw) : undefined;
    const level = levelNum !== undefined && Number.isInteger(levelNum) && levelNum > 0
      ? levelNum
      : undefined;
    const extra = (f[11] ?? '').split(',');
    const teraType = extra[5]?.trim() || undefined;
    out.push({
      name: nick || species,
      species,
      ...(item ? {item} : {}),
      ...(ability ? {ability} : {}),
      moves,
      ...(nature ? {nature} : {}),
      ...(evs ? {evs} : {}),
      ...(gender ? {gender} : {}),
      ...(ivs ? {ivs} : {}),
      ...(shiny ? {shiny} : {}),
      ...(level !== undefined ? {level} : {}),
      ...(teraType ? {teraType} : {}),
    });
  }
  return out;
}

export type QualificationStatus = 'clinched' | 'eliminated' | 'contending';

export interface RoundRobinQualification {
  versionId: number;
  played: number;
  remaining: number;
  maxPossible: number;
  status: QualificationStatus;
  neededToClinch?: number;
}

export function computeRoundRobinQualification(
  entrants: readonly db.TournamentEntrantView[],
  rrPairs: readonly db.TournamentPairRecord[],
  gamesPerMatchup: number,
  sfParticipants?: ReadonlySet<number>
): Map<number, RoundRobinQualification> {
  const out = new Map<number, RoundRobinQualification>();
  const n = entrants.length;
  if (n < 2) return out;

  const playedByVer = new Map<number, number>();
  for (const p of rrPairs) {
    const tot = p.lowWins + p.highWins + p.ties;
    playedByVer.set(p.lowVersionId, (playedByVer.get(p.lowVersionId) ?? 0) + tot);
    playedByVer.set(p.highVersionId, (playedByVer.get(p.highVersionId) ?? 0) + tot);
  }
  const totalPerEntrant = (n - 1) * gamesPerMatchup;
  const rows = entrants.map(e => {
    const played = playedByVer.get(e.versionId) ?? 0;
    const remaining = Math.max(0, totalPerEntrant - played);
    return {
      versionId: e.versionId,
      points: e.points,
      played,
      remaining,
      maxPossible: e.points + remaining,
    };
  });

  if (sfParticipants && sfParticipants.size > 0) {
    for (const r of rows) {
      out.set(r.versionId, {
        versionId: r.versionId,
        played: r.played,
        remaining: r.remaining,
        maxPossible: r.maxPossible,
        status: sfParticipants.has(r.versionId) ? 'clinched' : 'eliminated',
      });
    }
    return out;
  }

  if (n <= 2) {
    for (const r of rows) {
      out.set(r.versionId, {
        versionId: r.versionId,
        played: r.played,
        remaining: r.remaining,
        maxPossible: r.maxPossible,
        status: 'clinched',
      });
    }
    return out;
  }

  for (const r of rows) {
    const otherMaxes = rows
      .filter(o => o.versionId !== r.versionId)
      .map(o => o.maxPossible)
      .sort((a, b) => b - a);
    const otherPts = rows
      .filter(o => o.versionId !== r.versionId)
      .map(o => o.points)
      .sort((a, b) => b - a);
    // Strict Top-2 clinch: at most 1 rival can reach `r.points` (so `r.points > 2nd-highest other
    // ceiling`). Strict elimination: at least 2 rivals already strictly exceed `r.maxPossible`.
    const secondOtherMax = otherMaxes[1] ?? 0;
    const secondOtherPts = otherPts[1] ?? 0;
    if (r.points > secondOtherMax) {
      out.set(r.versionId, {
        versionId: r.versionId,
        played: r.played,
        remaining: r.remaining,
        maxPossible: r.maxPossible,
        status: 'clinched',
      });
    } else if (r.maxPossible < secondOtherPts) {
      out.set(r.versionId, {
        versionId: r.versionId,
        played: r.played,
        remaining: r.remaining,
        maxPossible: r.maxPossible,
        status: 'eliminated',
      });
    } else {
      const rawNeeded = Math.max(0.5, secondOtherMax - r.points + 0.5);
      const neededToClinch = rawNeeded <= r.remaining ? rawNeeded : undefined;
      out.set(r.versionId, {
        versionId: r.versionId,
        played: r.played,
        remaining: r.remaining,
        maxPossible: r.maxPossible,
        status: 'contending',
        ...(neededToClinch !== undefined ? {neededToClinch} : {}),
      });
    }
  }
  return out;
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
  status: db.TournamentStatus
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
  // Preserve the 100-game series denominator when a Superfinal finishes early by clinching 50.5,
  // while still supporting shorter completed test/custom series.
  const total = completed && played > 0
    ? (p1Points >= 50.5 || p2Points >= 50.5 ? Math.max(100, played) : played)
    : Math.max(100, played);
  const clinchTarget = total / 2 + 0.5;
  const clinchedBy = p1Points >= clinchTarget
    ? 'p1'
    : p2Points >= clinchTarget
      ? 'p2'
      : completed && p1Points !== p2Points
        ? (p1Points > p2Points ? 'p1' : 'p2')
        : undefined;
  const p1Needed = clinchedBy || completed ? 0 : Math.max(0, clinchTarget - p1Points);
  const p2Needed = clinchedBy || completed ? 0 : Math.max(0, clinchTarget - p2Points);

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

function formatClockMmSs(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function parseLatestTurnFromLines(lines?: string[]): number | undefined {
  if (!lines || lines.length === 0) return undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.startsWith('|turn|')) {
      const n = Number(line.slice(6).trim());
      if (Number.isInteger(n) && n >= 0) return n;
    }
  }
  return undefined;
}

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
  const speciesList = parsePackedTeamSpecies(packed);
  if (speciesList.length === 0) return undefined;
  if (opts?.ownerName && packed) {
    return (
      <button
        type='button'
        className='party-minisprites party-minisprites-btn'
        data-team-packed={humanizePackedTeam(packed, opts.format)}
        data-team-owner={opts.ownerName}
        data-team-scope={opts.scope ?? 'row'}
        data-team-slot={opts.slot}
        data-team-table={opts.table !== undefined ? String(opts.table) : undefined}
        aria-expanded='false'
        title={`Inspect ${opts.ownerName} full team`}
      >
        {util.renderSpeciesMinispriteNodes(speciesList)}
      </button>
    );
  }
  return util.renderSpeciesMinisprites(speciesList);
}

function renderClockSide(
  slot: 'p1' | 'p2',
  clock: arena.BroadcastClock & {team?: string},
  timer: arena.TimerSettings,
  committed = false,
  format?: string
): util.Html {
  const pillCls = clock.thinking
    ? 'clock-pill thinking'
    : committed
      ? 'clock-pill committed'
      : 'clock-pill';
  const timeCls = clock.thinking ? 'clock-time yes' : 'clock-time';
  const incLabel = clock.incrementSeconds > 0
    ? `+${clock.incrementSeconds}s/turn`
    : `${timer.maxPerTurnSeconds}s/turn`;
  const subText = clock.thinking
    ? 'thinking…'
    : committed
      ? 'committed'
      : incLabel;
  const rem = Math.round(clock.bankSeconds);
  const bankTip = `${rem}s remaining in ${timer.startingSeconds}s bank`;
  const tip = clock.thinking
    ? `${bankTip} (currently thinking)`
    : committed
      ? `${bankTip} (choice committed, waiting for opponent)`
      : `${bankTip} (${incLabel})`;
  const teamBtn = renderPartyMinisprites(clock.team, {
    ownerName: clock.name,
    scope: 'live',
    slot,
    format,
  });
  return (
    <div className='clock-side' id={`clock-side-${slot}`}>
      <span>
        <tt>{slot.toUpperCase()}</tt> <strong id={`clock-name-${slot}`}>{clock.name}</strong>
      </span>
      {teamBtn}
      <span className={pillCls} id={`clock-pill-${slot}`} title={tip}>
        <span className={timeCls} id={`clock-${slot}`}>{formatClockMmSs(clock.bankSeconds)}</span>
        <span className='clock-sub' id={`clock-sub-${slot}`}>{subText}</span>
      </span>
    </div>
  );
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
        {norm && norm.tables.length > 0 && (
          <nav className='subnav' aria-label='Broadcast table'>
            <ul>
              {norm.tables.map((tb, idx) => {
                const tbId = `tb-${tournament.id}-${tb.table}`;
                return [
                  idx > 0 && ' — ',
                  <li>
                    <input
                      type='radio'
                      name={`table-${tournament.id}`}
                      id={tbId}
                      value={tb.table}
                      data-table-num={tb.table}
                      checked={tb.table === (selected?.table ?? 1)}
                    />
                    <label htmlFor={tbId}>
                      {tb.label}
                      {tb.idle && <> <span className='muted'>(idle)</span></>}
                    </label>
                  </li>,
                ];
              })}
            </ul>
          </nav>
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

function findLiveTableForEntrant(
  liveTables: arena.BroadcastTable[],
  slug: string,
  name: string
): arena.BroadcastTable | undefined {
  return liveTables.find(tb => (
    tb.p1?.slug === slug ||
    tb.p2?.slug === slug ||
    tb.p1?.name === name ||
    tb.p2?.name === name
  ));
}

function findLiveTableForPair(
  liveTables: arena.BroadcastTable[],
  a: {slug: string; name: string},
  b: {slug: string; name: string}
): arena.BroadcastTable | undefined {
  return liveTables.find(tb => {
    if (!tb.p1 || !tb.p2) return false;
    const p1MatchesA = tb.p1.slug === a.slug || tb.p1.name === a.name;
    const p2MatchesB = tb.p2.slug === b.slug || tb.p2.name === b.name;
    if (p1MatchesA && p2MatchesB) return true;
    const p1MatchesB = tb.p1.slug === b.slug || tb.p1.name === b.name;
    const p2MatchesA = tb.p2.slug === a.slug || tb.p2.name === a.name;
    return p1MatchesB && p2MatchesA;
  });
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
  let clinchText: string;
  if (sf.clinchedBy === 'p1') {
    clinchText = `${sf.p1.entrant.agentName} clinched`;
  } else if (sf.clinchedBy === 'p2') {
    clinchText = `${sf.p2.entrant.agentName} clinched`;
  } else if (sf.completed) {
    clinchText = 'Series tied';
  } else if (sf.p1.points === sf.p2.points) {
    clinchText = `First to ${sf.clinchTarget.toFixed(1)} · Tied, ${sf.p1.needed.toFixed(1)} needed`;
  } else {
    const leader = sf.p1.points > sf.p2.points ? sf.p1 : sf.p2;
    clinchText =
      `First to ${sf.clinchTarget.toFixed(1)} · ` +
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
          {util.raw(render.formatAgentLink(sf.p1.entrant.agentName, p1Href, true))}{' '}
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
          {util.raw(render.formatAgentLink(sf.p2.entrant.agentName, p2Href, true))}{' '}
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
          title={`Clinch threshold: ${sf.clinchTarget.toFixed(1)} pts`}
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
                  {util.raw(render.formatAgentLink(e.agentName, href, true))}{' '}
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
  const unitPlural = isMultiGame ? 'matches' : 'games';
  const maxRrGames = Math.max(1, (entrants.length - 1) * tournament.gamesPerMatchup);
  const ptsTitle =
    `Round-Robin points out of ${maxRrGames} ${unitPlural} (+1.0 per win, +0.5 per tie)`;
  const wtlTitle = isMultiGame
    ? `Best-of-${tournament.bestOf} match Wins – Ties – Losses`
    : 'Standalone individual game Wins – Ties – Losses';

  const showQualCol = tournament.status === 'running' && entrants.length > 2;
  const rrTable = (
    <div id='standings-rr' className='tour-pane'>
      <div id='standings-body'>
        <util.PaginatedTable
          head={(
            <tr>
              <th>#</th>
              <th>Agent</th>
              <th className='num' title='Tournament MAP Elo ± 95% CI'>Elo</th>
              <th className='num' title={wtlTitle}>
                W–T–L
              </th>
              <th className='num' title={ptsTitle}>Points</th>
              <th className='num' title='Sonneborn-Berger tiebreak score'>S–B</th>
              {showQualCol && (
                <th className='num' title='Mathematical Top-2 Superfinal qualification status'>
                  Qualification
                </th>
              )}
            </tr>
          )}
          pager={{
            id: 'standings-pager',
            label: 'Standings pagination',
            total: entrants.length,
            singular: 'entrant',
            plural: 'entrants',
          }}
        >
          {entrants.map((e, idx) => {
            const rankNum = e.finalRank ?? idx + 1;
            const href = render.resolveAgentHref(links, e.agentSlug, e.agentName);
            const liveTb = findLiveTableForEntrant(liveTables, e.agentSlug, e.agentName);
            const elo = Math.round(e.elo);
            const ci = Math.round(1.96 * e.se);
            const ptsStr = e.points.toFixed(1);
            const sbStr = Math.round(e.sonnebornBerger).toLocaleString('en-US');
            const qual = qualification.get(e.versionId);
            const isElim = showQualCol && qual?.status === 'eliminated';
            const rowClasses: string[] = [];
            if (isElim) rowClasses.push('secondary');
            if (idx >= util.TABLE_PAGE_SIZE) rowClasses.push('hide');

            let qualNode: util.Child;
            let qualTip: string | undefined;
            if (qual?.status === 'clinched') {
              qualNode = <span className='yes'>✓ SF</span>;
              qualTip = `Clinched Top-2 Superfinal (${e.points.toFixed(1)} pts)`;
            } else if (qual?.status === 'eliminated') {
              qualNode = <span className='muted'>✕</span>;
              qualTip = `Eliminated — max possible ${qual.maxPossible.toFixed(1)} pts`;
            } else if (qual?.neededToClinch !== undefined) {
              qualNode = <span className='muted'>+{qual.neededToClinch.toFixed(1)}</span>;
              const maxStr = qual.maxPossible.toFixed(1);
              const needStr = qual.neededToClinch.toFixed(1);
              qualTip = `Max ${maxStr} pts · needs +${needStr} to clinch Top 2`;
            } else if (qual) {
              qualNode = <span className='muted'>—</span>;
              qualTip = `Max possible ${qual.maxPossible.toFixed(1)} pts (tiebreak dependent)`;
            }

            return (
              <tr className={rowClasses.length > 0 ? rowClasses.join(' ') : undefined}>
                <td>
                  <strong>{rankNum}</strong>
                  {hasSuperfinal && rankNum <= 2 && <> <span className='muted'>SF</span></>}
                </td>
                <td>
                  {util.raw(render.formatAgentLink(e.agentName, href, !isElim))}{' '}
                  <code className='muted'>{e.version}</code>
                  {liveTb && (
                    <>
                      {' '}
                      <a
                        href='#live'
                        className='live-pill'
                        data-live-table={liveTb.table}
                        title={`Spectate live on ${liveTb.label}`}
                      >
                        {'\u25cf'} T{liveTb.table}
                      </a>
                    </>
                  )}
                </td>
                <td className='num'>
                  {!isElim ? <strong>{elo}</strong> : elo}{' '}
                  <span className='muted'>±{ci}</span>
                </td>
                <td className='num'>{e.gameWins}–{e.gameTies}–{e.gameLosses}</td>
                <td
                  className='num'
                  title={qual ? `Max possible: ${qual.maxPossible.toFixed(1)}` : undefined}
                >
                  {!isElim ? <strong>{ptsStr}</strong> : ptsStr}{' '}
                  <span className='muted'>/ {maxRrGames}</span>
                </td>
                <td className='num'>{sbStr}</td>
                {showQualCol && <td className='num' title={qualTip}>{qualNode}</td>}
              </tr>
            );
          })}
        </util.PaginatedTable>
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
                      {util.raw(render.formatAgentLink(r.ent.agentName, href, true))}{' '}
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
  const unitPlural = (bestOf ?? 1) > 1 ? 'matches' : 'games';
  const rrLiveTables = liveTables.filter(tb => tb.stage !== 'Superfinal');
  if (entrants.length < 2 || (pairs.length === 0 && rrLiveTables.length === 0)) {
    return {
      node: (
        <div id='crosstable-body'>
          <p className='empty-state muted'>No round-robin {unitPlural} completed yet.</p>
        </div>
      ),
      isEmpty: true,
    };
  }

  const pairMap = new Map<string, db.TournamentPairRecord>();
  for (const p of pairs) {
    pairMap.set(`${p.lowVersionId}:${p.highVersionId}`, p);
  }

  return {
    isEmpty: false,
    node: (
      <div id='crosstable-body'>
        <div className='table-wrap'>
          <table className='matrix'>
            <thead>
              <tr>
                <th>{'\u00a0'}</th>
                {entrants.map(e => <th>{e.agentName}</th>)}
              </tr>
            </thead>
            <tbody>
              {entrants.map(rowEnt => {
                const rowHref = render.resolveAgentHref(links, rowEnt.agentSlug, rowEnt.agentName);
                return (
                  <tr>
                    <td>
                      {util.raw(render.formatAgentLink(rowEnt.agentName, rowHref, true))}{' '}
                      <code className='muted'>{rowEnt.version}</code>
                    </td>
                    {entrants.map(colEnt => {
                      if (rowEnt.versionId === colEnt.versionId) {
                        return <td className='diag'>—</td>;
                      }
                      const liveTb = findLiveTableForPair(
                        rrLiveTables,
                        {slug: rowEnt.agentSlug, name: rowEnt.agentName},
                        {slug: colEnt.agentSlug, name: colEnt.agentName}
                      );
                      const livePill = liveTb ? (
                        <a
                          href='#live'
                          className='live-pill'
                          data-live-table={liveTb.table}
                          title={`Spectate live on ${liveTb.label}`}
                        >
                          {'\u25cf'} T{liveTb.table}
                        </a>
                      ) : undefined;

                      const lowId = Math.min(rowEnt.versionId, colEnt.versionId);
                      const highId = Math.max(rowEnt.versionId, colEnt.versionId);
                      const pair = pairMap.get(`${lowId}:${highId}`);
                      const isLow = rowEnt.versionId === lowId;
                      const wins = pair ? (isLow ? pair.lowWins : pair.highWins) : 0;
                      const losses = pair ? (isLow ? pair.highWins : pair.lowWins) : 0;
                      const ties = pair ? pair.ties : 0;
                      const total = wins + losses + ties;

                      if (total === 0) {
                        if (livePill) {
                          return <td className='center'>{livePill}</td>;
                        }
                        return <td className='muted'>—</td>;
                      }

                      const pts = wins + 0.5 * ties;
                      const scorePct = (pts / total) * 100;
                      const scoreStr = `${scorePct.toFixed(1)}%`;
                      const cls = render.heatmapClass(scorePct) || undefined;
                      const tip = `${pts.toFixed(1)} / ${total} pts`;

                      return (
                        <td className={cls} title={tip}>
                          {scorePct > 50 ? <strong>{scoreStr}</strong> : scoreStr}
                          <span className='sub'>
                            {wins}–{ties}–{losses}
                            {livePill && <> · {livePill}</>}
                          </span>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    ),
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
  const p1Won = g.outcome === 'W';
  const p2Won = g.outcome === 'L';
  if (bestOf > 1 || g.games.length > 1) {
    let s1 = 0;
    let s2 = 0;
    for (const gm of g.games) {
      if (gm.outcome === 'W') {
        s1 += 1;
      } else if (gm.outcome === 'L') {
        s2 += 1;
      } else if (gm.outcome === 'T') {
        s1 += 0.5;
        s2 += 0.5;
      }
    }
    const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
    const s1Str = fmt(s1);
    const s2Str = fmt(s2);
    const node = p1Won
      ? <><strong>{s1Str}</strong>–{s2Str}</>
      : p2Won
        ? <>{s1Str}–<strong>{s2Str}</strong></>
        : `${s1Str}–${s2Str}`;
    return {p1Won, p2Won, node};
  }
  const node = p1Won
    ? <><strong>1</strong>–0</>
    : p2Won
      ? <>0–<strong>1</strong></>
      : '½–½';
  return {p1Won, p2Won, node};
}

function renderSeriesGameCardNode(
  gm: db.TournamentGameRow,
  showGameNum: boolean,
  p1Side: render.SideDisplayLabel,
  p2Side: render.SideDisplayLabel
): util.Html {
  const end = render.formatEndReasonNode(gm.endReason ?? 'normal');
  const outcome = gm.outcome ?? 'T';
  const renderLine = (
    seat: 'P1' | 'P2',
    sideLabel: render.SideDisplayLabel,
    won: boolean,
    side: db.TournamentGamePlayerStats
  ): util.Child => {
    const labelNode = <span><tt>{seat}</tt> {render.renderSideLabelNode(sideLabel, won)}</span>;
    const orbsNode = render.renderPokemonOrbsNode(side.pokemon);
    return (
      <div className='battle-detail-line'>
        {orbsNode ? (
          <div className='battle-detail-side'>
            {labelNode}
            {orbsNode}
          </div>
        ) : labelNode}
        {render.formatGamePlayerTelemetryNode(side)}
      </div>
    );
  };
  return (
    <div className='battle-detail-card'>
      <div className='battle-detail-title'>
        <span>{showGameNum ? `Game ${gm.gameNumber}` : 'Game'}</span>
        <span className='battle-detail-sub'>
          {render.formatGameWinnerNode(outcome, p1Side, p2Side)} ·{' '}
          <tt>{gm.turns ?? 0} turns</tt>
          {end.show ? <> · {end.node}</> : undefined}
        </span>
      </div>
      {renderLine('P1', p1Side, outcome === 'W', gm.p1)}
      {renderLine('P2', p2Side, outcome === 'L', gm.p2)}
    </div>
  );
}

function renderTournamentGameDetailNode(
  g: db.TournamentGameView,
  bestOf: number,
  gameLogUrls: ReadonlyArray<string | undefined>
): util.Html {
  const completedAt = g.completedAt ?? 0;
  const isMulti = bestOf > 1 || g.games.length > 1;
  const hasReplay = gameLogUrls.some(Boolean);
  const {p1: p1Side, p2: p2Side} = render.sideDisplayLabels(g.p1, g.p2);
  const logAttrs: Record<string, string | undefined> = {};
  if (hasReplay) {
    gameLogUrls.forEach((url, idx) => {
      if (url) logAttrs[`data-g${idx + 1}-log`] = url;
    });
  }

  return (
    <div
      className='battle-detail'
      data-match-id={hasReplay ? g.id : undefined}
      data-p1-name={hasReplay ? p1Side.name : undefined}
      data-p2-name={hasReplay ? p2Side.name : undefined}
      data-p1-version={hasReplay ? p1Side.version : undefined}
      data-p2-version={hasReplay ? p2Side.version : undefined}
      {...logAttrs}
      data-total-games={hasReplay && isMulti ? String(g.games.length) : undefined}
      data-same-seats={hasReplay && isMulti ? '1' : undefined}
      data-single-game={hasReplay && !isMulti ? '1' : undefined}
    >
      <div className='battle-detail-meta'>
        <util.Time epoch={completedAt} className='muted' />
        {g.preemptions > 0 ? (
          <span>
            <span className='muted'>Preemptions:</span> <code>{g.preemptions}</code>
          </span>
        ) : undefined}
      </div>
      {isMulti ? (
        <div className={g.games.length >= 3 ? 'battle-detail-grid bo3-grid' : 'battle-detail-grid'}>
          {g.games.map(gm => renderSeriesGameCardNode(gm, true, p1Side, p2Side))}
        </div>
      ) : (
        g.games[0] ? renderSeriesGameCardNode(g.games[0], false, p1Side, p2Side) : undefined
      )}
    </div>
  );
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
                  <td>{util.raw(render.formatAgentLink(p1.name, p1Href, false))}</td>
                  <td>{util.raw(render.formatAgentLink(p2.name, p2Href, false))}</td>
                  <td>
                    <a href='#live' className='live-pill' data-live-table={tb.table}>
                      {'\u25cf'} T{tb.table}
                    </a>
                  </td>
                  <td className='num muted'>Live</td>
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
                    {util.raw(render.formatAgentLink(u.p1.agentName, p1Href, false))}{' '}
                    <code className='muted'>{u.p1.version}</code>
                  </td>
                  <td>
                    {util.raw(render.formatAgentLink(u.p2.agentName, p2Href, false))}{' '}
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
        <td>{util.raw(render.formatAgentLink(p1.name, p1Href, false))}</td>
        <td>
          {renderPartyMinisprites(p1.team, {
            ownerName: p1.name, scope: 'live', slot: 'p1', format: tournament.format,
            table: tb.table,
          }) ?? '\u00a0'}
        </td>
        <td>{util.raw(render.formatAgentLink(p2.name, p2Href, false))}</td>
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
    const singleLogRel = `${g.id}.log`;
    const singleLogUrl = resolvedLogs.has(singleLogRel)
      ? `${tourPrefix}${encodeURIComponent(singleLogRel)}`
      : undefined;
    const gameLogUrls = g.games.map(gm => {
      const gRel = `${g.id}-g${gm.gameNumber}.log`;
      if (resolvedLogs.has(gRel)) return `${tourPrefix}${encodeURIComponent(gRel)}`;
      return gm.gameNumber === 1 && g.games.length === 1 ? singleLogUrl : undefined;
    });

    const {p1Won, p2Won, node: resNode} = renderTournamentResultNode(g, tournament.bestOf);

    const p1Href = render.resolveAgentHref(links, g.p1.slug, g.p1.name);
    const p2Href = render.resolveAgentHref(links, g.p2.slug, g.p2.name);
    const completedAt = g.completedAt ?? 0;
    const rel = render.formatRelativeTime(nowSec, completedAt);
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
          <td>{util.raw(render.formatAgentLink(g.p1.name, p1Href, p1Won))}</td>
          <td>
            {renderPartyMinisprites(g.p1.team, {
              ownerName: g.p1.name, scope: 'row', slot: 'p1', format: tournament.format,
            }) ?? '\u00a0'}
          </td>
          <td>{util.raw(render.formatAgentLink(g.p2.name, p2Href, p2Won))}</td>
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
                {util.raw(render.formatAgentLink(winner.agentName, wHref, true))}{' '}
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
  const body = site.html.render(fs.readFileSync(rulesPath, 'utf8')).trim();
  if (!body) return undefined;
  return <section className='tour-rules'>{util.raw(body)}</section>;
}

function buildTournamentScript(viewerInit: unknown, pageInit: unknown): string {
  return `
  ${util.MINISPRITE_FALLBACK_SCRIPT}

  document.addEventListener('DOMContentLoaded', () => {
    if (window.__sweepMinisprites) window.__sweepMinisprites(document);
    const eventSelect = document.getElementById('event-select');
    const liveSec = document.getElementById('live');
    let tableNavWrap = document.getElementById('table-nav-wrap');
    const seriesLeftEl = document.getElementById('series-left');
    const seriesRightEl = document.getElementById('series-right');
    let clockBarEl = document.getElementById('clock-bar');
    let broadcastAiEl = document.getElementById('broadcast-ai');
    const standingsSec = document.getElementById('standings');
    const crosstableSec = document.getElementById('crosstable');
    const gamesSec = document.getElementById('games');
    const gamesTbody = document.getElementById('games-tbody');
    const gamesArchiveMeta = document.getElementById('games-archive-meta');
    const frame = document.getElementById('ps-viewer-frame');

    // Recreate empty broadcast containers if stripped by html-minifier's removeEmptyElements.
    const ensureTableNavWrap = () => {
      if (tableNavWrap) return tableNavWrap;
      if (!liveSec) return null;
      const el = document.createElement('div');
      el.id = 'table-nav-wrap';
      const bcastEl = liveSec.querySelector('.broadcast');
      if (bcastEl) liveSec.insertBefore(el, bcastEl);
      else liveSec.prepend(el);
      tableNavWrap = el;
      return el;
    };
    const ensureClockBarEl = () => {
      if (clockBarEl) return clockBarEl;
      if (!liveSec) return null;
      const bcastEl = liveSec.querySelector('.broadcast');
      if (!bcastEl) return null;
      const el = document.createElement('div');
      el.id = 'clock-bar';
      el.className = 'clock-bar hide';
      const viewerWrap = bcastEl.querySelector('.viewer-wrap');
      if (viewerWrap) bcastEl.insertBefore(el, viewerWrap);
      else bcastEl.appendChild(el);
      clockBarEl = el;
      return el;
    };
    const ensureBroadcastAiEl = () => {
      if (broadcastAiEl) return broadcastAiEl;
      if (!liveSec) return null;
      const bcastEl = liveSec.querySelector('.broadcast');
      if (!bcastEl) return null;
      const el = document.createElement('div');
      el.id = 'broadcast-ai';
      el.className = 'ai-panel hide';
      const viewerWrap = bcastEl.querySelector('.viewer-wrap');
      if (viewerWrap) bcastEl.insertBefore(el, viewerWrap);
      else bcastEl.appendChild(el);
      broadcastAiEl = el;
      return el;
    };

    const initialViewer = ${render.safeInlineJson(viewerInit)};
    const pageInit = ${render.safeInlineJson(pageInit)} || {};

    const tournamentId = String(pageInit.tournamentId || '');
    const bestOf = Math.max(1, Number(pageInit.bestOf) || 1);
    const isMultiGame = bestOf > 1;
    const unitSingular = isMultiGame ? 'match' : 'game';
    const unitPlural = isMultiGame ? 'matches' : 'games';
    const gamesPerMatchup = Number(pageInit.gamesPerMatchup) || 1;
    const startingBankSeconds = Number(pageInit.startingBankSeconds) || 150;
    const maxTurnSeconds = Number(pageInit.maxTurnSeconds) || 150;
    const isVgcTimer = Boolean(pageInit.isVgcTimer);
    const agentLinks = pageInit.agentLinks || {};
    let status = pageInit.status || 'scheduled';
    let hasSuperfinal = Boolean(pageInit.hasSuperfinal);
    let completedGames = Number(pageInit.completedGames) || 0;
    let archiveHref = pageInit.archiveHref;
    let standings = Array.isArray(pageInit.standings) ? pageInit.standings : [];
    let crosstable = Array.isArray(pageInit.crosstable) ? pageInit.crosstable : [];
    let broadcast = pageInit.broadcast;
    const parseTableHash = () => {
      const m = /^#table=(\\d+)$/i.exec(window.location.hash || '');
      if (!m) return undefined;
      const num = Number(m[1]);
      return Number.isInteger(num) && num >= 1 ? num : undefined;
    };
    let pendingHashTable = parseTableHash();
    let explicitTableSelection = pendingHashTable !== undefined;
    let selectedTable = Number(pageInit.selectedTable) || 1;
    let viewerReady = false;
    let pendingPayload = initialViewer;
    const clockStateByTable = new Map();

    ${render.buildBattleDetailClientJs()}

    const formatClockMmSs = seconds => {
      const s = Math.max(0, Math.round(seconds));
      const mm = String(Math.floor(s / 60)).padStart(2, '0');
      const ss = String(s % 60).padStart(2, '0');
      return mm + ':' + ss;
    };

    const formatAgentLink = (name, slug, bold) => {
      const inner = bold ? '<strong>' + esc(name) + '</strong>' : esc(name);
      const href = resolveAgentHref(slug, pageInit.ladderHash);
      return href ? '<a href="' + esc(href) + '" class="subtle">' + inner + '</a>' : inner;
    };

    const speciesToSlug = species => String(species || '')
      .trim()
      .toLowerCase()
      .replace(/♀/g, '-f')
      .replace(/♂/g, '-m')
      .replace(/['’.]/g, '')
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');

    const parsePackedSpecies = packed => {
      if (!packed || !String(packed).trim()) return [];
      const out = [];
      for (const chunk of String(packed).split(']')) {
        if (!chunk.trim()) continue;
        const fields = chunk.split('|');
        const sp = (fields[1] && fields[1].trim()) || (fields[0] && fields[0].trim()) || '';
        if (sp) out.push(sp);
      }
      return out;
    };

    const speciesToAbbr = species =>
      String(species || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || '?';

    const EV_STAT_NAMES = ['HP', 'Atk', 'Def', 'SpA', 'SpD', 'Spe'];
    const fmtSpread = (raw, def) => {
      if (!raw || !String(raw).trim()) return '';
      const parts = String(raw).split(',');
      const out = [];
      for (let i = 0; i < EV_STAT_NAMES.length; i++) {
        const tok = parts[i] && parts[i].trim();
        if (!tok) continue;
        const n = Number(tok);
        if (!Number.isFinite(n) || n === def) continue;
        out.push(n + ' ' + EV_STAT_NAMES[i]);
      }
      return out.join(' / ');
    };

    const parsePackedTeamSets = packed => {
      if (!packed || !String(packed).trim()) return [];
      const out = [];
      for (const chunk of String(packed).split(']')) {
        if (!chunk.trim()) continue;
        const f = chunk.split('|');
        const nick = (f[0] && f[0].trim()) || '';
        const species = (f[1] && f[1].trim()) || nick;
        if (!species) continue;
        const item = (f[2] && f[2].trim()) || '';
        const ability = (f[3] && f[3].trim()) || '';
        const moves = (f[4] || '').split(',').map(m => m.trim()).filter(Boolean);
        const nature = (f[5] && f[5].trim()) || '';
        const evs = fmtSpread(f[6], 0);
        const gender = (f[7] && f[7].trim()) || '';
        const ivs = fmtSpread(f[8], 31);
        const shiny = (f[9] && f[9].trim()) === 'S';
        const levelRaw = (f[10] && f[10].trim()) || '';
        const level = levelRaw && Number.isInteger(Number(levelRaw)) ? Number(levelRaw) : undefined;
        const extra = (f[11] || '').split(',');
        const teraType = (extra[5] && extra[5].trim()) || '';
        out.push({
          name: nick || species,
          species,
          item,
          ability,
          moves,
          nature,
          evs,
          gender,
          ivs,
          shiny,
          level,
          teraType,
        });
      }
      return out;
    };

    const formatPokepaste = sets => sets.map(s => {
      const head = (s.name !== s.species ? (s.name + ' (' + s.species + ')') : s.species) +
        (s.gender ? (' (' + s.gender + ')') : '') +
        (s.item ? (' @ ' + s.item) : '');
      const lines = [head];
      if (s.ability) lines.push('Ability: ' + s.ability);
      if (s.level !== undefined) lines.push('Level: ' + s.level);
      if (s.shiny) lines.push('Shiny: Yes');
      if (s.teraType) lines.push('Tera Type: ' + s.teraType);
      if (s.evs) lines.push('EVs: ' + s.evs);
      if (s.nature) lines.push(s.nature + ' Nature');
      if (s.ivs) lines.push('IVs: ' + s.ivs);
      for (const mv of s.moves) lines.push('- ' + mv);
      return lines.join('\\n');
    }).join('\\n\\n');

    const renderTeamSheetHtml = (ownerName, packed) => {
      const sets = parsePackedTeamSets(packed);
      if (sets.length === 0) return '';
      const paste = formatPokepaste(sets);
      const cards = sets.slice(0, 6).map(s => {
        const title = (s.name !== s.species ? (s.name + ' (' + s.species + ')') : s.species) +
          (s.gender ? (' (' + s.gender + ')') : '') +
          (s.shiny ? ' ★' : '') +
          (s.level !== undefined ? (' · Lv. ' + s.level) : '');
        const meta = [];
        if (s.item) meta.push('@ ' + s.item);
        if (s.ability) meta.push(s.ability);
        if (s.teraType) meta.push('Tera ' + s.teraType);
        const spread = [
          s.nature ? (s.nature + ' Nature') : '',
          s.evs ? ('EVs: ' + s.evs) : '',
          s.ivs ? ('IVs: ' + s.ivs) : '',
        ].filter(Boolean).join(' · ');
        return '<div class="team-sheet-card">' +
          '<div class="team-sheet-mon">' + esc(title) + '</div>' +
          (meta.length ? '<div class="team-sheet-meta">' + esc(meta.join(' · ')) + '</div>' : '') +
          (spread ? '<div class="team-sheet-meta">' + esc(spread) + '</div>' : '') +
          (s.moves.length
            ? '<div class="team-sheet-moves">' + esc(s.moves.join(' / ')) + '</div>'
            : '') +
        '</div>';
      }).join('');
      return '<div class="team-sheet-head">' +
        '<strong>' + esc(ownerName) + ' — Team</strong>' +
        '<span class="team-sheet-actions">' +
          '<button type="button" class="pager-btn copy-pokepaste-btn" data-pokepaste="' +
            esc(paste) + '">Copy Team</button>' +
          '<button type="button" class="link-btn close-team-sheet-btn">Close</button>' +
        '</span>' +
      '</div>' +
      '<div class="team-sheet-grid">' + cards + '</div>';
    };

    const renderPartyMinisprites = (packed, opts) => {
      const list = parsePackedSpecies(packed);
      if (list.length === 0) return '';
      const spans = list.slice(0, 6).map(sp => {
        const slug = speciesToSlug(sp);
        if (!slug) return '';
        const abbr = speciesToAbbr(sp);
        const src = 'https://www.smogon.com/forums/media/minisprites/' + slug + '.png';
        return '<span title="' + esc(sp) + '" data-mon="' + esc(abbr) + '">' +
          '<img src="' + esc(src) + '" alt="' + esc(sp) + '" title="' + esc(sp) + '"></span>';
      }).join('');
      if (opts && opts.ownerName && packed) {
        return '<button type="button" class="party-minisprites party-minisprites-btn" ' +
          'data-team-packed="' + esc(packed) + '" data-team-owner="' + esc(opts.ownerName) +
          '" data-team-scope="' + esc(opts.scope || 'row') +
          (opts.slot ? ('" data-team-slot="' + esc(opts.slot)) : '') +
          (opts.table !== undefined ? ('" data-team-table="' + esc(String(opts.table))) : '') +
          '" aria-expanded="false" title="Inspect ' + esc(opts.ownerName) +
          ' full team">' + spans + '</button>';
      }
      return '<span class="party-minisprites">' + spans + '</span>';
    };

    const heatmapClass = scorePct => {
      if (scorePct > 80) return 'hm-w4';
      if (scorePct > 70) return 'hm-w3';
      if (scorePct > 60) return 'hm-w2';
      if (scorePct > 50) return 'hm-w1';
      if (scorePct < 20) return 'hm-l4';
      if (scorePct < 30) return 'hm-l3';
      if (scorePct < 40) return 'hm-l2';
      if (scorePct < 50) return 'hm-l1';
      return '';
    };

    const parseLatestTurn = lines => {
      if (!Array.isArray(lines) || lines.length === 0) return undefined;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = String(lines[i] || '');
        if (line.indexOf('|turn|') === 0) {
          const n = Number(line.slice(6).trim());
          if (Number.isInteger(n) && n >= 0) return n;
        }
      }
      return undefined;
    };

    const getTables = () =>
      (broadcast && Array.isArray(broadcast.tables)) ? broadcast.tables : [];

    const getLiveTables = () =>
      getTables().filter(tb => !tb.idle && tb.live !== false && tb.p1 && tb.p2);

    const getTable = num => getTables().find(tb => tb.table === num);

    const findLiveTableForEntrant = (liveTbs, slug, name) =>
      liveTbs.find(tb => (
        (tb.p1 && (tb.p1.slug === slug || tb.p1.name === name)) ||
        (tb.p2 && (tb.p2.slug === slug || tb.p2.name === name))
      ));

    const findLiveTableForPair = (liveTbs, a, b) =>
      liveTbs.find(tb => {
        if (!tb.p1 || !tb.p2) return false;
        const p1A = tb.p1.slug === a.slug || tb.p1.name === a.name;
        const p2B = tb.p2.slug === b.slug || tb.p2.name === b.name;
        if (p1A && p2B) return true;
        const p1B = tb.p1.slug === b.slug || tb.p1.name === b.name;
        const p2A = tb.p2.slug === a.slug || tb.p2.name === a.name;
        return p1B && p2A;
      });

    window.addEventListener('message', ev => {
      if (!frame || ev.source !== frame.contentWindow) return;
      const data = ev.data;
      if (!data || typeof data !== 'object' || data.type !== 'ready') return;
      viewerReady = true;
      syncFramePrefs(frame);
      if (
        pendingPayload &&
        Array.isArray(pendingPayload.lines) &&
        pendingPayload.lines.length > 0
      ) {
        postToFrame(frame, {
          type: 'load',
          lines: pendingPayload.lines,
          p1Lines: pendingPayload.p1Lines,
          p2Lines: pendingPayload.p2Lines,
          p1Pokemon: pendingPayload.p1Pokemon,
          p2Pokemon: pendingPayload.p2Pokemon,
          live: Boolean(pendingPayload.live),
          side: pendingPayload.side || 'p1',
        });
      }
    });

    const syncSideClock = (prevSide, clock, sameDecision, nowMillis) => {
      if (!clock || !clock.thinking) return undefined;
      const bank = Number(clock.bankSeconds) || 0;
      if (sameDecision && prevSide && prevSide.bankSeconds === bank) {
        return prevSide;
      }
      return {bankSeconds: bank, syncMillis: nowMillis};
    };

    const syncTableClock = (tb, nowMillis, forceReset) => {
      if (!tb || typeof tb.table !== 'number') return;
      const isLive = !tb.idle && tb.live !== false && Boolean(tb.p1 && tb.p2);
      if (!isLive) {
        clockStateByTable.delete(tb.table);
        return;
      }
      const turn = parseLatestTurn(tb.lines);
      const pauseBank = isVgcTimer && (turn === undefined || turn === 0);
      const lineCount = Array.isArray(tb.lines) ? tb.lines.length : 0;
      const prev = clockStateByTable.get(tb.table);
      const sameDecision = Boolean(
        !forceReset &&
        prev &&
        (prev.gameId || '') === (tb.gameId || '') &&
        (prev.game || 1) === (tb.game || 1) &&
        prev.turn === turn &&
        prev.lineCount === lineCount
      );
      clockStateByTable.set(tb.table, {
        gameId: tb.gameId || '',
        game: tb.game || 1,
        turn,
        lineCount,
        p1: pauseBank ? undefined : syncSideClock(prev && prev.p1, tb.p1, sameDecision, nowMillis),
        p2: pauseBank ? undefined : syncSideClock(prev && prev.p2, tb.p2, sameDecision, nowMillis),
      });
    };

    const syncAllTableClocks = (nowMillis, forceReset) => {
      const seen = new Set();
      for (const tb of getTables()) {
        seen.add(tb.table);
        syncTableClock(tb, nowMillis, forceReset);
      }
      for (const tableNum of Array.from(clockStateByTable.keys())) {
        if (!seen.has(tableNum)) clockStateByTable.delete(tableNum);
      }
    };

    syncAllTableClocks(Date.now(), false);

    const displayedBankSeconds = (tableState, slot, clock, nowMillis) => {
      const active = tableState && tableState[slot];
      if (!active || !clock || !clock.thinking) return Number(clock.bankSeconds) || 0;
      const elapsed = Math.floor((nowMillis - active.syncMillis) / 1000);
      return Math.max(0, Math.round(active.bankSeconds - elapsed));
    };

    const renderClockSideHtml = (slot, clock, committed, bankSeconds) => {
      const pillCls = clock.thinking
        ? 'clock-pill thinking'
        : committed
          ? 'clock-pill committed'
          : 'clock-pill';
      const timeCls = clock.thinking ? 'clock-time yes' : 'clock-time';
      const incLabel = clock.incrementSeconds > 0
        ? ('+' + clock.incrementSeconds + 's/turn')
        : (maxTurnSeconds + 's/turn');
      const subText = clock.thinking
        ? 'thinking…'
        : committed
          ? 'committed'
          : incLabel;
      const rem = Math.round(bankSeconds);
      const tip = clock.thinking
        ? (rem + 's remaining in ' + startingBankSeconds + 's bank (currently thinking)')
        : committed
          ? (rem + 's remaining in ' + startingBankSeconds +
            's bank (choice committed, waiting for opponent)')
          : (rem + 's remaining in ' + startingBankSeconds + 's bank (' + incLabel + ')');
      const teamBtn = renderPartyMinisprites(clock.team, {
        ownerName: clock.name,
        scope: 'live',
        slot,
      });
      return '<div class="clock-side" id="clock-side-' + slot + '">' +
        '<span><tt>' + slot.toUpperCase() + '</tt> <strong id="clock-name-' + slot + '">' +
        esc(clock.name) + '</strong></span>' +
        teamBtn +
        '<span class="' + pillCls + '" id="clock-pill-' + slot + '" title="' + esc(tip) + '">' +
        '<span class="' + timeCls + '" id="clock-' + slot + '">' +
        formatClockMmSs(bankSeconds) + '</span>' +
        '<span class="clock-sub" id="clock-sub-' + slot + '">' + esc(subText) + '</span>' +
        '</span></div>';
    };

    const closeLiveTeamSheet = () => {
      const drawer = document.getElementById('live-team-sheet');
      if (drawer) {
        drawer.classList.add('hide');
        drawer.dataset.openKey = '';
      }
      document.querySelectorAll(
        '#clock-bar .party-minisprites-btn, #games-tbody tr.live-game-row .party-minisprites-btn'
      ).forEach(b => b.setAttribute('aria-expanded', 'false'));
    };

    const renderClocks = (tb, nowMillis = Date.now()) => {
      const bar = ensureClockBarEl();
      if (!bar) return;
      if (!tb || tb.idle || !tb.p1 || !tb.p2) {
        bar.classList.add('hide');
        bar.innerHTML = '';
        closeLiveTeamSheet();
        return;
      }
      const isLive = tb.live !== false;
      const state = isLive ? clockStateByTable.get(tb.table) : undefined;
      const p1Bank = displayedBankSeconds(state, 'p1', tb.p1, nowMillis);
      const p2Bank = displayedBankSeconds(state, 'p2', tb.p2, nowMillis);
      const p1Committed = isLive && !tb.p1.thinking && Boolean(tb.p2.thinking);
      const p2Committed = isLive && !tb.p2.thinking && Boolean(tb.p1.thinking);
      bar.classList.remove('hide');
      bar.innerHTML =
        renderClockSideHtml('p1', tb.p1, p1Committed, p1Bank) +
        renderClockSideHtml('p2', tb.p2, p2Committed, p2Bank);
    };

    const renderBroadcastAi = tb => {
      const el = ensureBroadcastAiEl();
      if (!el) return;
      if (!tb || tb.idle || !tb.p1 || !tb.p2) {
        el.innerHTML = '';
        el.classList.add('hide');
        return;
      }
      const html = renderAiPanelHtml(
        tb.p1.name,
        tb.p2.name,
        tb.p1.info,
        tb.p2.info,
        tb.winHistory,
        {metric: el.dataset.aiMetric}
      );
      el.innerHTML = html;
      el.classList.toggle('hide', !html);
    };

    const renderTableNav = () => {
      const wrap = ensureTableNavWrap();
      if (!wrap) return;
      const tables = getTables();
      if (tables.length === 0) {
        wrap.innerHTML = '';
        return;
      }
      const items = tables.map((tb, idx) => {
        const sep = idx > 0 ? '\\n        —\\n        ' : '';
        const checked = tb.table === selectedTable ? ' checked' : '';
        const tbId = 'tb-' + esc(tournamentId) + '-' + tb.table;
        const labelHtml = tb.idle
          ? (esc(tb.label) + ' <span class="muted">(idle)</span>')
          : esc(tb.label);
        return sep + '<li><input type="radio" name="table-' + esc(tournamentId) +
          '" id="' + tbId + '" value="' + tb.table + '" data-table-num="' +
          tb.table + '"' + checked + '><label for="' + tbId + '">' + labelHtml + '</label></li>';
      }).join('');
      wrap.innerHTML = '<nav class="subnav" aria-label="Broadcast table"><ul>' +
        items + '</ul></nav>';
    };

    const renderSeriesRightForTable = tb => {
      const base = (tb && tb.seriesRightHtml) ? tb.seriesRightHtml : '<span class="muted">—</span>';
      if (tb && (tb.idle || tb.live === false)) {
        const other = getLiveTables().find(x => x.table !== tb.table);
        if (other) {
          return base + ' · <a href="#live" class="live-pill" data-live-table="' +
            other.table + '">&#9679; Watch T' + other.table + '</a>';
        }
      }
      return base;
    };

    const showLiveTable = (tableNum, scroll, updateHash) => {
      const tables = getTables();
      if (tables.length === 0 || !liveSec) return;
      const tb = getTable(tableNum) || tables[0];
      if (!tb) return;
      if (tb.table !== selectedTable) closeLiveTeamSheet();
      selectedTable = tb.table;
      liveSec.classList.remove('hide');
      renderTableNav();
      if (seriesLeftEl) {
        seriesLeftEl.innerHTML = tb.seriesLeftHtml || esc(tb.label);
      }
      if (seriesRightEl) {
        seriesRightEl.innerHTML = renderSeriesRightForTable(tb);
      }
      renderClocks(tb);
      renderBroadcastAi(tb);
      const lines = Array.isArray(tb.lines) ? tb.lines : [];
      const p1Lines = Array.isArray(tb.p1Lines) ? tb.p1Lines : undefined;
      const p2Lines = Array.isArray(tb.p2Lines) ? tb.p2Lines : undefined;
      const p1Pokemon = tb.p1 && Array.isArray(tb.p1.pokemon) ? tb.p1.pokemon : undefined;
      const p2Pokemon = tb.p2 && Array.isArray(tb.p2.pokemon) ? tb.p2.pokemon : undefined;
      const isLive = !tb.idle && tb.live !== false;
      pendingPayload = {lines, p1Lines, p2Lines, p1Pokemon, p2Pokemon, live: isLive, side: 'p1'};
      if (frame && !frame.getAttribute('src')) {
        frame.setAttribute('src', '/arena/viewer/');
      }
      if (viewerReady) {
        postToFrame(frame, {type: 'load', ...pendingPayload});
      }
      if (updateHash && window.history && typeof window.history.replaceState === 'function') {
        const nextHash = '#table=' + tb.table;
        if (window.location.hash !== nextHash) {
          window.history.replaceState(null, '', nextHash);
        }
      }
      if (scroll) {
        liveSec.scrollIntoView({behavior: scroll === 'auto' ? 'auto' : 'smooth'});
      }
    };

    const applyTableHash = scrollMode => {
      const hashNum = parseTableHash();
      if (hashNum === undefined) return;
      explicitTableSelection = true;
      if (getTable(hashNum)) {
        pendingHashTable = undefined;
        showLiveTable(hashNum, scrollMode, false);
      } else {
        pendingHashTable = hashNum;
      }
    };
    if (pendingHashTable !== undefined) {
      applyTableHash('auto');
    }
    window.addEventListener('hashchange', () => {
      applyTableHash('smooth');
    });

    ${util.UPDATE_TABLE_PAGER_SCRIPT}
    const pageSize = ${util.TABLE_PAGE_SIZE};
    let standingsPage = 1;
    let gamesPage = 1;
    let gamesFetchSeq = 0;
    let page1Dirty = false;
    let savedPage1CompletedHtml = '';
    if (gamesTbody) {
      const initCompleted = gamesTbody.querySelectorAll('tr[data-game-id]');
      if (initCompleted.length > completedGames) completedGames = initCompleted.length;
      const initParts = [];
      initCompleted.forEach(row => {
        const cloneRow = row.cloneNode(true);
        cloneRow.classList.remove('expanded', 'hide');
        cloneRow.setAttribute('aria-expanded', 'false');
        initParts.push(cloneRow.outerHTML);
        const detail = row.nextElementSibling;
        if (detail && detail.classList.contains('battle-detail-row')) {
          const cloneDetail = detail.cloneNode(true);
          cloneDetail.classList.add('hide');
          initParts.push(cloneDetail.outerHTML);
        }
      });
      savedPage1CompletedHtml = initParts.join('');
    }

    const formatLocalDateHtml = ts => {
      if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '—';
      return '<time data-epoch="' + ts + '" data-fmt="date" title="' +
        esc('Submitted ' + localTimestamp(ts)) + '">' + esc(pkmnTime.date(ts)) + '</time>';
    };
    const entrantSubmittedByVer = new Map();
    if (Array.isArray(pageInit.entrants)) {
      for (const e of pageInit.entrants) {
        if (e && e.versionId && e.submittedAt) {
          entrantSubmittedByVer.set(e.versionId, e.submittedAt);
        }
      }
    }

    const renderStandings = () => {
      if (standingsSec) {
        const h3Link = standingsSec.querySelector('h3 a');
        if (h3Link) h3Link.textContent = status === 'scheduled' ? 'Entrants' : 'Standings';
      }
      if (gamesSec) {
        gamesSec.classList.toggle('hide', status === 'scheduled');
      }
      const bodyEl = document.getElementById('standings-body');
      if (!bodyEl || !Array.isArray(standings) || standings.length === 0) return;
      const total = standings.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      if (standingsPage > totalPages) standingsPage = totalPages;
      if (standingsPage < 1) standingsPage = 1;
      const start = (standingsPage - 1) * pageSize;

      if (status === 'scheduled') {
        const ordered = [...standings].sort((a, b) => {
          const sa = a.submittedAt || entrantSubmittedByVer.get(a.versionId) || 0;
          const sb = b.submittedAt || entrantSubmittedByVer.get(b.versionId) || 0;
          return sa - sb || (a.rank || 0) - (b.rank || 0);
        });
        const rows = ordered.map((e, idx) => {
          const hideAttr = (idx < start || idx >= start + pageSize) ? ' class="hide"' : '';
          const subTs = e.submittedAt || entrantSubmittedByVer.get(e.versionId);
          return '<tr' + hideAttr + '>' +
            '<td><strong>' + (idx + 1) + '</strong></td>' +
            '<td>' + formatAgentLink(e.name, e.slug, true) +
            ' <code class="muted">' + esc(e.version) + '</code></td>' +
            '<td class="num muted">' + formatLocalDateHtml(subTs) + '</td>' +
            '</tr>';
        }).join('');
        bodyEl.innerHTML = '<div class="table-wrap"><table><thead><tr>' +
          '<th>#</th><th>Agent</th><th class="num">Submitted</th>' +
          '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
          ${JSON.stringify(String(
            <util.TablePager
              id='standings-pager'
              label='Entrants pagination'
              total={0}
              singular='entrant'
              plural='entrants'
            />
          ))};
        updateTablePager(
          document.getElementById('standings-pager'),
          standingsPage,
          total,
          pageSize
        );
        return;
      }

      const liveTbs = getLiveTables();
      const maxRrGames = Math.max(1, (standings.length - 1) * gamesPerMatchup);
      const showQualCol = status === 'running' && standings.length > 2;
      const qualByVer = new Map();
      if (showQualCol) {
        const rrPairs = Array.isArray(crosstable)
          ? crosstable.filter(p => p.stage !== 'Superfinal')
          : [];
        const sfPairs = Array.isArray(crosstable)
          ? crosstable.filter(p => p.stage === 'Superfinal')
          : [];
        const sfParts = new Set();
        for (const p of sfPairs) {
          if (p.low) sfParts.add(p.low.versionId);
          if (p.high) sfParts.add(p.high.versionId);
        }
        const playedByVer = new Map();
        for (const p of rrPairs) {
          const tot = (p.lowWins || 0) + (p.highWins || 0) + (p.ties || 0);
          if (p.low) {
            playedByVer.set(p.low.versionId, (playedByVer.get(p.low.versionId) || 0) + tot);
          }
          if (p.high) {
            playedByVer.set(p.high.versionId, (playedByVer.get(p.high.versionId) || 0) + tot);
          }
        }
        const qRows = standings.map(e => {
          const pts = Number(e.points || 0);
          const played = playedByVer.get(e.versionId) || 0;
          const remaining = Math.max(0, maxRrGames - played);
          return {versionId: e.versionId, points: pts, remaining, maxPossible: pts + remaining};
        });
        for (const r of qRows) {
          if (sfParts.size > 0) {
            qualByVer.set(r.versionId, {
              maxPossible: r.maxPossible,
              status: sfParts.has(r.versionId) ? 'clinched' : 'eliminated',
            });
            continue;
          }
          const otherMaxes = qRows
            .filter(o => o.versionId !== r.versionId)
            .map(o => o.maxPossible)
            .sort((a, b) => b - a);
          const otherPts = qRows
            .filter(o => o.versionId !== r.versionId)
            .map(o => o.points)
            .sort((a, b) => b - a);
          const secondOtherMax = otherMaxes[1] ?? 0;
          const secondOtherPts = otherPts[1] ?? 0;
          if (r.points > secondOtherMax) {
            qualByVer.set(r.versionId, {maxPossible: r.maxPossible, status: 'clinched'});
          } else if (r.maxPossible < secondOtherPts) {
            qualByVer.set(r.versionId, {maxPossible: r.maxPossible, status: 'eliminated'});
          } else {
            const rawNeeded = Math.max(0.5, secondOtherMax - r.points + 0.5);
            qualByVer.set(r.versionId, {
              maxPossible: r.maxPossible,
              status: 'contending',
              neededToClinch: rawNeeded <= r.remaining ? rawNeeded : undefined,
            });
          }
        }
      }
      const rows = standings.map((e, idx) => {
        const rankNum = e.rank || (idx + 1);
        const sfBadge = (hasSuperfinal && rankNum <= 2) ? ' <span class="muted">SF</span>' : '';
        const liveTb = findLiveTableForEntrant(liveTbs, e.slug, e.name);
        const liveBadge = liveTb
          ? ' <a href="#live" class="live-pill" data-live-table="' + liveTb.table +
            '" title="Spectate live on ' + esc(liveTb.label) + '">&#9679; T' +
            liveTb.table + '</a>'
          : '';
        const qual = showQualCol ? qualByVer.get(e.versionId) : undefined;
        const isElim = Boolean(showQualCol && qual && qual.status === 'eliminated');
        const agentHtml = formatAgentLink(e.name, e.slug, !isElim) +
          ' <code class="muted">' + esc(e.version) + '</code>' + liveBadge;
        const elo = Math.round(e.elo);
        const ci = Math.round(e.ci95);
        const ptsStr = Number(e.points || 0).toFixed(1);
        const sbStr = Math.round(e.sonnebornBerger || 0).toLocaleString('en-US');
        const rowCls = [];
        if (isElim) rowCls.push('secondary');
        if (idx < start || idx >= start + pageSize) rowCls.push('hide');
        const trAttr = rowCls.length > 0 ? ' class="' + rowCls.join(' ') + '"' : '';
        let qualCell = '';
        if (showQualCol) {
          let qHtml = '';
          let qTip = '';
          if (qual && qual.status === 'clinched') {
            qHtml = '<span class="yes">✓ SF</span>';
            qTip = 'Clinched Top-2 Superfinal (' + ptsStr + ' pts)';
          } else if (qual && qual.status === 'eliminated') {
            qHtml = '<span class="muted">✕</span>';
            qTip = 'Eliminated — max possible ' + qual.maxPossible.toFixed(1) + ' pts';
          } else if (qual && qual.neededToClinch !== undefined) {
            qHtml = '<span class="muted">+' + qual.neededToClinch.toFixed(1) + '</span>';
            qTip = 'Max ' + qual.maxPossible.toFixed(1) + ' pts · needs +' +
              qual.neededToClinch.toFixed(1) + ' to clinch Top 2';
          } else if (qual) {
            qHtml = '<span class="muted">—</span>';
            qTip = 'Max possible ' + qual.maxPossible.toFixed(1) + ' pts (tiebreak dependent)';
          }
          qualCell = '<td class="num"' + (qTip ? ' title="' + esc(qTip) + '"' : '') + '>' +
            qHtml + '</td>';
        }
        const ptsTitleAttr = qual
          ? ' title="Max possible: ' + qual.maxPossible.toFixed(1) + '"'
          : '';
        return '<tr' + trAttr + '>' +
          '<td><strong>' + rankNum + '</strong>' + sfBadge + '</td>' +
          '<td>' + agentHtml + '</td>' +
          '<td class="num">' + (!isElim ? '<strong>' + elo + '</strong>' : elo) +
          ' <span class="muted">±' + ci + '</span></td>' +
          '<td class="num">' + e.wins + '–' + e.ties + '–' + e.losses + '</td>' +
          '<td class="num"' + ptsTitleAttr + '>' +
          (!isElim ? '<strong>' + ptsStr + '</strong>' : ptsStr) +
          ' <span class="muted">/ ' + maxRrGames + '</span></td>' +
          '<td class="num">' + sbStr + '</td>' +
          qualCell +
          '</tr>';
      }).join('');

      const ptsTitle = 'Round-Robin points out of ' + maxRrGames +
        ' ' + unitPlural + ' (+1.0 per win, +0.5 per tie)';
      const wtlTitle = isMultiGame
        ? ('Best-of-' + bestOf + ' match Wins – Ties – Losses')
        : 'Standalone individual game Wins – Ties – Losses';
      const qualHeader = showQualCol
        ? '<th class="num" title="Mathematical Top-2 Superfinal qualification status">' +
          'Qualification</th>'
        : '';
      bodyEl.innerHTML = '<div class="table-wrap"><table><thead><tr>' +
        '<th>#</th><th>Agent</th>' +
        '<th class="num" title="Tournament MAP Elo ± 95% CI">Elo</th>' +
        '<th class="num" title="' + esc(wtlTitle) + '">W–T–L</th>' +
        '<th class="num" title="' + esc(ptsTitle) + '">Points</th>' +
        '<th class="num" title="Sonneborn-Berger tiebreak score">S–B</th>' +
        qualHeader +
        '</tr></thead><tbody>' + rows + '</tbody></table></div>' +
        ${JSON.stringify(String(
          <util.TablePager
            id='standings-pager'
            label='Standings pagination'
            total={0}
            singular='entrant'
            plural='entrants'
          />
        ))};
      updateTablePager(document.getElementById('standings-pager'), standingsPage, total, pageSize);
    };

    const renderCrosstable = () => {
      const bodyEl = document.getElementById('crosstable-body');
      if (!bodyEl || !crosstableSec) return;
      const rrPairs = Array.isArray(crosstable)
        ? crosstable.filter(p => p.stage !== 'Superfinal')
        : [];
      const rrLiveTbs = getLiveTables().filter(tb => tb.stage !== 'Superfinal');
      const order = standings.length >= 2 ? standings : (pageInit.entrants || []);
      if (order.length < 2 || (rrPairs.length === 0 && rrLiveTbs.length === 0)) {
        crosstableSec.classList.add('hide');
        bodyEl.innerHTML = '<p class="empty-state muted">No round-robin ' + unitPlural +
          ' completed yet.</p>';
        return;
      }

      crosstableSec.classList.remove('hide');
      const pairMap = new Map();
      for (const p of rrPairs) {
        pairMap.set(p.low.versionId + ':' + p.high.versionId, p);
      }

      const colHeaders = order.map(e => '<th>' + esc(e.name) + '</th>').join('');
      const bodyRows = order.map(rowEnt => {
        const rowLabel = formatAgentLink(rowEnt.name, rowEnt.slug, true) +
          ' <code class="muted">' + esc(rowEnt.version) + '</code>';
        const cells = order.map(colEnt => {
          if (rowEnt.versionId === colEnt.versionId) {
            return '<td class="diag">—</td>';
          }
          const liveTb = findLiveTableForPair(
            rrLiveTbs,
            {slug: rowEnt.slug, name: rowEnt.name},
            {slug: colEnt.slug, name: colEnt.name}
          );
          const livePill = liveTb
            ? '<a href="#live" class="live-pill" data-live-table="' + liveTb.table +
              '" title="Spectate live on ' + esc(liveTb.label) + '">&#9679; T' +
              liveTb.table + '</a>'
            : '';

          const lowId = Math.min(rowEnt.versionId, colEnt.versionId);
          const highId = Math.max(rowEnt.versionId, colEnt.versionId);
          const pair = pairMap.get(lowId + ':' + highId);
          const isLow = rowEnt.versionId === lowId;
          const wins = pair ? (isLow ? pair.low.wins : pair.high.wins) : 0;
          const losses = pair ? (isLow ? pair.high.wins : pair.low.wins) : 0;
          const ties = pair ? pair.ties : 0;
          const total = wins + losses + ties;

          if (total === 0) {
            return livePill
              ? '<td class="center">' + livePill + '</td>'
              : '<td class="muted">—</td>';
          }

          const pts = wins + 0.5 * ties;
          const scorePct = (pts / total) * 100;
          const scoreStr = scorePct.toFixed(1) + '%';
          const scoreHtml = scorePct > 50 ? '<strong>' + scoreStr + '</strong>' : scoreStr;
          const cls = heatmapClass(scorePct);
          const clsAttr = cls ? ' class="' + cls + '"' : '';
          const tip = pts.toFixed(1) + ' / ' + total + ' pts';
          const subInner = livePill
            ? (wins + '–' + ties + '–' + losses + ' · ' + livePill)
            : (wins + '–' + ties + '–' + losses);
          return '<td' + clsAttr + ' title="' + esc(tip) + '">' + scoreHtml +
            '<span class="sub">' + subInner + '</span></td>';
        }).join('');
        return '<tr><td>' + rowLabel + '</td>' + cells + '</tr>';
      }).join('');

      bodyEl.innerHTML = '<div class="table-wrap"><table class="matrix"><thead><tr>' +
        '<th>&nbsp;</th>' + colHeaders +
        '</tr></thead><tbody>' + bodyRows + '</tbody></table></div>';
    };

    const buildLiveGameRowEl = tb => {
      const p1 = tb.p1;
      const p2 = tb.p2;
      const codePrefix = tb.stage === 'Superfinal' ? 'SF' : 'RR';
      const codeNum = tb.stage === 'Superfinal' ? (tb.matchupGame || 1) : (tb.cycle || 1);
      const gameCode = codePrefix + codeNum;
      const p1NameHtml = formatAgentLink(p1.name, p1.slug, false);
      const p1SpritesHtml = renderPartyMinisprites(p1.team, {
        ownerName: p1.name,
        scope: 'live',
        slot: 'p1',
        table: tb.table,
      }) || '&nbsp;';
      const p2NameHtml = formatAgentLink(p2.name, p2.slug, false);
      const p2SpritesHtml = renderPartyMinisprites(p2.team, {
        ownerName: p2.name,
        scope: 'live',
        slot: 'p2',
        table: tb.table,
      }) || '&nbsp;';
      const turn = parseLatestTurn(tb.lines);
      const tip = turn !== undefined
        ? ('Spectate live on ' + tb.label + ' (Turn ' + turn + ')')
        : ('Spectate live on ' + tb.label);

      const tr = document.createElement('tr');
      tr.className = 'live-game-row';
      tr.setAttribute('data-live-game-table', String(tb.table));
      tr.innerHTML =
        '<td><a href="#live" class="subtle" data-live-table="' + tb.table +
          '" title="' + esc(tip) + '"><code>' + esc(gameCode) + '</code></a></td>' +
        '<td>' + p1NameHtml + '</td>' +
        '<td>' + p1SpritesHtml + '</td>' +
        '<td>' + p2NameHtml + '</td>' +
        '<td>' + p2SpritesHtml + '</td>' +
        '<td class="center"><a href="#live" class="live-pill" data-live-table="' + tb.table +
          '" title="' + esc(tip) + '">&#9679; T' + tb.table + '</a></td>' +
        '<td class="num muted">—</td>';
      return tr;
    };

    const renderSeriesGameCardHtml = (gm, showGameNum, p1Side, p2Side) => {
      const end = formatEndReason(gm.endReason || 'normal');
      const endSuffix = end.show ? (' · ' + end.html) : '';
      const p1 = gm.p1 || {};
      const p2 = gm.p2 || {};
      const outcome = gm.outcome || 'T';
      const outcomePrefix = formatGameWinnerHtml(outcome, p1Side, p2Side) + ' · ';
      const p1NameHtml = renderSideLabelHtml(p1Side, outcome === 'W');
      const p2NameHtml = renderSideLabelHtml(p2Side, outcome === 'L');
      return '<div class="battle-detail-card">' +
        '<div class="battle-detail-title">' +
          '<span>' + (showGameNum ? ('Game ' + gm.gameNumber) : 'Game') + '</span>' +
          '<span class="battle-detail-sub">' +
            outcomePrefix + '<tt>' + (gm.turns || 0) + ' turns</tt>' + endSuffix +
          '</span>' +
        '</div>' +
        renderMatchDetailSideLineHtml('<span><tt>P1</tt> ' + p1NameHtml + '</span>', p1) +
        renderMatchDetailSideLineHtml('<span><tt>P2</tt> ' + p2NameHtml + '</span>', p2) +
      '</div>';
    };

    const renderTournamentGameDetailHtml = g => {
      const preemptHtml = g.preemptions > 0
        ? '<span><span class="muted">Preemptions:</span> <code>' + g.preemptions + '</code></span>'
        : '';
      const games = Array.isArray(g.games) ? g.games : [];
      const isMulti = isMultiGame || games.length > 1;
      const logUrls = games.map((gm, idx) => gm.logHref || (idx === 0 ? g.logHref : '') || '');
      const hasReplay = logUrls.some(Boolean);
      const labels = sideDisplayLabels(g.p1, g.p2);

      let replayAttrs = '';
      if (hasReplay) {
        replayAttrs = ' data-match-id="' + esc(g.id) +
          '" data-p1-name="' + esc(labels.p1.name) +
          '" data-p2-name="' + esc(labels.p2.name) + '"' +
          (labels.p1.version ? ' data-p1-version="' + esc(labels.p1.version) + '"' : '') +
          (labels.p2.version ? ' data-p2-version="' + esc(labels.p2.version) + '"' : '');
        logUrls.forEach((u, idx) => {
          if (u) replayAttrs += ' data-g' + (idx + 1) + '-log="' + esc(u) + '"';
        });
        if (isMulti) {
          replayAttrs += ' data-total-games="' + games.length + '" data-same-seats="1"';
        } else {
          replayAttrs += ' data-single-game="1"';
        }
      }

      const cardsHtml = games
        .map(gm => renderSeriesGameCardHtml(gm, isMulti, labels.p1, labels.p2))
        .join('');
      const gridCls = games.length >= 3 ? 'battle-detail-grid bo3-grid' : 'battle-detail-grid';
      const bodyHtml = isMulti ? '<div class="' + gridCls + '">' + cardsHtml + '</div>' : cardsHtml;

      return '<div class="battle-detail"' + replayAttrs + '>' +
        '<div class="battle-detail-meta">' +
          '<time class="muted" data-epoch="' + g.completedAt + '">' +
            esc(localTimestamp(g.completedAt)) +
          '</time>' +
          preemptHtml +
        '</div>' +
        bodyHtml +
      '</div>';
    };

    const formatTournamentResultHtml = g => {
      const p1Won = g.outcome === 'W';
      const p2Won = g.outcome === 'L';
      const games = Array.isArray(g.games) ? g.games : [];
      if (isMultiGame || games.length > 1) {
        let s1 = 0;
        let s2 = 0;
        for (const gm of games) {
          if (gm.outcome === 'W') s1 += 1;
          else if (gm.outcome === 'L') s2 += 1;
          else if (gm.outcome === 'T') {
            s1 += 0.5;
            s2 += 0.5;
          }
        }
        const fmt = v => (Number.isInteger(v) ? String(v) : v.toFixed(1));
        const s1Str = fmt(s1);
        const s2Str = fmt(s2);
        return p1Won
          ? '<strong>' + s1Str + '</strong>–' + s2Str
          : p2Won
            ? s1Str + '–<strong>' + s2Str + '</strong>'
            : s1Str + '–' + s2Str;
      }
      return p1Won
        ? '<strong>1</strong>–0'
        : p2Won
          ? '0–<strong>1</strong>'
          : '½–½';
    };

    const buildCompletedGameRowEl = (g, nowSec) => {
      const codePrefix = g.stage === 'Superfinal' ? 'SF' : 'RR';
      const codeNum = g.stage === 'Superfinal' ? g.matchupGame : g.cycle;
      const gameCode = codePrefix + codeNum;

      const p1Won = g.outcome === 'W';
      const p2Won = g.outcome === 'L';
      const resHtml = formatTournamentResultHtml(g);

      const p1NameHtml = formatAgentLink(g.p1.name, g.p1.slug, p1Won);
      const p1SpritesHtml = renderPartyMinisprites(g.p1.team, {
        ownerName: g.p1.name,
        scope: 'row',
        slot: 'p1',
      }) || '&nbsp;';
      const p2NameHtml = formatAgentLink(g.p2.name, g.p2.slug, p2Won);
      const p2SpritesHtml = renderPartyMinisprites(g.p2.team, {
        ownerName: g.p2.name,
        scope: 'row',
        slot: 'p2',
      }) || '&nbsp;';

      const tsTitle = localTimestamp(g.completedAt);
      const rel = relTime(nowSec, g.completedAt);

      const tr = document.createElement('tr');
      tr.className = 'battle-row';
      tr.setAttribute('data-game-id', g.id);
      tr.tabIndex = 0;
      tr.setAttribute('aria-expanded', 'false');
      tr.innerHTML =
        '<td><span class="battle-toggle" aria-hidden="true">&#9656;</span><code title="' +
          esc(g.id) + '">' + esc(gameCode) + '</code></td>' +
        '<td>' + p1NameHtml + '</td>' +
        '<td>' + p1SpritesHtml + '</td>' +
        '<td>' + p2NameHtml + '</td>' +
        '<td>' + p2SpritesHtml + '</td>' +
        '<td class="center">' + resHtml + '</td>' +
        '<td class="num muted" title="' + esc(tsTitle) + '" data-ts="' + g.completedAt + '">' +
          esc(rel) + '</td>';

      const detailTr = document.createElement('tr');
      detailTr.className = 'battle-detail-row hide';
      detailTr.dataset.detailFor = g.id;
      detailTr.innerHTML = '<td colspan="7">' +
        '<div class="team-sheet-drawer hide" data-row-team-sheet="' + esc(g.id) + '"></div>' +
        renderTournamentGameDetailHtml(g) + '</td>';
      return [tr, detailTr];
    };

    const getGamesPaginationCounts = () => {
      const liveCount = getLiveTables().length;
      const total = liveCount + completedGames;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      return {liveCount, total, totalPages};
    };

    const updateGamesPagerControls = () => {
      const {total} = getGamesPaginationCounts();
      const state = updateTablePager(
        document.getElementById('games-pager'),
        gamesPage,
        total,
        pageSize
      );
      gamesPage = state.page;
    };

    const applyPage1Visibility = () => {
      if (!gamesTbody) return;
      if (window.__sweepMinisprites) window.__sweepMinisprites(gamesTbody);
      const rows = Array.from(
        gamesTbody.querySelectorAll('tr:not(.empty-row):not(.battle-detail-row)')
      );
      rows.forEach((row, idx) => {
        const hidden = idx >= pageSize;
        row.classList.toggle('hide', hidden);
        const detail = row.nextElementSibling;
        if (detail && detail.classList.contains('battle-detail-row') && hidden) {
          detail.classList.add('hide');
          row.classList.remove('expanded');
          row.setAttribute('aria-expanded', 'false');
        }
      });
      updateGamesPagerControls();
    };

    const trimPage1CompletedRows = () => {
      if (!gamesTbody) return;
      const completedRows = Array.from(gamesTbody.querySelectorAll('tr[data-game-id]'));
      for (let i = pageSize; i < completedRows.length; i++) {
        const row = completedRows[i];
        const detail = row.nextElementSibling;
        if (detail && detail.classList.contains('battle-detail-row')) detail.remove();
        row.remove();
      }
    };

    const loadGamesPage = async (targetPage, scrollGames) => {
      if (!gamesTbody) return;
      const {totalPages} = getGamesPaginationCounts();
      gamesPage = Math.max(1, Math.min(totalPages, targetPage));
      const seq = ++gamesFetchSeq;
      updateGamesPagerControls();

      const liveTbs = getLiveTables();
      const liveCount = liveTbs.length;
      const start = (gamesPage - 1) * pageSize;
      const end = start + pageSize;
      const pageLive = liveTbs.slice(start, end);

      if (gamesPage === 1 && !page1Dirty) {
        const frag = document.createDocumentFragment();
        for (const tb of pageLive) frag.appendChild(buildLiveGameRowEl(tb));
        gamesTbody.innerHTML = '';
        gamesTbody.appendChild(frag);
        if (savedPage1CompletedHtml) {
          gamesTbody.insertAdjacentHTML('beforeend', savedPage1CompletedHtml);
        } else if (gamesTbody.children.length === 0) {
          gamesTbody.innerHTML = '<tr class="empty-row"><td colspan="7" class="center muted">' +
            'No completed ' + unitPlural + ' yet.</td></tr>';
        }
        applyPage1Visibility();
        if (scrollGames && gamesSec) gamesSec.scrollIntoView();
        return;
      }

      const compOffset = gamesPage === 1 ? 0 : Math.max(0, start - liveCount);
      const compLimit = gamesPage === 1
        ? pageSize
        : Math.max(0, end - liveCount) - compOffset;

      if (compLimit <= 0) {
        const frag = document.createDocumentFragment();
        for (const tb of pageLive) frag.appendChild(buildLiveGameRowEl(tb));
        gamesTbody.innerHTML = '';
        gamesTbody.appendChild(frag);
        if (gamesTbody.children.length === 0) {
          gamesTbody.innerHTML = '<tr class="empty-row"><td colspan="7" class="center muted">' +
            'No completed ' + unitPlural + ' yet.</td></tr>';
        }
        if (window.__sweepMinisprites) window.__sweepMinisprites(gamesTbody);
        updateGamesPagerControls();
        if (scrollGames && gamesSec) gamesSec.scrollIntoView();
        return;
      }

      try {
        const qs = liveCount === 0
          ? '?page=' + gamesPage + '&limit=' + pageSize
          : '?offset=' + compOffset + '&limit=' + compLimit;
        const res = await fetch(
          '/api/tournaments/' + encodeURIComponent(tournamentId) + '/games.json' + qs,
          {cache: 'no-cache', headers: {Accept: 'application/json'}}
        );
        if (!res.ok) return;
        const data = await res.json();
        if (seq !== gamesFetchSeq) return;
        if (typeof data.total === 'number') {
          completedGames = data.total;
          renderArchiveMeta();
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const frag = document.createDocumentFragment();
        for (const tb of pageLive) frag.appendChild(buildLiveGameRowEl(tb));
        const fetched = Array.isArray(data.games) ? data.games : [];
        const fetchedParts = [];
        for (const g of fetched) {
          const pair = buildCompletedGameRowEl(g, nowSec);
          if (gamesPage === 1) {
            fetchedParts.push(pair[0].outerHTML, pair[1].outerHTML);
          }
          frag.appendChild(pair[0]);
          frag.appendChild(pair[1]);
        }
        gamesTbody.innerHTML = '';
        if (frag.childNodes.length === 0) {
          gamesTbody.innerHTML = '<tr class="empty-row"><td colspan="7" class="center muted">' +
            'No completed ' + unitPlural + ' yet.</td></tr>';
        } else {
          gamesTbody.appendChild(frag);
        }
        if (gamesPage === 1) {
          page1Dirty = false;
          savedPage1CompletedHtml = fetchedParts.join('');
          applyPage1Visibility();
        } else {
          if (window.__sweepMinisprites) window.__sweepMinisprites(gamesTbody);
          updateGamesPagerControls();
        }
        if (scrollGames && gamesSec) gamesSec.scrollIntoView();
      } catch {}
    };

    const syncLiveGameRows = () => {
      if (!gamesTbody) return;
      if (gamesPage !== 1) {
        updateGamesPagerControls();
        return;
      }
      gamesTbody.querySelectorAll('tr.live-game-row').forEach(el => el.remove());
      const liveTbs = getLiveTables();
      if (liveTbs.length > 0) {
        const emptyRow = gamesTbody.querySelector('.empty-row');
        if (emptyRow) emptyRow.remove();
        const frag = document.createDocumentFragment();
        for (const tb of liveTbs) {
          frag.appendChild(buildLiveGameRowEl(tb));
        }
        gamesTbody.insertBefore(frag, gamesTbody.firstChild);
      } else if (gamesTbody.children.length === 0) {
        gamesTbody.innerHTML = '<tr class="empty-row"><td colspan="7" class="center muted">' +
          'No completed ' + unitPlural + ' yet.</td></tr>';
      }
      applyPage1Visibility();
    };

    const prependCompletedGameRow = g => {
      if (!gamesTbody || !g || !g.id) return;
      if (gamesPage !== 1) {
        page1Dirty = true;
        updateGamesPagerControls();
        return;
      }
      let existing = null;
      gamesTbody.querySelectorAll('tr[data-game-id]').forEach(row => {
        if (row.getAttribute('data-game-id') === g.id) existing = row;
      });
      if (existing) {
        const games = Array.isArray(g.games) ? g.games : [];
        const logUrls = games.map((gm, idx) => gm.logHref || (idx === 0 ? g.logHref : '') || '');
        if (logUrls.some(Boolean)) {
          const detail = existing.nextElementSibling;
          if (detail && detail.classList.contains('battle-detail-row')) {
            const slot = detail.querySelector('.battle-detail');
            if (slot && !slot.getAttribute('data-g1-log')) {
              slot.setAttribute('data-match-id', g.id);
              slot.setAttribute('data-p1-name', g.p1.name);
              slot.setAttribute('data-p2-name', g.p2.name);
              logUrls.forEach((u, idx) => {
                if (u) slot.setAttribute('data-g' + (idx + 1) + '-log', u);
              });
              if (isMultiGame || games.length > 1) {
                slot.setAttribute('data-total-games', String(games.length));
                slot.setAttribute('data-same-seats', '1');
              } else {
                slot.setAttribute('data-single-game', '1');
              }
              page1Dirty = true;
            }
          }
        }
        return;
      }
      const emptyRow = gamesTbody.querySelector('.empty-row');
      if (emptyRow) emptyRow.remove();
      const nowSec = Math.floor(Date.now() / 1000);
      const pair = buildCompletedGameRowEl(g, nowSec);
      let anchor = gamesTbody.firstElementChild;
      while (anchor && anchor.classList.contains('live-game-row')) {
        anchor = anchor.nextElementSibling;
      }
      gamesTbody.insertBefore(pair[1], anchor);
      gamesTbody.insertBefore(pair[0], pair[1]);
      trimPage1CompletedRows();
      page1Dirty = true;
      applyPage1Visibility();
    };

    const renderArchiveMeta = () => {
      const countStr = completedGames.toLocaleString('en-US');
      const completedLabel = document.querySelector('label[for="gtab-completed"]');
      if (completedLabel) completedLabel.textContent = 'Completed (' + countStr + ')';
      if (!gamesArchiveMeta) return;
      const jsonHref = '/arena/tournaments/' + encodeURIComponent(tournamentId) + '/index.json';
      if (archiveHref) {
        const parts = archiveHref.split('/');
        const archiveName = decodeURIComponent(
          parts[parts.length - 1] || (tournamentId + '-replays.tar.zst')
        );
        gamesArchiveMeta.innerHTML = 'Archive: <a href="' + esc(archiveHref) + '"><code>' +
          esc(archiveName) + '</code></a> (<span id="games-count">' + countStr +
          '</span> ' + unitPlural + ') · <a href="' + esc(jsonHref) +
          '"><code>index.json</code></a>';
      } else {
        gamesArchiveMeta.innerHTML = 'Data: <a href="' + esc(jsonHref) +
          '"><code>index.json</code></a> (<span id="games-count">' + countStr + '</span> ' +
          unitPlural +
          (status !== 'completed' ? '; replay archive published upon completion' : '') + ')';
      }
    };

    if (liveSec) {
      liveSec.addEventListener('change', ev => {
        const target = ev.target instanceof Element ? ev.target : undefined;
        const radio = target ? target.closest('input[data-table-num]') : undefined;
        if (!radio) return;
        const num = Number(radio.getAttribute('data-table-num')) || 1;
        explicitTableSelection = true;
        pendingHashTable = undefined;
        showLiveTable(num, false, true);
      });
    }

    const toggleGameRow = (row, forceOpen) => {
      const detail = row.nextElementSibling;
      if (!detail || !detail.classList.contains('battle-detail-row')) return;
      const open = forceOpen !== undefined ? forceOpen : detail.classList.contains('hide');
      detail.classList.toggle('hide', !open);
      row.classList.toggle('expanded', open);
      row.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) {
        const slot = detail.querySelector('.battle-detail[data-match-id]');
        if (slot && !slot._loadedLogUrl) {
          void loadRowReplay(slot, 1);
        }
      }
    };

    if (gamesTbody) {
      gamesTbody.addEventListener('keydown', ev => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        const target = ev.target instanceof Element ? ev.target : undefined;
        const row = target ? target.closest('tr.battle-row') : undefined;
        if (row && target === row) {
          ev.preventDefault();
          toggleGameRow(row);
        }
      });
    }

    document.addEventListener('click', ev => {
      const target = ev.target instanceof Element ? ev.target : undefined;
      if (!target) return;
      if (target.closest('#standings-pager-prev')) {
        if (standingsPage > 1) {
          standingsPage--;
          renderStandings();
        }
        return;
      }
      if (target.closest('#standings-pager-next')) {
        standingsPage++;
        renderStandings();
        return;
      }
      if (target.closest('#games-pager-prev')) {
        if (gamesPage > 1) {
          void loadGamesPage(gamesPage - 1, true);
        }
        return;
      }
      if (target.closest('#games-pager-next')) {
        void loadGamesPage(gamesPage + 1, true);
        return;
      }
      const liveBtn = target.closest('[data-live-table]');
      if (liveBtn) {
        ev.preventDefault();
        const num = Number(liveBtn.getAttribute('data-live-table')) || 1;
        explicitTableSelection = true;
        pendingHashTable = undefined;
        showLiveTable(num, true, true);
        return;
      }

      const replayLink = target.closest('a[data-replay-log]');
      if (replayLink) {
        const detailRow = replayLink.closest('tr.battle-detail-row');
        const slot = detailRow
          ? detailRow.querySelector('.battle-detail[data-match-id]')
          : undefined;
        if (slot) {
          ev.preventDefault();
          const gNum = Number(replayLink.getAttribute('data-replay-game')) || 1;
          void loadRowReplay(slot, gNum);
          return;
        }
      }

      const copyPasteBtn = target.closest('.copy-pokepaste-btn');
      if (copyPasteBtn) {
        ev.preventDefault();
        const txt = copyPasteBtn.getAttribute('data-pokepaste') || '';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          void navigator.clipboard.writeText(txt).catch(() => {});
        }
        copyPasteBtn.textContent = 'Copied ✓';
        setTimeout(() => { copyPasteBtn.textContent = 'Copy Team'; }, 1200);
        return;
      }

      const closeSheetBtn = target.closest('.close-team-sheet-btn');
      if (closeSheetBtn) {
        ev.preventDefault();
        const drawer = closeSheetBtn.closest('.team-sheet-drawer');
        if (drawer) {
          drawer.classList.add('hide');
          drawer.dataset.openKey = '';
          const parentRow = drawer.closest('tr.battle-detail-row');
          if (parentRow && parentRow.previousElementSibling) {
            parentRow.previousElementSibling
              .querySelectorAll('.party-minisprites-btn')
              .forEach(b => b.setAttribute('aria-expanded', 'false'));
          } else {
            closeLiveTeamSheet();
          }
        }
        return;
      }

      const teamBtn = target.closest('.party-minisprites-btn');
      if (teamBtn) {
        ev.preventDefault();
        const packed = teamBtn.getAttribute('data-team-packed') || '';
        const owner = teamBtn.getAttribute('data-team-owner') || 'Team';
        const scope = teamBtn.getAttribute('data-team-scope') || 'row';
        const slot = teamBtn.getAttribute('data-team-slot') || '';
        const openKey = slot + ':' + owner + ':' + packed;
        if (scope === 'live') {
          const tbAttr = teamBtn.getAttribute('data-team-table');
          const tbNum = tbAttr ? Number(tbAttr) : undefined;
          if (tbNum && tbNum !== selectedTable && getTable(tbNum)) {
            explicitTableSelection = true;
            showLiveTable(tbNum, false, true);
          }
          const drawer = document.getElementById('live-team-sheet');
          if (drawer) {
            const same = !drawer.classList.contains('hide') && drawer.dataset.openKey === openKey;
            closeLiveTeamSheet();
            if (!same) {
              drawer.innerHTML = renderTeamSheetHtml(owner, packed);
              drawer.dataset.openKey = openKey;
              drawer.classList.remove('hide');
              teamBtn.setAttribute('aria-expanded', 'true');
              if (teamBtn.closest('#games-tbody') && liveSec) {
                liveSec.scrollIntoView({behavior: 'smooth', block: 'nearest'});
              }
            }
          }
          return;
        }
        const row = teamBtn.closest('tr.battle-row');
        const detail = row ? row.nextElementSibling : null;
        const drawer = detail ? detail.querySelector('.team-sheet-drawer') : null;
        if (row && detail && drawer) {
          const same = !detail.classList.contains('hide') &&
            !drawer.classList.contains('hide') &&
            drawer.dataset.openKey === openKey;
          row.querySelectorAll('.party-minisprites-btn')
            .forEach(b => b.setAttribute('aria-expanded', 'false'));
          if (same) {
            drawer.classList.add('hide');
            drawer.dataset.openKey = '';
          } else {
            drawer.innerHTML = renderTeamSheetHtml(owner, packed);
            drawer.dataset.openKey = openKey;
            drawer.classList.remove('hide');
            teamBtn.setAttribute('aria-expanded', 'true');
            toggleGameRow(row, true);
          }
        }
        return;
      }

      const usageTh = target.closest('.usage-table th.sortable');
      if (usageTh) {
        const tbl = usageTh.closest('table');
        const tbody = tbl ? tbl.querySelector('tbody') : null;
        if (tbl && tbody) {
          const col = Number(usageTh.getAttribute('data-ucol'));
          const isNum = usageTh.getAttribute('data-utype') === 'num';
          const prevCol = Number(tbl.dataset.sortCol || '-1');
          const prevAsc = tbl.dataset.sortAsc === '1';
          const asc = prevCol === col ? !prevAsc : !isNum;
          tbl.dataset.sortCol = String(col);
          tbl.dataset.sortAsc = asc ? '1' : '0';
          const rows = Array.from(tbody.querySelectorAll('tr'));
          rows.sort((a, b) => {
            const av = (a.children[col] && a.children[col].dataset.val) || '';
            const bv = (b.children[col] && b.children[col].dataset.val) || '';
            const cmp = isNum ? Number(av) - Number(bv) : av.localeCompare(bv);
            return asc ? cmp : -cmp;
          });
          rows.forEach(r => tbody.appendChild(r));
        }
        return;
      }

      if (target.closest('a')) return;
      const gameRow = target.closest('#games-tbody tr.battle-row');
      if (gameRow) {
        toggleGameRow(gameRow);
      }
    });

    document.addEventListener('change', ev => {
      const target = ev.target instanceof Element ? ev.target : undefined;
      if (!target) return;
      const stStage = target.closest('input[data-standings-stage]');
      if (stStage) {
        const val = stStage.getAttribute('data-standings-stage');
        const rrEl = document.getElementById('standings-rr');
        const sfEl = document.getElementById('standings-sf');
        if (rrEl) rrEl.classList.toggle('hide', val !== 'rr');
        if (sfEl) sfEl.classList.toggle('hide', val !== 'sf');
        return;
      }
      const gTab = target.closest('input[data-games-tab]');
      if (gTab) {
        const val = gTab.getAttribute('data-games-tab');
        for (const k of ['completed', 'upcoming', 'usage']) {
          const pane = document.getElementById('games-tab-' + k);
          if (pane) {
            const show = k === val;
            pane.classList.toggle('hide', !show);
            if (show && window.__sweepMinisprites) window.__sweepMinisprites(pane);
          }
        }
      }
    });

    setInterval(() => {
      const state = clockStateByTable.get(selectedTable);
      if (!state) return;
      const nowMillis = Date.now();
      for (const slot of ['p1', 'p2']) {
        const side = state[slot];
        if (!side) continue;
        const clockEl = document.getElementById('clock-' + slot);
        if (!clockEl) continue;
        const elapsed = Math.floor((nowMillis - side.syncMillis) / 1000);
        const rem = Math.max(0, Math.round(side.bankSeconds - elapsed));
        clockEl.textContent = formatClockMmSs(rem);
        const pillEl = document.getElementById('clock-pill-' + slot);
        if (pillEl) {
          pillEl.title = rem + 's remaining in ' + startingBankSeconds +
            's bank (currently thinking)';
        }
      }
    }, 1000);

    if (eventSelect) {
      eventSelect.addEventListener('change', () => {
        if (eventSelect.value) {
          window.location.href = eventSelect.value;
        }
      });
    }

    if (typeof EventSource !== 'undefined' && tournamentId && status !== 'completed') {
      const es = new EventSource(
        '/api/tournaments/' + encodeURIComponent(tournamentId) + '/stream'
      );

      es.addEventListener('snapshot', ev => {
        try {
          const doc = JSON.parse(ev.data);
          if (!doc) return;
          status = doc.status || status;
          completedGames = Number(doc.completedGames) || 0;
          archiveHref = doc.archiveHref;
          if (Array.isArray(doc.standings)) standings = doc.standings;
          if (Array.isArray(doc.crosstable)) crosstable = doc.crosstable;
          broadcast = doc.broadcast;
          syncAllTableClocks(Date.now(), false);
          if (
            crosstable.some(c => c.stage === 'Superfinal') ||
            (Array.isArray(doc.games) && doc.games.some(g => g.stage === 'Superfinal')) ||
            getLiveTables().some(tb => tb.stage === 'Superfinal')
          ) {
            hasSuperfinal = true;
          }
          if (Array.isArray(doc.games)) {
            for (let i = Math.min(doc.games.length, pageSize) - 1; i >= 0; i--) {
              prependCompletedGameRow(doc.games[i]);
            }
          }
          syncLiveGameRows();
          renderArchiveMeta();
          renderStandings();
          renderCrosstable();

          if (broadcast && getTables().length > 0) {
            if (pendingHashTable !== undefined && getTable(pendingHashTable)) {
              const hashNum = pendingHashTable;
              pendingHashTable = undefined;
              showLiveTable(hashNum, 'auto', false);
            } else {
              const cur = getTable(selectedTable);
              const liveTbs = getLiveTables();
              const keepCur = cur && (explicitTableSelection || (!cur.idle && cur.live !== false));
              const targetNum = keepCur
                ? selectedTable
                : (liveTbs[0] ? liveTbs[0].table : getTables()[0].table);
              showLiveTable(targetNum, false, false);
            }
          } else if (liveSec) {
            liveSec.classList.add('hide');
            renderClocks(undefined);
          }

          if (status === 'completed' && !broadcast) {
            es.close();
          }
        } catch {}
      });

      es.addEventListener('broadcast', ev => {
        try {
          broadcast = JSON.parse(ev.data);
          syncAllTableClocks(Date.now(), false);
          if (getLiveTables().some(tb => tb.stage === 'Superfinal')) hasSuperfinal = true;
          syncLiveGameRows();
          renderStandings();
          renderCrosstable();
          if (pendingHashTable !== undefined && getTable(pendingHashTable)) {
            const hashNum = pendingHashTable;
            pendingHashTable = undefined;
            showLiveTable(hashNum, 'auto', false);
          } else {
            const cur = getTable(selectedTable);
            const liveTbs = getLiveTables();
            const keepCur = cur && (explicitTableSelection || (!cur.idle && cur.live !== false));
            const targetNum = keepCur
              ? selectedTable
              : (liveTbs[0] ? liveTbs[0].table : (getTables()[0] ? getTables()[0].table : 1));
            showLiveTable(targetNum, false, false);
          }
        } catch {}
      });

      es.addEventListener('table-load', ev => {
        try {
          const data = JSON.parse(ev.data);
          if (!data) return;
          if (data.broadcast) broadcast = data.broadcast;
          const loaded = data.table;
          const nowMillis = Date.now();
          syncAllTableClocks(nowMillis, false);
          if (loaded) {
            syncTableClock(getTable(loaded.table) || loaded, nowMillis, true);
            if (loaded.stage === 'Superfinal') hasSuperfinal = true;
          }
          syncLiveGameRows();
          renderStandings();
          renderCrosstable();
          if (pendingHashTable !== undefined && getTable(pendingHashTable)) {
            const hashNum = pendingHashTable;
            pendingHashTable = undefined;
            showLiveTable(hashNum, 'auto', false);
          } else {
            const cur = getTable(selectedTable);
            const wasHidden = !liveSec || liveSec.classList.contains('hide');
            const curInactive = !cur || cur.idle || cur.live === false;
            const canSwitchToLoaded =
              loaded &&
              (loaded.table === selectedTable ||
                wasHidden ||
                (curInactive && !explicitTableSelection));
            if (canSwitchToLoaded) {
              showLiveTable(loaded.table, false, false);
            } else {
              renderTableNav();
            }
          }
        } catch {}
      });

      es.addEventListener('table-append', ev => {
        try {
          const data = JSON.parse(ev.data);
          if (!data || !broadcast || !Array.isArray(broadcast.tables)) return;
          const tb = getTable(data.table);
          if (!tb) return;
          const newLines = Array.isArray(data.lines) ? data.lines : [];
          const newP1Lines = Array.isArray(data.p1Lines) ? data.p1Lines : undefined;
          const newP2Lines = Array.isArray(data.p2Lines) ? data.p2Lines : undefined;
          tb.lines = (Array.isArray(tb.lines) ? tb.lines : []).concat(newLines).slice(-10000);
          if (newP1Lines) {
            tb.p1Lines = (Array.isArray(tb.p1Lines) ? tb.p1Lines : [])
              .concat(newP1Lines)
              .slice(-10000);
          }
          if (newP2Lines) {
            tb.p2Lines = (Array.isArray(tb.p2Lines) ? tb.p2Lines : [])
              .concat(newP2Lines)
              .slice(-10000);
          }
          if (data.p1) tb.p1 = data.p1;
          if (data.p2) tb.p2 = data.p2;
          if (Array.isArray(data.winHistory)) tb.winHistory = data.winHistory;
          if (typeof data.live === 'boolean') tb.live = data.live;
          if (data.updatedAt) tb.updatedAt = data.updatedAt;
          const nowMillis = Date.now();
          syncTableClock(tb, nowMillis, newLines.length > 0);

          if (gamesTbody) {
            const liveRow = gamesTbody.querySelector(
              'tr.live-game-row[data-live-game-table="' + tb.table + '"]'
            );
            if (liveRow) {
              const turn = parseLatestTurn(tb.lines);
              if (turn !== undefined) {
                const tip = 'Spectate live on ' + tb.label + ' (Turn ' + turn + ')';
                liveRow.querySelectorAll('[data-live-table]').forEach(el => {
                  el.setAttribute('title', tip);
                });
              }
            }
          }

          if (tb.table === selectedTable) {
            if (tb.p1 && tb.p2) {
              renderClocks(tb, nowMillis);
              renderBroadcastAi(tb);
            }
            const p1Pokemon = tb.p1 && Array.isArray(tb.p1.pokemon) ? tb.p1.pokemon : undefined;
            const p2Pokemon = tb.p2 && Array.isArray(tb.p2.pokemon) ? tb.p2.pokemon : undefined;
            if (pendingPayload && Array.isArray(pendingPayload.lines)) {
              pendingPayload.lines = tb.lines;
              pendingPayload.p1Lines = tb.p1Lines;
              pendingPayload.p2Lines = tb.p2Lines;
              pendingPayload.p1Pokemon = p1Pokemon;
              pendingPayload.p2Pokemon = p2Pokemon;
              pendingPayload.live = tb.live !== false;
            }
            if (viewerReady && newLines.length > 0) {
              postToFrame(frame, {
                type: 'append',
                lines: newLines,
                p1Lines: newP1Lines,
                p2Lines: newP2Lines,
                p1Pokemon,
                p2Pokemon,
              });
            }
          }
        } catch {}
      });

      es.addEventListener('table-idle', ev => {
        try {
          const data = JSON.parse(ev.data);
          if (!data) return;
          if (data.broadcast) broadcast = data.broadcast;
          syncAllTableClocks(Date.now(), false);
          syncLiveGameRows();
          renderStandings();
          renderCrosstable();
          renderTableNav();
          if (data.table === selectedTable) {
            renderClocks(undefined);
            const tb = getTable(selectedTable);
            if (seriesRightEl && tb) {
              seriesRightEl.innerHTML = renderSeriesRightForTable(tb);
            }
          }
        } catch {}
      });

      es.addEventListener('broadcast-end', ev => {
        try {
          const data = JSON.parse(ev.data);
          if (data && data.status) status = data.status;
        } catch {}
        broadcast = undefined;
        clockStateByTable.clear();
        renderClocks(undefined);
        syncLiveGameRows();
        renderArchiveMeta();
        renderStandings();
        renderCrosstable();
        renderTableNav();
        if (status === 'completed') {
          es.close();
        }
      });

      es.addEventListener('game-complete', ev => {
        try {
          const data = JSON.parse(ev.data);
          if (!data) return;
          if (data.status) status = data.status;
          if (data.completedGames !== undefined) completedGames = Number(data.completedGames) || 0;
          if (data.archiveHref !== undefined) archiveHref = data.archiveHref;
          if (Array.isArray(data.standings)) standings = data.standings;
          if (Array.isArray(data.crosstable)) crosstable = data.crosstable;
          broadcast = data.broadcast;
          const nowMillis = Date.now();
          syncAllTableClocks(nowMillis, false);
          if (data.game && data.game.stage === 'Superfinal') hasSuperfinal = true;

          syncLiveGameRows();
          if (data.game) {
            prependCompletedGameRow(data.game);
          }
          renderArchiveMeta();
          renderStandings();
          renderCrosstable();
          renderTableNav();

          const tb = getTable(selectedTable);
          if (tb && tb.p1 && tb.p2 && !tb.idle) {
            renderClocks(tb, nowMillis);
            if (seriesRightEl) {
              seriesRightEl.innerHTML = renderSeriesRightForTable(tb);
            }
          } else {
            renderClocks(undefined);
          }

          if (status === 'completed' && !broadcast) {
            es.close();
          }
        } catch {}
      });

      es.addEventListener('status', ev => {
        try {
          const data = JSON.parse(ev.data);
          if (!data) return;
          if (data.status) status = data.status;
          if (data.archiveHref !== undefined) archiveHref = data.archiveHref;
          renderArchiveMeta();
          renderStandings();
          if (status === 'completed' && !broadcast) {
            es.close();
          }
        } catch {}
      });
    }
  });
`;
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
  const timer = arena.timerSettingsForFormat(t.format, t.rules);
  const rrUnit = isMultiGame ? `Bo${t.bestOf} matches` : 'games';
  const sfSuffix = hasSf
    ? (isMultiGame ? ' + 100-match Superfinal' : ' + 100-game Superfinal')
    : '';

  const closesAt = db.getTournamentClosesAt(t.startsAt);
  const scheduleLine: util.Child = t.status === 'scheduled' ? (
    <>
      Starts <util.Time epoch={t.startsAt} format='datetime' /> · Entries close{' '}
      <util.Time epoch={closesAt} format='datetime' />
    </>
  ) : t.completedAt ? (
    <>
      Started{' '}
      <util.Time
        epoch={t.startsAt}
        format='date'
        title={[{prefix: 'Started ', epoch: t.startsAt}]}
      /> · Completed{' '}
      <util.Time
        epoch={t.completedAt}
        format='date'
        title={[{prefix: 'Completed ', epoch: t.completedAt}]}
      />
    </>
  ) : (
    <>
      Started <util.Time epoch={t.startsAt} format='datetime' />
    </>
  );

  let rrCompleted = 0;
  for (const p of rrPairs) rrCompleted += p.lowWins + p.highWins + p.ties;
  let sfCompleted = 0;
  for (const p of sfPairs) sfCompleted += p.lowWins + p.highWins + p.ties;
  const completedCount = rrCompleted + sfCompleted;

  const sfSummary = hasSf ? computeSuperfinalSummary(entrants, sfPairs, t.status) : undefined;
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

  const progressLine: util.Child = t.status === 'running' && rrTotal > 0 ? (() => {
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
        <br />
        {inSf ? 'Superfinal' : 'Progress'}:{' '}
        <strong>{done.toLocaleString('en-US')} / {total.toLocaleString('en-US')}</strong>{' '}
        ({pct}%)
        {etaSeconds !== undefined && <> · {formatEtaCompact(etaSeconds)} remaining</>}
      </>
    );
  })() : undefined;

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

      <p className='meta'>
        <tt>{fmtTitle}</tt> · {n} Entrants · <tt>G={t.gamesPerMatchup}</tt> Double Round-Robin (
        {rrTotal.toLocaleString('en-US')} {rrUnit}){sfSuffix}<br />
        {scheduleLine}<br />
        {t.hardware} · {timer.addPerTurnSeconds > 0 ? (
          <>
            <tt>{timer.startingSeconds}s</tt> bank (<tt>+{timer.addPerTurnSeconds}s/turn</tt>)
          </>
        ) : (
          <>
            <tt>{timer.startingSeconds}s</tt> Your Time (<tt>{timer.maxFirstTurnSeconds}s</tt>{' '}
            preview, <tt>{timer.maxPerTurnSeconds}s/turn</tt>)
          </>
        )}
        {progressLine}
      </p>

      {renderTournamentRulesNode(staticDir, t.id)}

      {renderSuperfinalBannerNode(sfSummary, t.bestOf, links)}

      <section id='live' className={broadcastRes.isActive ? undefined : 'hide'}>
        {broadcastRes.node}
      </section>

      <section id='standings'>
        <h3>
          <a href='#standings' className='subtle'>
            {t.status === 'scheduled' ? 'Entrants' : 'Standings'}
          </a>
        </h3>
        {standingsNode}
      </section>

      <section id='crosstable' className={crossRes.isEmpty ? 'hide' : undefined}>
        <h3><a href='#crosstable' className='subtle'>Crosstable</a></h3>
        {crossRes.node}
      </section>

      <section id='games' className={t.status === 'scheduled' ? 'hide' : undefined}>
        <h3><a href='#games' className='subtle'>{isMultiGame ? 'Matches' : 'Games'}</a></h3>
        {gamesNode}
      </section>

      <script>{buildTournamentScript(broadcastRes.viewerInit, pageInit)}</script>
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
    header: pageHeader,
    path: `/arena/tournaments/${t.id}/`,
    style: `${render.ARENA_STYLE}\n${TOURNAMENTS_STYLE}`,
    preconnect: [util.SHOWDOWN_ORIGIN],
    content,
  });

  return {html, json};
}
