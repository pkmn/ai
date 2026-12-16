import type * as arena from '../../server/arena';
import {Child} from '../dom';

import * as fmt from './format';

export function diagnosticActiveSlot(
  d: Pick<arena.LiveDiagnostic, 'activeSlot' | 'p1' | 'p2'>
): 'p1' | 'p2' | undefined {
  if (d.activeSlot === 'p1' || d.activeSlot === 'p2') return d.activeSlot;
  if (d.p1?.thinking) return 'p1';
  if (d.p2?.thinking) return 'p2';
  return undefined;
}

export function isDiagnosticVgcPreview(
  d: Pick<arena.LiveDiagnostic, 'phase' | 'format'>
): boolean {
  return d.phase === 'preview' && fmt.timerSettingsForFormat(d.format).timeoutAutoChoose;
}

export function renderLiveDiagnosticMeta(
  d: arena.LiveDiagnostic,
  nowSeconds: number
): Child {
  const active = diagnosticActiveSlot(d);
  const isVgcPreview = isDiagnosticVgcPreview(d);
  const turnDt = active && d.turnStartedAt > 0 ? Math.max(0, nowSeconds - d.turnStartedAt) : 0;
  const deductBank = Boolean(active && d.phase !== 'init' && !isVgcPreview);
  const p1Bank = Math.max(
    0,
    Math.round((d.p1.bankSeconds || 0) - (deductBank && active === 'p1' ? turnDt : 0))
  );
  const p2Bank = Math.max(
    0,
    Math.round((d.p2.bankSeconds || 0) - (deductBank && active === 'p2' ? turnDt : 0))
  );
  const stepLabel = d.phase === 'init'
    ? 'Initializing'
    : d.phase === 'preview'
      ? 'Team Preview'
      : `Turn ${d.turn}`;
  const inc = Math.round(d.incrementSeconds || 0);
  const maxRam = Math.max(d.p1.peakRam ?? 0, d.p2.peakRam ?? 0);

  return (
    <>
      {active && (
        <>
          <span className='yes'>{'\u25cf'} {active.toUpperCase()} thinking</span>
          {' · '}
        </>
      )}
      {stepLabel}
      {active && d.turnBudgetSeconds > 0 && (
        <>
          {' · '}
          <span id='diag-turn'>{turnDt}s</span>/{Math.round(d.turnBudgetSeconds)}s
        </>
      )}
      {' · '}
      <span title={inc > 0 ? `+${inc}s/turn increment` : undefined}>
        P1 <span id='diag-p1-bank'>{p1Bank}s</span> · P2 <span id='diag-p2-bank'>{p2Bank}s</span>
      </span>
      {maxRam > 0 && (
        <>
          {' · '}
          {Math.round(maxRam).toLocaleString('en-US')} MiB
        </>
      )}
      {d.startedAt > 0 && (
        <>
          {' · '}
          <span {...fmt.localizedTitle([{prefix: 'Started ', epoch: d.startedAt}])}>
            <span id='diag-elapsed'>
              {fmt.formatElapsedSeconds(Math.max(0, nowSeconds - d.startedAt))}
            </span>
          </span>
        </>
      )}
    </>
  );
}
