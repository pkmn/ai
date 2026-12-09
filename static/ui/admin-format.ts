import * as fmt from './format';

export interface EligibilityStatusSummary {
  reason?: string;
  nextEligibleAt?: number;
}

export interface EligibilityLadderInfo {
  ladderId?: string;
  slot?: string;
  name: string;
  nextEligibleAt?: number;
  cooldownVersion?: string;
}

export interface RefundTarget {
  target: string;
  label: string;
  nextEligibleAt: number;
  version?: string;
}

export function formatAge(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export function formatAdminReasonPart(part: string): string {
  let m = /^14-day cooldown active on (.+) \((\d+d) remaining after .+\)\.$/.exec(part);
  if (m) return `${m[1]}: ${m[2]} cooldown.`;
  m = /^14-day cooldown active on (.+)\.$/.exec(part);
  if (m) return `Cooldown: ${m[1]}.`;
  m = /^Active version (\S+) on (.+) is provisional \((.+)\)\.$/.exec(part);
  if (m) return `Provisional ${m[2]} ${m[1]} (${m[3]}).`;
  m = /^Active version (\S+) on (.+) is provisional\.$/.exec(part);
  if (m) return `Provisional ${m[2]} ${m[1]}.`;
  m = /^Active versions on (.+) are provisional\.$/.exec(part);
  if (m) return `Provisional ${m[1]}.`;
  m = /^Version (\S+) passed diagnostic testing; activate or discard/.exec(part);
  if (m) return `Staged ${m[1]} awaiting activation.`;
  if (part === 'Project qualification is pending staff review.') {
    return 'Pending staff review.';
  }
  return part;
}

export function formatAdminReason(reason?: string): string {
  if (!reason) return '';
  return reason
    .split(/\. (?=[A-Z0-9])/)
    .map((p, i, arr) => formatAdminReasonPart(i < arr.length - 1 ? `${p}.` : p))
    .join(' ');
}

interface CooldownGroup {
  names: string[];
  version: string;
  nextEligibleAt: number;
}

function groupLadderCooldowns(
  ladderStatuses?: readonly EligibilityLadderInfo[]
): CooldownGroup[] {
  if (!ladderStatuses?.length) return [];
  const active = ladderStatuses
    .filter(
      (l): l is EligibilityLadderInfo & {nextEligibleAt: number; cooldownVersion: string} =>
        l.nextEligibleAt !== undefined && Boolean(l.cooldownVersion)
    )
    .sort((a, b) => a.nextEligibleAt - b.nextEligibleAt);
  const groups: CooldownGroup[] = [];
  const byKey = new Map<string, CooldownGroup>();
  for (const l of active) {
    const key = `${l.nextEligibleAt}\0${l.cooldownVersion}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.names.push(l.name);
    } else {
      const group: CooldownGroup = {
        names: [l.name],
        version: l.cooldownVersion,
        nextEligibleAt: l.nextEligibleAt,
      };
      byKey.set(key, group);
      groups.push(group);
    }
  }
  return groups;
}

export function buildEligibilityReasonTitle(
  status: EligibilityStatusSummary,
  ladderStatuses?: readonly EligibilityLadderInfo[]
): fmt.LocalizedTitleAttrs | Record<string, never> {
  if (!status.reason) return {};
  const parts: fmt.LocalizedTitlePart[] = [...fmt.parseUtcTextParts(status.reason)];
  const groups = groupLadderCooldowns(ladderStatuses);
  if (groups.length > 0) {
    for (const g of groups) {
      parts.push('\n', {
        prefix: `${g.names.join(', ')} (${g.version}): eligible `,
        epoch: g.nextEligibleAt,
      });
    }
  } else if (status.nextEligibleAt !== undefined) {
    parts.push('\n', {prefix: 'Eligible: ', epoch: status.nextEligibleAt});
  }
  return fmt.localizedTitle(parts, '');
}

export function buildRefundButtonTitle(
  status: EligibilityStatusSummary,
  ladderStatuses?: readonly EligibilityLadderInfo[]
): fmt.LocalizedTitleAttrs | Record<string, never> {
  const groups = groupLadderCooldowns(ladderStatuses);
  if (groups.length === 1) {
    const g = groups[0];
    return fmt.localizedTitle([{
      prefix: `Waive cooldown (${g.names.join(', ')} eligible `,
      epoch: g.nextEligibleAt,
      suffix: ')',
    }], '');
  }
  if (groups.length > 1) {
    const parts: fmt.LocalizedTitlePart[] = ['Waive cooldown'];
    for (const g of groups) {
      parts.push('\n', {
        prefix: `${g.names.join(', ')} (${g.version}): eligible `,
        epoch: g.nextEligibleAt,
      });
    }
    return fmt.localizedTitle(parts, '');
  }
  if (status.nextEligibleAt !== undefined) {
    return fmt.localizedTitle([{
      prefix: 'Waive 24h diagnostic limit (eligible ',
      epoch: status.nextEligibleAt,
      suffix: ')',
    }], '');
  }
  return {};
}

export function buildChipTitle(
  baseTip: string,
  version: string,
  ladderStatus?: EligibilityLadderInfo
): fmt.LocalizedTitleAttrs {
  if (ladderStatus?.nextEligibleAt !== undefined) {
    if (ladderStatus.cooldownVersion === version) {
      return fmt.localizedTitle([
        baseTip,
        {prefix: 'Reupload eligible ', epoch: ladderStatus.nextEligibleAt},
      ]) as fmt.LocalizedTitleAttrs;
    }
    if (ladderStatus.cooldownVersion) {
      return fmt.localizedTitle([
        baseTip,
        {
          prefix: 'Reupload eligible ',
          epoch: ladderStatus.nextEligibleAt,
          suffix: ` (after ${ladderStatus.cooldownVersion})`,
        },
      ]) as fmt.LocalizedTitleAttrs;
    }
    return fmt.localizedTitle([
      baseTip,
      {prefix: 'Retry eligible ', epoch: ladderStatus.nextEligibleAt},
    ]) as fmt.LocalizedTitleAttrs;
  }
  return {title: baseTip};
}

export function buildDetailVersionTitle(
  version: string,
  ladderStatus?: EligibilityLadderInfo
): fmt.LocalizedTitleAttrs | Record<string, never> {
  if (ladderStatus?.nextEligibleAt !== undefined) {
    if (ladderStatus.cooldownVersion === version) {
      return fmt.localizedTitle([
        {prefix: 'Reupload eligible ', epoch: ladderStatus.nextEligibleAt},
      ]);
    }
    if (ladderStatus.cooldownVersion) {
      return fmt.localizedTitle([{
        prefix: 'Reupload eligible ',
        epoch: ladderStatus.nextEligibleAt,
        suffix: ` (after ${ladderStatus.cooldownVersion})`,
      }]);
    }
    return fmt.localizedTitle([
      {prefix: 'Retry eligible ', epoch: ladderStatus.nextEligibleAt},
    ]);
  }
  return {};
}

export function collectRefundTargets(
  status: EligibilityStatusSummary,
  ladderStatuses?: readonly EligibilityLadderInfo[]
): RefundTarget[] {
  const perLadder: RefundTarget[] = [];
  if (ladderStatuses?.length) {
    const seen = new Set<string>();
    const active = ladderStatuses
      .filter(
        (l): l is EligibilityLadderInfo & {
          slot: string;
          nextEligibleAt: number;
          cooldownVersion: string;
        } => l.nextEligibleAt !== undefined && Boolean(l.cooldownVersion) && Boolean(l.slot)
      )
      .sort((a, b) => a.nextEligibleAt - b.nextEligibleAt);
    for (const l of active) {
      if (seen.has(l.slot)) continue;
      seen.add(l.slot);
      perLadder.push({
        target: l.slot,
        label: l.name,
        nextEligibleAt: l.nextEligibleAt,
        version: l.cooldownVersion,
      });
    }
  }
  if (perLadder.length > 0) return perLadder;
  if (status.nextEligibleAt !== undefined) {
    return [{
      target: 'smoke',
      label: '24h diagnostic limit',
      nextEligibleAt: status.nextEligibleAt,
    }];
  }
  return [];
}

export function serializeRefundTargets(
  status: EligibilityStatusSummary,
  ladderStatuses?: readonly EligibilityLadderInfo[]
): string {
  return JSON.stringify(collectRefundTargets(status, ladderStatuses));
}

export function parseRefundTargets(raw?: string): RefundTarget[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: RefundTarget[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (
        typeof obj.target === 'string' &&
        typeof obj.label === 'string' &&
        typeof obj.nextEligibleAt === 'number' &&
        Number.isFinite(obj.nextEligibleAt)
      ) {
        out.push({
          target: obj.target,
          label: obj.label,
          nextEligibleAt: obj.nextEligibleAt,
          ...(typeof obj.version === 'string' ? {version: obj.version} : {}),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}
