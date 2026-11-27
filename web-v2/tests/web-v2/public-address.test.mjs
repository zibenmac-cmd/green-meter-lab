import test from 'node:test';
import assert from 'node:assert/strict';
import {publicAddressRedirect} from '../../lib/public-address.mjs';

test('legacy browser pages redirect to clean address and preserve path',()=>{
  const r=publicAddressRedirect(new Request('https://green-meter-lab-v2.ziben-mac.workers.dev/example?view=1'));
  assert.equal(r.status,302);
  assert.equal(r.headers.get('Location'),'https://um-sdg-greenpower.pages.dev/example?view=1');
});
test('new origin and existing API uploads never redirect',()=>{
  assert.equal(publicAddressRedirect(new Request('https://um-sdg-greenpower.pages.dev/')),null);
  assert.equal(publicAddressRedirect(new Request('https://green-meter-lab-v2.ziben-mac.workers.dev/api/auth/status')),null);
  assert.equal(publicAddressRedirect(new Request('https://green-meter-lab-v2.ziben-mac.workers.dev/api/ingest',{method:'POST'})),null);
});
