import assert from 'node:assert/strict';
import test from 'node:test';
import { runApiProvider, discoverModels } from '../agents.mjs';
import { violetConnections } from '../violet.mjs';

const profiles = violetConnections();
const models = profiles.map(c => ({id:c.model, ready:true}));
test('VIOLET lists profiles, switches once and keeps long history intact', async t => {
  let active = models[0].id;
  let switches = 0;
  const conn = profiles[2];
  t.mock.method(globalThis,'fetch', async (url, opts) => {
    const path = new URL(url).pathname;
    if (path === '/api/hub/models') return Response.json({active, switching:false, busy:false, models});
    const body = JSON.parse(opts.body);
    if (path === '/api/hub/switch') {
      switches++;
      active = body.model_id;
      return Response.json({ok:true});
    }
    assert.equal(path,'/v1/chat/completions');
    assert.equal(opts.headers['X-Violet-Model'],active);
    assert.equal(body.messages.length,7);
    assert.equal(body.messages[0].content.length,8000);
    assert.equal(body.violet_compact,true);
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"usage":{"prompt_tokens":9000,"completion_tokens":1,"compacted_turns":3}}\n\ndata: [DONE]\n\n');
  });
  assert.equal((await discoverModels(conn)).models.length,4);
  const history = Array.from({length:6},(_,i)=>({role:i%2?'assistant':'user',text:'a'.repeat(8000)}));
  const reply = await runApiProvider(conn,'Test',{history});
  assert.equal(reply.output,'ok');
  assert.equal(reply.tokens.compactedTurns,3);
  assert.equal(switches,1);
});
test('busy provider cannot be unloaded for another model', async t => {
  const mock=t.mock.method(globalThis,'fetch',async ()=>Response.json({active:models[0].id,models,busy:true}));
  // A busy hub is a normal failed result (errorKind busy), not a throw, so
  // Auto can fall back and a council keeps the other members' answers.
  const r = await runApiProvider(profiles[2],'Test');
  assert.equal(r.ok,false);
  assert.equal(r.errorKind,'busy');
  assert.match(r.providerMessage,/busy/);
  assert.equal(mock.mock.callCount(),1);
});
test('VIOLET requests stay on loopback', async () => {
  const r = await runApiProvider({...profiles[0],baseUrl:'https://example.org'},'Test');
  assert.equal(r.ok,false);
  assert.match(r.providerMessage,/local hub/);
});
test('aborting a streaming VIOLET reply preserves partial text and thinking trace', async t => {
  const conn = profiles[0];
  const ac = new AbortController();
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const path = new URL(url).pathname;
    if (path === '/api/hub/models') return Response.json({active:conn.model, switching:false, busy:false, models});
    const body = JSON.parse(opts.body);
    assert.equal(body.reasoning_effort, 60);
    const enc = new TextEncoder();
    const chunks = [
      'data: {"choices":[{"delta":{"reasoning_content":"Step 1: check."}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Partial answer written so far"}}]}\n\n',
    ];
    let idx = 0;
    const stream = new ReadableStream({
      pull(ctrl) {
        if (idx < chunks.length) {
          ctrl.enqueue(enc.encode(chunks[idx++]));
        } else {
          ac.abort();
          ctrl.error(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        }
      },
    });
    return new Response(stream);
  });
  const reply = await runApiProvider(conn, 'Test', { signal: ac.signal, thinking: 'medium' });
  assert.equal(reply.ok, false);
  assert.equal(reply.output, 'Partial answer written so far');
  assert.equal(reply.blocks.find((b) => b.type === 'thinking')?.text, 'Step 1: check.');
  assert.equal(reply.blocks.find((b) => b.type === 'thinking')?.status, 'done');
});
