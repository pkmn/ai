# pkmn/ai Rules

Extends [../AGENTS.md](../AGENTS.md) with rules specific to `pkmn/ai`.

## TypeScript & `@pkmn` Style

- **Shared utilities:** Import `ROOT`, `root(...paths)`, `slugify`, `toID`, `escapeHtml`, `raw`,
  `h`, `Fragment`, `TablePager`, `readBody`, `writeFileAtomic`, `copyFileAtomic`, and name/version
  validators from `static/util.tsx` (which re-exports the React-free TSX runtime from
  `static/dom.ts`).
- **TypeScript-only tooling & prod compilation:** Keep repo tooling in TypeScript (no ad-hoc Python
  scripts). Keep `tsconfig.build.json` (`npm run compile`) strictly free of `devDependencies` and
  test/dev-only tools so production `npm install --omit=dev && npm run compile` succeeds; in
  `test/*.test.ts`, rely on Vitest globals typed by `@types/jest`. Pre-bundle browser scripts into
  content-hashed `public/assets/<name>.<hash>.js` via `server/bundle.ts` (never hand-written JS
  string arrays in `.tsx`).
- **Fix `scheibo/static` upstream:** Never regex-patch or post-process `site`'s HTML output in
  `static/build.tsx`; add first-class options upstream in `../scheibo/static` instead.
- **Persisted SQL/wire reason tokens:** Persisted game/match reason tokens (`'invalid-choice'`,
  `'arbiter-stall'`) use `'kebab-case'` (no underscores outside SQL column/table names).
- **Series & player substructs:** Group per-player fields into `p1`/`p2` substructs and
  variable-length series into `games` arrays backed by normalized relational tables.

## Terminology & Naming

- **Never `"bot"` or `"byot"` in code:** Always use **`agent`** or **`project`** everywhere
  (identifiers, types, files, SQL, config, UI), except upstream names (`vgc.bot`,
  `PokemonShowdownBot`) in `static/projects.yml` or citations. Never use `"byot"` in code
  identifiers or protocols (human prose/comments only).
- **Uppercase `P1`/`P2` in UI:** Always render player slot labels in uppercase (`P1`, `P2`) across
  every site UI surface (tags, badges, legends, tooltips, live slot cards, clock headers, and replay
  headers). Leave Pokémon Showdown battle log output (including offline viewer log entries like
  `p1`/`p2`/`p1a`) at Showdown's default lowercase, and keep lowercase `p1`/`p2` for internal code
  identifiers, DOM IDs/CSS classes, and Showdown wire protocol tokens.

## Comments

- Skip boilerplate JSDoc on obvious code (internal service, not a published library).
- Document non-obvious invariants (XNU `SIGSTOP` footprint accounting, Cholesky gauge pinning,
  Showdown `|t:|` vs `|turn|N` ordering, VGC `2/N` pool sampling, chat `|c|` elision).

## Architecture & Conventions

- **`db/` & `server/` module boundaries:** `db/` contains `db/index.ts` (connection + migrations),
  1-to-1 `db/<table>.ts` owning both TS interfaces and SQL queries for `db/schema/<table>.sql`
  (migrations in `db/migration/NNNN-*.sql`, tracked in `schema_migrations`), and `db/ops/` for
  cross-table orchestration. Pure math (`server/ratings.ts`), API clients (`server/smogon.ts`,
  `server/showdown.ts`), auth (`server/auth.ts`, `server/account.tsx`), shared chrome
  (`server/ui.tsx`), protocol (`server/protocol.ts`), and split feature subsystems
  (`server/{stats,admin,discord,arena}/`) live in `server/` — never a catch-all `db/types.ts`. Keep
  `db/`, `arena/`, and `server/` strictly acyclic (enforced by `test/architecture.test.ts`).
- **SQLite & side-effect isolation:** Dev SQLite lives in gitignored `db/data/` (never `private/`,
  watched by `site.serve`); prod auto-opens `/var/lib/pkmn/arena.sqlite` when `/var/lib/pkmn` exists
  or `NODE_ENV=production` (no `ARENA_DB_PATH`). Gate prod side effects (`server/discord.ts` 60s
  sync, `server/showdown.ts` hourly sync, `server/wiki.tsx` `git push`, `https://pkmn.ai` OAuth
  origin, `Secure` cookies) strictly on
  `NODE_ENV === 'production'`. Server always listens on port `1234` (no `PORT`/`HOST`):
  `127.0.0.1:1234` in prod, `site.serve` otherwise.
- **Immutable external IDs:** Key external account uniqueness on immutable numeric/Snowflake IDs
  (`github_id`, `smogon_id`, `discord_id`) alongside mutable usernames.
- **TSX, CSS & error pages:** Render HTML with the React-free TSX runtime across `.tsx` files
  (`static/*.tsx`, `server/*.tsx`, `tools/shots.tsx`), and put CSS in `static/style/*.css` /
  `tools/*.css` (`stylelint`-checked). Never create custom HTML error pages anywhere on the site —
  always serve `renderErrorPage(code, ...)` from `static/build.tsx`. Wiki `visibility` tiers apply
  only to registered project pages.
