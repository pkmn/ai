import type {Child} from '../dom';

export type SurveyInterestLevel = 'none' | 'interested' | 'support' | 'entered';
export type SurveyStoredLevel = 'interested' | 'support' | 'entered';
export type SurveyModifier = 'blitz' | 'teambuilding' | 'draft' | 'limited';

export interface SurveyFormatInfo {
  id: string;
  name: string;
  ladderHref?: string;
}

export interface SurveyModifierInfo {
  id: SurveyModifier;
  label: string;
}

export interface SurveyPick {
  level: SurveyInterestLevel;
  mods: SurveyModifier[];
}

export interface SurveyStoredPick {
  level: SurveyStoredLevel;
  mods: SurveyModifier[];
}

export interface SurveyFormatAggregate {
  id: string;
  entered: number;
  support: number;
  interested: number;
  total: number;
  blitz: number;
  teambuilding: number;
  draft: number;
  limited: number;
}

export interface SurveyResultsSummary {
  respondentCount: number;
  formats: SurveyFormatAggregate[];
}

export interface SurveyAdminResponseItem {
  discordId: string;
  discordUsername: string;
  project?: {slug: string; name: string};
  picks: Record<string, SurveyStoredPick>;
  notes: string;
  createdAt: number;
  updatedAt: number;
}

export function renderSurveyFormatNameNode(fmt: SurveyFormatInfo): Child {
  if (fmt.ladderHref) {
    return <a href={fmt.ladderHref}><strong>{fmt.name}</strong></a>;
  }
  return <strong>{fmt.name}</strong>;
}

export function renderSurveyStatusNode(opts: {dirty?: boolean; saved?: boolean}): Child {
  if (opts.dirty) return <span className='warn'>Unsaved changes</span>;
  if (opts.saved) {
    return (
      <>
        <span className='yes'>Saved</span>{' '}
        <span className='muted'>— included in community results (editable anytime).</span>
      </>
    );
  }
  return (
    <span className='muted'>Select formats you would target in ladders or tournaments.</span>
  );
}

export function renderSurveyModsCellInner(
  formatId: string,
  pick: SurveyPick | undefined,
  modifiers: readonly SurveyModifierInfo[]
): Child {
  const effective = pick ?? {level: 'none' as const, mods: []};
  if (effective.level === 'none') {
    return <span className='muted'>—</span>;
  }
  return (
    <div className='mod-group'>
      {modifiers.map(m => {
        const id = `mod-${formatId}-${m.id}`;
        const checked = effective.mods.includes(m.id);
        return (
          <label htmlFor={id}>
            <input
              type='checkbox'
              id={id}
              data-fmt={formatId}
              data-mod={m.id}
              checked={checked}
            />
            <span>{m.label}</span>
          </label>
        );
      })}
    </div>
  );
}

export function renderSurveyResultsRows(opts: {
  results: SurveyResultsSummary;
  formats: readonly SurveyFormatInfo[];
  modifiers: readonly SurveyModifierInfo[];
  sort: 'demand' | 'ready' | 'order';
}): Child {
  const byId = new Map(opts.formats.map(f => [f.id, f]));
  const rows = [...opts.results.formats];
  if (opts.sort === 'demand') {
    rows.sort((a, b) => (b.total - a.total) || ((b.entered + b.support) - (a.entered + a.support)));
  } else if (opts.sort === 'ready') {
    rows.sort((a, b) => ((b.entered + b.support) - (a.entered + a.support)) || (b.total - a.total));
  }
  let maxTotal = 1;
  for (const r of rows) if (r.total > maxTotal) maxTotal = r.total;

  return (
    <>
      {rows.map(c => {
        const fmt = byId.get(c.id);
        if (!fmt) return undefined;
        const wE = (c.entered / maxTotal) * 100;
        const wS = (c.support / maxTotal) * 100;
        const wI = (c.interested / maxTotal) * 100;
        return (
          <tr>
            <td>{renderSurveyFormatNameNode(fmt)}</td>
            <td className={`num${c.entered ? ' yes' : ' muted'}`}>{c.entered || '—'}</td>
            <td className={`num${c.support ? '' : ' muted'}`}>{c.support || '—'}</td>
            <td className={`num${c.interested ? '' : ' muted'}`}>{c.interested || '—'}</td>
            <td className='num'><strong>{c.total}</strong></td>
            <td>
              <div className='dist-bar'>
                {wE > 0 && <div className='dist-entered' style={`width:${wE}%`} />}
                {wS > 0 && <div className='dist-support' style={`width:${wS}%`} />}
                {wI > 0 && <div className='dist-interested' style={`width:${wI}%`} />}
              </div>
            </td>
            {opts.modifiers.map(m => {
              const v = c[m.id] || 0;
              return <td className={`num${v ? '' : ' muted'}`}>{v || '—'}</td>;
            })}
          </tr>
        );
      })}
    </>
  );
}

export function renderSurveyResponsesRows(opts: {
  responses: readonly SurveyAdminResponseItem[];
  formats: readonly SurveyFormatInfo[];
  modifiers: readonly SurveyModifierInfo[];
  filter: string;
}): Child {
  const modLabels = new Map<string, string>(opts.modifiers.map(m => [m.id, m.label]));
  const filtered = opts.filter === 'all'
    ? opts.responses
    : opts.responses.filter(r => Boolean(r.picks[opts.filter]));

  if (filtered.length === 0) {
    const msg = opts.responses.length === 0
      ? 'No responses yet.'
      : 'No responses match this filter.';
    return <tr><td colSpan={4} className='muted'>{msg}</td></tr>;
  }

  return (
    <>
      {filtered.map(r => {
        const items: Child[] = [];
        for (const f of opts.formats) {
          if (opts.filter !== 'all' && f.id !== opts.filter) continue;
          const p = r.picks[f.id];
          if (!p) continue;
          const lvl = p.level === 'entered'
            ? <span className='yes'>Entered</span>
            : p.level === 'support'
              ? 'Support'
              : <span className='muted'>Interested</span>;
          const mods = p.mods.length > 0
            ? ` + ${p.mods.map(m => modLabels.get(m) ?? m).join(', ')}`
            : '';
          if (items.length > 0) items.push(' · ');
          items.push(
            <span className='resp-item'>
              <strong>{f.name}</strong> ({lvl}{mods})
            </span>
          );
        }
        return (
          <tr>
            <td><code>@{r.discordUsername}</code></td>
            <td className={r.project ? undefined : 'muted'}>
              {r.project
                ? <a href={`/projects/${encodeURIComponent(r.project.slug)}/`}>{r.project.name}</a>
                : '—'}
            </td>
            <td className='wrap'>
              <div className='resp-list'>
                {items.length > 0 ? items : <span className='muted'>—</span>}
              </div>
            </td>
            <td className={`wrap${r.notes ? '' : ' muted'}`}>{r.notes || '—'}</td>
          </tr>
        );
      })}
    </>
  );
}
