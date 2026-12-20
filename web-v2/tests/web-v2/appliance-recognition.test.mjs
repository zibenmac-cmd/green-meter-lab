import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  FEATURE_VERSION,
  extractTemporalFeatures,
  features,
  predict,
  predictAppliance,
  train,
  trainApplianceClassifier,
  voteWindow,
} from '../../lib/learning-v2.mjs';

const realLab = JSON.parse(
  readFileSync(new URL('./fixtures/real-appliances-lab.json', import.meta.url), 'utf8'),
);

test('features() and train()/predict() support 32-point 1600Hz YS8000 frames natively', () => {
  const profile32 = 'adc-shape-v1|socket128|client|192.168.1.1|8266|1600|32';
  const v32 = Array.from({ length: 32 }, (_, j) => Math.round(160 * Math.sin((2 * Math.PI * j) / 32) - 8));
  const i32 = amp => v32.map((_, j) => Math.round(amp * Math.sin((2 * Math.PI * j) / 32) + 44));
  assert.equal(features(v32, i32(30)).length, 12);

  const makeCapture = (state, amp, idx) => {
    const start = Date.parse('2026-12-20T08:00:00Z') + idx * 30_000;
    const cur = i32(amp);
    const vals = features(v32, cur);
    return {
      id: `ys32-${idx}`,
      label: { applianceID: 'dryer-1', applianceName: '吹风机', state },
      profile: profile32,
      source: 'device_user_label',
      featureVersion: FEATURE_VERSION,
      startedAt: new Date(start).toISOString(),
      endedAt: new Date(start + 20_000).toISOString(),
      windows: Array.from({ length: 20 }, (_, j) => ({
        time: new Date(start + (j + 1) * 1000).toISOString(),
        values: vals,
        frames: 50,
        voltagePreviewADC: v32,
        currentPreviewADC: cur,
      })),
    };
  };

  // Multi-mode appliance: cold air (amp 30) AND hot air (amp 240) under the same applianceID
  const captures = [
    makeCapture('off', 0, 0),
    makeCapture('off', 0, 1),
    makeCapture('off', 0, 2),
    makeCapture('running', 30, 3),
    makeCapture('running', 30, 4),
    makeCapture('running', 30, 5),
    makeCapture('running', 240, 6),
    makeCapture('running', 240, 7),
    makeCapture('running', 240, 8),
  ];

  const model = train(captures, profile32);
  assert.equal(model.validation.passed, true);
  const runningClass = model.classes.find(c => c.key === 'dryer-1|running');
  assert.ok(runningClass.prototypes.length >= 2, 'multi-mode appliance should form >=2 sub-prototypes');
  assert.equal(predict(model, features(v32, i32(30))).appliance, '吹风机');
  assert.equal(predict(model, features(v32, i32(240))).appliance, '吹风机');
  assert.equal(predict(model, features(v32, i32(0))).stateCode, 'off');
  assert.equal(predict(model, features(v32, i32(2500))).key, null);
});

test('voteWindow smooths 1-second transient glitches while locking onto 3-of-5 majority', () => {
  const hit = { key: 'washer|running', appliance: '洗衣机', stateCode: 'running' };
  const miss = { key: null, appliance: null, state: '未知' };
  let h = [];
  for (const step of [hit, hit, miss, hit]) {
    const out = voteWindow(h, step, 5, 3);
    h = out.history;
    if (h.length < 4) assert.equal(out.match, null);
    else assert.equal(out.match?.key, 'washer|running');
  }
  // One more glitch still keeps >=3 votes in 5s window when next hit arrives
  h = voteWindow(h, miss, 5, 3).history;
  const recovered = voteWindow(h, hit, 5, 3);
  assert.equal(recovered.match?.key, 'washer|running');
});

test('multi-prototype electrical + temporal classifier achieves high LOO accuracy on real data.zip recordings (including 3/3 washers)', () => {
  const dataset = realLab.map(rec => ({
    rec_id: rec.rec_id,
    appliance: rec.appliance,
    vector: extractTemporalFeatures(
      rec.samples.map(([power, pf, q, ithd]) => ({ power, pf, q, ithd })),
    ),
  }));

  let correct = 0;
  let washerCorrect = 0;
  let washerTotal = 0;
  const errors = [];
  for (let i = 0; i < dataset.length; i++) {
    const heldOut = dataset[i];
    const trainSet = dataset.filter((_, j) => j !== i);
    const model = trainApplianceClassifier(trainSet);
    const pred = predictAppliance(model, heldOut.vector);
    if (heldOut.appliance === '洗衣机') washerTotal += 1;
    if (pred.appliance === heldOut.appliance) {
      correct += 1;
      if (heldOut.appliance === '洗衣机') washerCorrect += 1;
    } else {
      errors.push(`${heldOut.rec_id}: expected=${heldOut.appliance}, got=${pred.appliance}`);
    }
  }
  const accuracy = correct / dataset.length;
  assert.equal(washerTotal, 3);
  assert.equal(washerCorrect, 3, `all 3 real washers should be recognized; errors=${errors.join('; ')}`);
  assert.ok(accuracy >= 0.80, `expected >=80% LOO accuracy, got ${(accuracy * 100).toFixed(1)}% (${correct}/${dataset.length}); errors=${errors.join('; ')}`);
});
