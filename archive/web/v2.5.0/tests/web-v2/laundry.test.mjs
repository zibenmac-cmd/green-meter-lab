import assert from 'node:assert/strict';
import test from 'node:test';
import {
  estimatePollingWindowEnergy,
  estimateRemainingEta,
  segmentWasherPhases,
} from '../../lib/laundry-v25.mjs';

test('segmentWasherPhases adapts across cold top-load and 1800W heated drum washers', () => {
  const start = Date.parse('2026-11-27T18:00:00+08:00');
  // 1) 冷水波轮机：洗涤(~150W) -> 换水低谷(~12W, 60s) -> 漂洗(~110W) -> 脱水(~360W)
  const coldPoints = [];
  for (let m = 0; m < 30; m++) {
    const t = start + m * 60000;
    const power = m < 10 ? 150 : m === 10 ? 12 : m < 22 ? 110 : 360;
    coldPoints.push({ first: t, last: t + 59000, power });
  }
  const coldRes = segmentWasherPhases(coldPoints, start, null);
  assert.equal(coldRes.currentPhase, 'spin');
  assert.deepEqual(
    coldRes.autoMarks.map((m) => m.phase),
    ['wash', 'rinse', 'spin'],
  );

  // 2) 带 1850W 电加热滚筒洗衣机：加热洗涤不会误判成脱水
  const hotPoints = [];
  for (let m = 0; m < 15; m++) {
    const t = start + m * 60000;
    const power = m < 8 ? 1850 : 165;
    hotPoints.push({ first: t, last: t + 59000, power });
  }
  const hotRes = segmentWasherPhases(hotPoints, start, null);
  assert.notEqual(hotRes.currentPhase, 'spin');
  assert.equal(hotRes.autoMarks[0].phase, 'wash');
});

test('segmentWasherPhases works under sparse Wi-Fi polling bursts (12s sample / 48s gap)', () => {
  const start = Date.parse('2026-11-27T19:00:00+08:00');
  const sparsePoints = [];
  for (let m = 0; m < 26; m++) {
    const t = start + m * 60000;
    const power = m < 8 ? 140 : m === 8 ? 10 : m < 19 ? 105 : 340;
    sparsePoints.push({ first: t, last: t + 12000, power });
  }
  const res = segmentWasherPhases(sparsePoints, start, null);
  assert.equal(res.currentPhase, 'spin');
  assert.ok(res.autoMarks.some((mk) => mk.phase === 'rinse'));
  assert.ok(res.autoMarks.some((mk) => mk.phase === 'spin'));
});

test('estimateRemainingEta stays locked until 3 completed cycles, then predicts range', () => {
  const now = Date.parse('2026-11-27T20:10:00+08:00');
  const active = { id: 'c-now', started_at: now - 10 * 60000, outcome: 'active' };
  const twoHistory = [
    { id: 'c1', started_at: now - 7200000, ended_at: now - 7200000 + 40 * 60000, outcome: 'complete' },
    { id: 'c2', started_at: now - 3600000, ended_at: now - 3600000 + 42 * 60000, outcome: 'suspected_finished' },
  ];

  const locked = estimateRemainingEta(active, twoHistory, 'wash', now);
  assert.equal(locked.ready, false);
  assert.equal(locked.completedCount, 2);

  const threeHistory = [
    ...twoHistory,
    { id: 'c3', started_at: now - 10800000, ended_at: now - 10800000 + 41 * 60000, outcome: 'complete' },
  ];
  const unlocked = estimateRemainingEta(active, threeHistory, 'wash', now);
  assert.equal(unlocked.ready, true);
  assert.ok(unlocked.minMinutes >= 25 && unlocked.maxMinutes <= 36);
});

test('estimatePollingWindowEnergy extrapolates multi-socket polling gaps transparently', () => {
  const t0 = Date.parse('2026-11-27T21:00:00+08:00');
  const readings = [];
  // 模拟 3 分钟轮询：每分钟驻留采集 12 秒 (200W)，断开 48 秒切去其他插座
  for (let cycle = 0; cycle < 3; cycle++) {
    const base = t0 + cycle * 60000;
    const sid = `poll-${cycle}`;
    for (let s = 0; s <= 12; s += 4) {
      readings.push({ timestamp: base + s * 1000, power: 200, session_id: sid });
    }
  }
  const est = estimatePollingWindowEnergy(readings, t0, t0 + 180000);
  assert.equal(est.hasPollingGaps, true);
  assert.equal(est.sampledSeconds, 36);
  assert.equal(est.polledSpanSeconds, 132);
  // 132 秒 * 200W = 0.007333 kWh，远高于仅算驻留 36 秒的 0.002000 kWh
  assert.ok(Math.abs(est.sampledKwh - 0.002) < 0.0001);
  assert.ok(Math.abs(est.extrapolatedKwh - (200 * 132) / 3600000) < 0.0001);
});
