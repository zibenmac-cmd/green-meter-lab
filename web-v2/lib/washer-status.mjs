// Shared by the board, the one-shot local reminder and the binding editor.
export const MINUTE = 60_000;
const floorPattern = /^(?:第\s*)?([1-9]\d?|100)\s*(?:楼|层|F)(?![a-z])/i;
export function washerFloor(item, placement) {
  const match = floorPattern.exec(item.name.trim());
  return item.floor_number ?? placement ?? (match ? Number(match[1]) : null);
}

export function placeOf(d) {
  const floor = d.floor_number == null ? '楼层待确认' : d.floor_number + ' 楼';
  const name = d.name.trim().replace(floorPattern,'').replace(/^[ ·\-]+/,'') || '洗衣机';
  const machine = name.replace(/^洗衣机\s*(\d+)$/, '$1 号机');
  return { floor, name: machine, label: [floor,d.location,machine].filter(Boolean).join(' · ') };
}

export function statusOf(d, now) {
  const issued = d.reading_at;
  const fresh = Number.isFinite(issued) && now - issued < MINUTE && issued <= now + MINUTE;
  if (d.offline || d.gateway_online === false) return 'offline';
  if (!d.collecting || !fresh) return 'unknown';
  if (d.data_source !== 'meter' && d.data_source !== 'demo' && d.data_source !== 'simulator') return 'unknown';
  if (d.supply_off) return 'disabled';
  if (d.state === 'running') {
    return d.eta?.max_minutes > 0 && d.eta.max_minutes <= 8 ? 'soon' : 'running';
  }
  if (!['off','standby'].includes(d.state)) return 'unknown';
  // A pause in a cycle (e.g. filling) must never count as free.
  if (d.active_cycle_started_at != null) return 'paused';
  if (d.last_finished_at != null && now >= d.last_finished_at && now - d.last_finished_at < 15 * MINUTE) return 'finished';
  return 'idle';
}

export function ranked(devices, now) {
  const order = ['idle','soon','running','paused','finished','unknown','disabled','offline'];
  return devices.map(d => ({...d, status:statusOf(d, now), place:placeOf(d)})).sort((a,b) =>
    Number(a.data_source === 'simulator') - Number(b.data_source === 'simulator') ||
    order.indexOf(a.status) - order.indexOf(b.status) ||
    (a.eta?.max_minutes ?? Infinity) - (b.eta?.max_minutes ?? Infinity) ||
    (a.floor_number ?? 101) - (b.floor_number ?? 101) ||
    a.name.localeCompare(b.name,'zh-CN',{numeric:true}));
}

// Reminders only fire on a later fresh IDLE sample for the same real meter.
export function reminderReady(d, armedAt, now) {
  return d?.data_source === 'meter' && d.reading_at > armedAt && statusOf(d, now) === 'idle';
}
