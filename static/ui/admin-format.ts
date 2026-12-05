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