- **Config, canonical paths & single pathways:**
  - Load flat secrets from root `.env` via `--env-file-if-exists=.env`.
  - Keep mtime-cached `config/discord.yml` and `config/ladders.yml` (`version` defaults to
    `SIM_VERSION`, the installed root `@pkmn/sim` version, while existing ladders explicitly pin
    their worker version in `config/ladders.yml` backed by `sim/<ver>/`; exact-pin
    `@pkmn/{dex,mods,randoms,sim}` to the same version in `teams/package.json` so root tooling can
    track the latest release independently of pinned sim workers; `minAgentsForTeamMode` hardcodes
    `4` for `pools`, `2` otherwise — no `min:` key).
  - Hardcode prod paths (`packages.PROD_DIRS`, `/opt/arena/state/arena.sqlite`, `/Volumes/Archive`,
    `gs://pkmn-arena`); isolate tests via one `rootDir` (`packages.dirsForRoot(rootDir)`). Note
    `private/` is a gitignored nested repo (`pkmn/private`) containing `private/audit` — search it
    explicitly (`rg ... private/`).
  - One pathway per op: admin mutations (`upload-ladder-teams`, `publish-tournament-archive`,
    `ensure-sims`) via `npm run pkmn` only; `arena/coordinator.ts` owns daily `.tar.zst` log
    compression + `<ladderId>-logs.tar.zst` upload while `arena/scripts/archive.sh` owns mount
    checks, daily SQLite `.backup`/zstd, completed-month `.tar.zst` catch-up rollups, and
    `gcloud storage rsync`; `arena/bin/limit.c` is Darwin-only (gate tests on
    `process.platform === 'darwin'`, no Linux `#ifdef` shims) and strictly root-only fail-closed
    (`exit 126`). Preserve one-command `npm run deploy` ergonomics (isolate `pkmn.ai-server` via
    systemd sandboxing, not manual root steps).
  - Declarative config & explicit CLI flags: keep project policies (`arena.versioning` in
    `static/projects.yml`) and pinned sim versions (`config/ladders.yml` + `pkmn ensure-sims`)
    declarative rather than hardcoded slugs/IDs. Use `util.parseArgs` and explicit CLI flags in
    `teams/` and `tools/` (no magic inference). Never canonicalize static human team files on disk;
    canonicalize at runtime.
- **Trusted control plane vs. untrusted boundaries:**
  - **We own both ends** (`pkmn.ai`, `tools/pkmn.ts`, `config/*.yml`, `arena/` coordinators). Never
    add defensive validation/coercion/path-traversal guards/legacy fallbacks for
    `Bearer $ARENA_SECRET` `/api/arena/*` payloads/IDs, admin CLI args (`install-sim`,
    `rotate-ladder`), `ladders.yml`, or server->browser DB/SSE payloads (nor re-validate
    pre-assigned server teams). Keep Bearer auth, body limits, lifecycle gates, SHA-256 binary
    integrity, and `pools` privacy/viewer sanitization.
  - **Enforce strict validation on untrusted boundaries:** bundle/OCI/rootfs unpacking
    (`arena/unpack.ts`, `arena/packages.ts`, `arena/tournament.ts` `finalizeUnpackedOciRootfs`),
    agent stdio & `/utm` (`server/protocol.ts`, `arena/arbiter.ts`, `arena/tournament.ts`), human
    team pastes (`server/teams.ts`, `server/account.tsx`), sandbox/privilege (`arena/bin/limit.c`,
    `arena/bin/arena`, `sandbox.sb`, `pf.anchor`, `sudoers`), OAuth/CSRF/session/Bearer/Discord
    Ed25519 (`server/auth.ts`, `server/discord.ts`), wiki Djot/slug/git (`server/wiki.tsx`), Smogon
    redirect hosts (`server/smogon.ts`), viewer `postMessage` origins, outbound fetches (strict
    `https://` hostname allowlists, zero IP literals — no custom IP/CIDR blocklists), and `pools`
    publication gates (use explicit field allowlists — never spread-and-omit blocklists — on
    `sanitizeLiveMatch` and privacy boundaries).
- **Protocol & tournaments:** Never invent non-standard Pokémon Showdown protocol messages or mask
  invalid inputs with silent fallbacks (fallback teams, default PRNG seeds). In self-provided-team
  tournaments, send zero pre-game lines on `stdin`, keep entrants anonymous (`Agent A` / `Agent B`),
  and require the first `stdout` line to be `/utm <packed_team>` with a legal team or forfeit
  immediately.
