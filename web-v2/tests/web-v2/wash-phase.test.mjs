import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { estimateWashEta, segmentWashPhases } from '../../lib/wash-phase.mjs';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/real-washer-cycles-10s.json', import.meta.url), 'utf8'),
);

const toPoints = (rows, includePf = true) =>
  rows.map(([timestamp, power, pf]) => (includePf ? { timestamp, power, pf } : { timestamp, power }));

test('real washer cycles (3 complete cycles from data.zip) segment into wash, rinse, and spin with and without PF', () => {
  for (const [name, rows] of Object.entries(fixture)) {
    for (const includePf of [true, false]) {
      const result = segmentWashPhases(toPoints(rows, includePf));
      const names = result.phases.map(p => p.phase);
      assert.ok(result.idle_w >= 10 && result.idle_w <= 35, `${name} idle_w=${result.idle_w}`);
      assert.ok(names.includes('wash'), `${name} (pf=${includePf}) missing wash: ${names}`);
      assert.ok(names.includes('spin'), `${name} (pf=${includePf}) missing spin: ${names}`);
      assert.ok(names.includes('rinse'), `${name} (pf=${includePf}) missing rinse: ${names}`);
      assert.ok(result.spin_count >= 2, `${name} (pf=${includePf}) expected >=2 spins, got ${result.spin_count}`);
      assert.equal(result.has_heating, false, `${name} should not confuse motor spikes with heating`);
      assert.equal(result.recommended_end_timeout_s, 180);
    }
  }
  // Cycle 3 ends with a strong final high-speed spin (328–377 W, PF 0.98)
  const c3 = segmentWashPhases(toPoints(fixture.cycle3_new_1215, true));
  assert.equal(c3.current_phase, 'spin');
});

test('low-noise YS8000-style baseline and sustained 1600W drum heating are detected accurately', () => {
  const base = 1797400000000;
  const pts = [];
  // 2 min idle (0.26 W)
  for (let i = 0; i < 12; i++) pts.push({ timestamp: base + i * 10000, power: 0.26 });
  // 4 min sustained heating (1650 W)
  for (let i = 12; i < 36; i++) pts.push({ timestamp: base + i * 10000, power: 1650 });
  // 5 min wash (110 W)
  for (let i = 36; i < 66; i++) pts.push({ timestamp: base + i * 10000, power: 110 });
  // 3 min final spin (280 W)
  for (let i = 66; i < 84; i++) pts.push({ timestamp: base + i * 10000, power: 280 });

  const result = segmentWashPhases(pts);
  assert.ok(result.idle_w < 1.0, `expected YS8000 low idle, got ${result.idle_w}`);
  assert.equal(result.has_heating, true);
  assert.equal(result.current_phase, 'spin');
  assert.ok(result.phases.some(p => p.phase === 'heat'));
  assert.ok(result.phases.some(p => p.phase === 'wash'));
  assert.ok(result.phases.some(p => p.phase === 'spin'));
});

test('estimateWashEta handles collecting, history quantiles, dynamic exclusion, and spin finishing anchor', () => {
  const now = 1797400000000;
  const active = { id: 'c-live', started_at: now - 25 * 60_000, ended_at: null, outcome: 'active', program: null };

  // < 3 completed cycles -> collecting
  const collecting = estimateWashEta(active, [
    { id: 'h1', started_at: now - 300 * 60_000, ended_at: now - 250 * 60_000, outcome: 'complete' },
    { id: 'h2', started_at: now - 200 * 60_000, ended_at: now - 160 * 60_000, outcome: 'complete' },
  ], { current_phase: 'wash', spin_count: 0 }, now);
  assert.equal(collecting?.status, 'collecting');
  assert.equal(collecting?.sample_count, 2);

  // >= 3 completed cycles (20m quick, 40m standard, 50m standard, 60m heavy)
  // Since elapsed = 25m, 20m quick is excluded -> remaining estimated from [40, 50, 60]
  const history = [20, 40, 50, 60].map((mins, i) => ({
    id: `h${i}`,
    started_at: now - (500 - i * 100) * 60_000,
    ended_at: now - (500 - i * 100 - mins) * 60_000,
    outcome: 'complete',
  }));
  const ready = estimateWashEta(active, history, { current_phase: 'rinse', spin_count: 1 }, now);
  assert.equal(ready?.status, 'ready');
  assert.equal(ready?.sample_count, 3);
  assert.ok(ready.min_minutes >= 10 && ready.max_minutes <= 40);

  // Spin anchor at 25+ min overrides with tight finishing window
  const finishing = estimateWashEta(active, history, { current_phase: 'spin', spin_count: 2 }, now);
  assert.equal(finishing?.status, 'finishing');
  assert.equal(finishing?.min_minutes, 1);
  assert.equal(finishing?.max_minutes, 6);
});
