import { expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';
import { CodexAppServerAgent } from './index';
import type { CodexAppServerOptions } from './index';

// A stdio peer for requests and failures that can't reliably be forced through
// the live CLI. Keep stderr and private RPC diagnostics out of Mastra output.
const script = String.raw`
const send=msg=>console.log(JSON.stringify(msg));
const threadId='session-'+process.pid;
const turnId='turn';
const event=(method,params={})=>send({method,params:{threadId,turnId,...params}});
const item={type:'agentMessage',phase:'final_answer',id:'answer'};
const finish=(text,status='completed')=>{
 event('item/started',{item});
 event('item/completed',{item:{...item,text}});
 event('turn/completed',{turn:{id:turnId,status}});
};
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params,result}=JSON.parse(line);
 const reply=result=>send({id,result});
 if(method==='initialize')reply({});
 if(method==='thread/start'||method==='thread/resume')reply({thread:{id:threadId}});
 if(method==='turn/start'){
  const prompt=params.input[0].text;
  if(prompt==='disconnect'){console.error('private');process.exit(1)}
  if(prompt==='malformed'){console.log('private');return}
  if(prompt==='rpc-error'){send({id,error:{message:'private'}});return}
  event('item/started',{item:{...item,id:'note',phase:'commentary'}});
  event('item/agentMessage/delta',{itemId:'note',delta:'private'});
  event('item/completed',{item:{...item,id:'note',phase:'commentary',text:'private'}});
  event('item/started',{item});
  event('item/agentMessage/delta',{turnId:'old',itemId:item.id,delta:'private'});
  event('item/agentMessage/delta',{threadId:'other',itemId:item.id,delta:'private'});
  reply({turn:{id:turnId}});
  if(prompt==='wait'){event('item/agentMessage/delta',{itemId:item.id,delta:'Waiting'});return}
  if(prompt==='tools'){
   const tool={id:'call',type:'mcpToolCall',tool:'search',server:'docs',arguments:{secret:'private'}};
   event('item/started',{item:tool});
   event('item/completed',{item:{...tool,status:'completed',result:'private'}});
   finish('found');return;
  }
  if(prompt==='approve'){
   send({method:'item/commandExecution/requestApproval',id:'permission',params:{threadId,turnId,command:'test'}});
   return;
  }
  if(prompt==='failed'){finish('partial','failed');return}
  if(params.outputSchema?.properties?.count){finish(prompt==='invalid'?'{}':'{"count":3}');return}
  finish(prompt);
 }
 if(id==='permission')finish(result.decision);
 if(method==='turn/steer'&&params.expectedTurnId===turnId&&params.threadId===threadId){
  reply({});
  finish('Waiting '+params.input[0].text);
 }
});
`;
function make(onApproval?: CodexAppServerOptions['onApproval']) {
  const agent = new CodexAppServerAgent({
    id: 'editor',
    description: 'Editor',
    server: { executable: process.execPath, args: ['-e', script, '--'] },
    onApproval,
  });
  onTestFinished(() => agent.close());
  return agent;
}
it('steers the intended run without leaking concurrent output, stale events or commentary', async () => {
  const agent = make();
  const stream = await agent.stream('wait', { runId: 'draft' });
  let text = '';
  for await (const part of stream.textStream) {
    text += part;
    if (text === 'Waiting') {
      expect((await agent.generate('other')).text).toBe('other');
      await expect(agent.generate('collision', { runId: 'draft' })).rejects.toThrow(/already active/);
      await agent.steer('draft', 'done');
    }
  }
  expect(text).toBe('Waiting done');
  await expect(agent.steer('draft', 'late')).rejects.toThrow(/active run/);
});
it('cancels a running turn and can start another', async () => {
  const agent = make();
  const stop = new AbortController();
  const stream = await agent.stream('wait', { signal: stop.signal });
  const errors = [];
  for await (const part of stream.fullStream) {
    if (part.type === 'text-delta') stop.abort(new Error('cancelled'));
    if (part.type === 'error') errors.push(String(part.payload.error));
  }
  expect(errors).toEqual(['Error: cancelled']);
  expect((await agent.generate('fresh')).text).toBe('fresh');
});
it('requires explicit approval and declines when a handler fails', async () => {
  expect((await make().generate('approve')).text).toBe('decline');
  expect(
    (
      await make(async () => {
        throw new Error('private');
      }).generate('approve')
    ).text,
  ).toBe('decline');
  const agent = make(async request =>
    request.params.command === 'test' && request.runId === 'review' ? 'accept' : 'decline',
  );
  expect((await agent.generate('approve', { runId: 'review' })).text).toBe('accept');
});
it('passes a schema and validates the returned object before completing', async () => {
  const agent = make();
  const structuredOutput = { schema: z.object({ count: z.number() }) };
  const result = await agent.stream<{ count: number }>('valid', { structuredOutput });
  expect(await result.object).toEqual({ count: 3 });
  await expect(agent.generate<{ count: number }>('invalid', { structuredOutput })).rejects.toThrow(/validation/);
});
it.each(['disconnect', 'malformed', 'rpc-error', 'failed'])(
  'reports %s without exposing server diagnostics',
  async prompt => {
    const agent = make();
    await expect(agent.generate(prompt)).rejects.toThrow(
      /^Codex (app-server (disconnected|request failed)|turn failed)$/,
    );
    const stream = await agent.stream(prompt);
    const errors = [];
    for await (const part of stream.fullStream) if (part.type === 'error') errors.push(String(part.payload.error));
    expect(errors).toHaveLength(1);
    expect(errors.join()).not.toContain('private');
  },
);
it('rejects a thread mismatch before sending the prompt', async () => {
  await expect(make().resumeGenerate({ message: 'text', threadId: 'wrong' })).rejects.toThrow(/different thread/);
});

it('streams Mastra tool events without exposing raw arguments or results', async () => {
  const stream = await make().stream('tools');
  const events = [];
  for await (const part of stream.fullStream)
    if (part.type === 'tool-call' || part.type === 'tool-result') events.push(part.payload);
  const call = { toolCallId: 'call', toolName: 'mcp__docs__search', providerExecuted: true };
  expect(events).toEqual([call, { ...call, isError: false, result: { status: 'completed' } }]);
  expect(await stream.text).toBe('found');
});
