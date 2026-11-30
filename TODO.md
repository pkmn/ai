# `pkmn.ai` Planned Work Items

---

## 9. Global Ladder History Chart Controls (`30d` / `90d` / `All`, Version Markers & KotH Banner)

`server/render.tsx` currently renders filter-responsive static SVG history charts for the top 10
entries on `/arena/ladders/:name/`. Add:

1. **Range tabs (`30d` / `90d` / `All`):** Client-side tabs toggling pre-rendered SVG `<g>` layers
   (or filtering snapshot points).
2. **Version milestone markers (`● vX.Y.Z`):** On `#history`, mark UTC days where a newer `version_id`
   becomes a project family's top non-provisional version (`<circle>` + `<title>vX.Y.Z</title>` /
   label).
3. **King of the Hill reign banner:** Compact summary bar below `#history` listing settled `#1` reigns
   (agent, version, start/end dates, consecutive days, peak Elo).
4. **Verification:** Add `tools/shots.tsx` + `docs/TESTING.md` scenarios; verify zero console/page
   errors and zero overflow across `375px`–`desktop` in `npm run shots`.

---

## 10. Profile Multi-Version Convergence Chart (`View B`: Date vs. `Matches 1..N`)

`server/profile.tsx` currently renders only the Version Lineage step chart (`View A`) on
`/projects/:slug/`. Add a view toggle on the `Versions` chart switching between:

1. **Lineage (`View A`):** Chronological version step chart (`rating_elo`, $\pm 1.96\,\text{SE}$ error
   bars, $\Delta\text{Elo}$).
2. **Calendar (`View B — Date`):** Multi-version `rating_snapshots` over `day_utc` with $\pm 95\%$
   confidence ribbons.
3. **Convergence (`View B — Matches 1..N`):** Multi-version `rating_snapshots` aligned at $x = 0$ by
   `matches_played` (`Match 1..N`) to compare convergence speed across versions.

Add `tools/shots.tsx` + `docs/TESTING.md` scenarios and verify via `npm run shots`, `npm run test`,
and `npx vitest run`.
