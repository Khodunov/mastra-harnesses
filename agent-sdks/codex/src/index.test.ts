import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CodexSDKAgent } from './index';

// Simulate edge cases that are hard to produce with a healthy CLI.
const fixture = vi.hoisted(() => ({ events: [] as unknown[] }));
vi.mock('@openai/codex-sdk', () => ({
  Codex: class {
    startThread() {
      return { runStreamed: async () => ({ events: fixture.events }) };
    }
  },
}));

const agent = new CodexSDKAgent({ id: 'draft', description: 'Draft text' });
const start = { type: 'thread.started', thread_id: 'test-thread' };
const end = {
  type: 'turn.completed',
  usage: { input_tokens: 10, cached_input_tokens: 2, cache_write_input_tokens: 0, output_tokens: 5 },
};
const answer = (text: string) => ({ type: 'item.completed', item: { type: 'agent_message', text } });

it('keeps commentary, commands, reasoning and repeated updates out of the response', async () => {
  fixture.events = [
    start,
    { type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'background' } },
    { type: 'item.completed', item: { type: 'reasoning', text: 'hidden' } },
    { type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'hidden' } },
    { type: 'item.updated', item: { type: 'agent_message', text: 'draft' } },
    answer('A'),
    answer('B'),
    end,
  ];
  const result = await agent.generate('Hello');
  expect(result.text).toBe('A\nB');
  expect(result.usage.totalTokens).toBe(15);
  const stream = await agent.stream('Hello');
  const chunks = [];
  for await (const part of stream.textStream) chunks.push(part);
  expect(chunks.join('')).toEqual(result.text);
  expect((await stream.usage).cachedInputTokens).toBe(2);
});

it.each([
  ['no answer', [start, end], /Incomplete/],
  ['incomplete', [start, answer('partial')], /Incomplete/],
  ['failed', [start, { type: 'turn.failed', error: { message: 'sensitive diagnostic' } }], /Codex turn failed$/],
  ['fatal', [start, { type: 'error', message: 'sensitive diagnostic' }], /fatal error$/],
] as const)('reports a %s turn in both output modes', async (_name, events, pattern) => {
  fixture.events = [...events];
  await expect(agent.generate('text')).rejects.toThrow(pattern);
  const response = await agent.stream('text');
  const errors = [];
  for await (const part of response.fullStream) if (part.type === 'error') errors.push(part.payload.error);
  expect(errors.map(String).join()).toMatch(pattern);
});

it('validates structured data before returning it', async () => {
  const structuredOutput = { schema: z.object({ count: z.number() }) };
  fixture.events = [start, answer('{"count":3}'), end];
  const result = await agent.generate<{ count: number }>('count', { structuredOutput });
  expect(result.object).toEqual({ count: 3 });
  fixture.events = [start, answer('{"count":"bad"}'), end];
  await expect(agent.generate<{ count: number }>('count', { structuredOutput })).rejects.toThrow(/validation/);
});

it('rejects invalid resume identifiers and empty prompts before invoking Codex', async () => {
  await expect(agent.resumeGenerate({ message: 'text', threadId: '--last' })).rejects.toThrow(/threadId/);
  await expect(agent.resumeStream({ message: 'text', threadId: '' })).rejects.toThrow(/threadId/);
  await expect(agent.generate('   ')).rejects.toThrow(/text message/);
});

it('honors an already cancelled request', async () => {
  await expect(agent.generate('text', { abortSignal: AbortSignal.abort(new Error('cancelled')) })).rejects.toThrow(
    /cancelled/,
  );
});
