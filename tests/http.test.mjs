import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../server/index.mjs';
import { isValidPubkey } from '../server/solana.mjs';
import { jupiterSwapUrl } from '../server/blinks.mjs';

const server = createServer();
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
test.after(()=>server.close());
const get = (p,options) => fetch('http://127.0.0.1:'+server.address().port+p,options);
test('invalid trades rejected before upstream calls', async () => {
  for (const endpoint of ['evaluate','paper-trades']) {
    for (const orderUsd of [0,-1,1e12,'Infinity']) {
      const body=JSON.stringify({assetId:'spacex',mint:'1'.repeat(32),orderUsd});
      assert.equal((await get('/api/'+endpoint,{method:'POST',body})).status,400);
    }
  }
});
test('action preflight and pinned mint', async () => {
  const p='/api/actions/guard';
  const pre=await get(p,{method:'OPTIONS'});
  assert.equal(pre.status,204);
  assert.equal(pre.headers.get('x-action-version'),'2.2');
  const card=await (await get(p+'?mint='+'1'.repeat(32)+'&limit=50&usd=935')).json();
  assert.ok(card.links.actions[0].href.endsWith('limit=50&mint='+'1'.repeat(32)+'&usd=935'));
});
test('valid addresses decode to 32 bytes', () => {
  assert.ok(isValidPubkey('1'.repeat(32)));
  assert.ok(!isValidPubkey('1'.repeat(33)));
  assert.ok(!isValidPubkey('z'.repeat(44)));
  assert.ok(jupiterSwapUrl('TOKEN','SELL').includes('/TOKEN-'));
});
test('static files restricted to public directory',async () => {
  for (const p of ['/server/index.mjs','/%2e%2e%2fpackage.json','/%XX']) assert.ok((await get(p)).status >= 400);
});
