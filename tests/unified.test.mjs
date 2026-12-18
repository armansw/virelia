import test from 'node:test';
import assert from 'node:assert/strict';
import {orchestrateDynamic} from '../agents.mjs';
import {violetConnections} from '../violet.mjs';
import {readFileSync} from 'node:fs';

test('Auto cannot expand an unavailable worker selection to subscriptions', async t=>{
  const mock=t.mock.method(globalThis,'fetch',async()=>{ throw Error('unexpected request') });
  await assert.rejects(orchestrateDynamic('hello','/tmp',{
    connections:[{id:'bridge',enabled:true,provider:'antigravity',kind:'openai_compat'}],
    orchestrator:{workerIds:['missing']}
  }),/available worker/);
  assert.equal(mock.mock.callCount(),0);
});

test('Auto follows selected workers even after a subscription turn',async t=>{
  const [local] = violetConnections();
  const connections=[local,{id:'bridge',enabled:true,provider:'antigravity',kind:'openai_compat'}];
  const calls=[];
  t.mock.method(globalThis,'fetch',async url=>{
    calls.push(new URL(url).hostname);
    if (String(url).endsWith('/models')) return Response.json({active:local.model,busy:false,models:[{id:local.model,ready:true}]});
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
  });
  const result=await orchestrateDynamic('continue','/tmp',{connections,orchestrator:{workerIds:[local.id]},lastWorkerId:'bridge'});
  assert.equal(result.final,'ok');
  assert.deepEqual(calls,['127.0.0.1','127.0.0.1']);
});

test('one Virelia entry point with a combined picker and session restoration',()=>{
  const js=readFileSync(new URL('../webapp/app.js',import.meta.url),'utf8');
  assert.doesNotMatch(js,/VIOLET Studio|Virelia Local/i);
  assert.match(js,/Local models/);
  assert.match(js,/Subscriptions/);
  assert.match(js,/switchView\('chat',\{keepActiveThread:true\}\)/);
});