- **Routes & `.json`:** `/arena/` (hub), `/arena/ladders/:name/`, `/arena/tournaments/:id/`,
  `/arena/battles/` (live + paginated history via `GET /api/battles.json`), `/projects/:slug/`. Emit
  `.json` (`/<path>.json` === `/<path>/index.json`) **only** for SQLite-backed pages (`/arena`,
  `/arena/ladders/*`, `/arena/tournaments/*`, `/arena/battles`, `/projects/:slug`, `/account`),
  never static YAML/BibTeX/Djot/git pages. Publish `pools` live details, battle logs, `teams.json`,
  and rolling `.tar.zst` archives only once `status IN ('settling', 'archived')` (and disallow
  backward status transitions from `settling` or `archived`).
- **Qualification (`pending` vs `qualified`):** `qualified: false` (`agents.status = 'pending'`)
  intentionally grants `/wiki*` editing and scheduled tournament submissions (`/account/`), gating
  only continuous ladders behind `qualified: true`. Only `disabled` accounts are blocked from
  tournaments and `/account/`.
- **`pools` fairness & canonicalization:**
  - `samplePoolsPair` (`server/teams.ts`) intentionally samples active players' own rosters with
    marginal probability `2/N` (`{A,C}` `2/N`, `{B,C}` `2/N`, `{C1,C2}` `(N-4)/N`, ≤ 1 team from
    `{A,B}`) for skin-in-the-game; 2-game team swaps neutralize hidden-info asymmetry.
  - `@pkmn/sets` `Team.canonicalize` sorts 6 slots and 4 moves (preventing slot-order watermarking)
    while preserving `shiny`, `gender`, and explicit under-leveled sets
    (`level || (champions ? 50 : 100)`) for legality/mechanics (`Rivalry`, `Attract`, `Cute Charm`,
    event/shiny-locked moves). Only dedup/uniqueness (`canonicalDedupeKey`, `toUniquenessEntry`)
    strips `shiny`, `gender`, and levels above `defaultLevel` (`50` in VGC/Champions).
  - `THRESHOLD = 1.30` (`teams/index.ts`) intentionally allows 5/6 shared species (`+1.0`) plus
    ≥ +0.30 set distance across the shared 5; always use `teams.teamDistance` rather than ad-hoc
    species counts.
- **Arena isolation & match integrity:**
  - Sandboxes are airgapped (`(deny network*)` + `/etc/pf.anchors/ai.pkmn.arena`,
    `podman --network=none`), preventing exfiltration; wiping `/Volumes/P1` and `/Volumes/P2` around
    every game prevents cross-game persistence. Never configure disk swap on the Mac mini Podman VM
    (`30 GiB` VM for two `14 GiB` containers with `--memory=14g --memory-swap=14g`).
  - Never run CPU-, memory-, or I/O-heavy work on the Mac mini (migrations, archive
    rebuilds/compression, `private/audit`, `archive.sh`, builds, `brew`, GCS syncs) while a rated
    match holds `/opt/arena/state/match.lock`. Always pause scheduling via
    `/opt/arena/state/maintenance.lock` (or `deploy.lock` in `deploy.sh`) and wait for `match.lock`
    to clear first (holding either lock automatically surfaces the `/arena` pause banner while
    in-flight matches drain), and invoke `arena/scripts/maintenance.sh` rather than
    `arena/scripts/archive.sh` directly.

## Verification

- Run `npm test` (`tsc -p .`, static build, `eslint --cache`, `stylelint --cache static/style/*.css
  tools/*.css`, `hyperlink public --check-anchors`, and `vitest run --testTimeout=15000 test`). Note
  `test/e2e.test.ts` already enforces `375px` Playwright overflow checks in CI.
- **Protected prose:** Never rewrite human-authored Djot essays (`static/rules.dj`,
  `static/concepts/*.dj`, `static/index.dj`) unless explicitly asked.
- **UI screenshots:** For TSX/CSS/client changes, scope `npm run shots` with
  `--only <section|scenario,...>` (`--list` shows all targets): run `--baseline --only <targets>`
  before edits and `--only <targets>` after (reserve unfiltered runs for shared chrome, layout, or
  global CSS). Verify zero console/page errors and zero overflow (`scrollWidth <= innerWidth`)
  across `375px` `small`–`desktop` (`light` & `dark`), inspect `.shots/index.html` and changed PNGs,
  then run `npm run clean && npm test`. Link changed light-mode desktop screenshots and include the
  full disk path to `.shots/index.html`.
- **Keep in sync:** Update `buildScenarios` in `tools/shots.tsx` and `docs/TESTING.md` when
  changing routes, views, controls, lifecycle states, or edge cases; update `static/llms.txt` when
  changing `static/rules.dj` (or arena protocol, limits, formats, hardware, or packaging rules).
- **UI style:** Avoid [**LLM UI Smells**](https://gist.github.com/birep/bb865b2799d3f86d55fde62d7911afbb),
  **except** keep uniform `1px` bordered cards, KPI boxes, mini-cards, and callout panels (never
  replace them with hairline divider layouts) — and **never** add thick colored left-hand accent
  bars ("fingernails", e.g. `border-left: 3px solid ...`).
