import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Mastra } from '@mastra/core/mastra';
import { expect, it } from 'vitest';
import { CodexAppServerAgent, CodexSDKAgent } from './index';

// Only the model endpoint is simulated. The SDK starts a real CLI for each turn.
const bundled = join(
  dirname(createRequire(import.meta.resolve('@openai/codex-sdk')).resolve('@openai/codex/package.json')),
  'bin',
  'codex.js',
);
const executable = process.env.CODEX_TEST_EXECUTABLE
  ? { executable: process.env.CODEX_TEST_EXECUTABLE }
  : { executable: process.execPath, args: [bundled] };
it.each(['sdk', 'app-server'])(
  '%s persists a conversation across CLI processes and isolates a new thread',
  async mode => {
    let release!: () => void;
    // Hold the model response open until Mastra exposes a delta. A buffered
    // implementation would otherwise pass by returning the final item.
    const deltaRead = new Promise<void>(resolve => {
      release = resolve;
    });
    const agents: CodexAppServerAgent[] = [];
    const root = await mkdtemp(join(tmpdir(), 'codex-integration-'));
    const work = join(root, 'work');
    const home = join(root, 'home');
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
      if (req.url !== '/v1/responses') {
        res.writeHead(404).end();
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      requests.push(JSON.stringify(JSON.parse(body).input));
      const n = requests.length;
      const text = 'Answer ' + n;
      const item = {
        type: 'message',
        role: 'assistant',
        id: 'msg_' + n,
        phase: 'final_answer',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }],
      };
      const response = {
        id: 'resp_' + n,
        object: 'response',
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: 26,
          input_tokens_details: { cached_tokens: 2 },
          output_tokens: 8,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 34,
        },
      };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: text },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response },
      ]) {
        res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
        if (mode === 'app-server' && n === 2 && event.type === 'response.output_text.delta') await deltaRead;
      }
      res.end();
    });
    try {
      await Promise.all([mkdir(home), mkdir(work)]);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing local server');
      const baseUrl = 'http://127.0.0.1:' + address.port + '/v1';
      const env: Record<string, string> = {
        CODEX_HOME: home,
        HOME: home,
        USERPROFILE: home,
        TEMP: root,
        TMP: root,
        TMPDIR: root,
      };
      for (const key of ['PATH', 'SystemRoot']) if (process.env[key]) env[key] = process.env[key]!;
      await writeFile(
        join(home, 'config.toml'),
        [
          'model_provider="local_test"',
          '[analytics]',
          'enabled=false',
          '[model_providers.local_test]',
          'name="loopback"',
          'base_url=' + JSON.stringify(baseUrl),
          'wire_api="responses"',
          'request_max_retries=0',
          'stream_max_retries=0',
        ].join('\n'),
      );
      const make = () => {
        if (mode === 'app-server') {
          const agent = new CodexAppServerAgent({
            id: 'editor',
            description: 'Proofread a note',
            server: { ...executable, env },
            threadOptions: { cwd: work, approvalPolicy: 'never' },
          });
          agents.push(agent);
          return agent;
        }
        return new CodexSDKAgent({
          id: 'editor',
          description: 'Proofread a note',
          sdkOptions: { env },
          threadOptions: { workingDirectory: work, skipGitRepoCheck: true, approvalPolicy: 'never' },
        });
      };
      const provider = mode === 'sdk' ? '@openai/codex-sdk' : 'codex-app-server';
      const mastra = new Mastra({ agents: { editor: make() }, logger: false });
      const first = await mastra.getAgent('editor').generate('Review the opening.');
      expect(first.text).toBe('Answer 1');
      expect(first.usage.totalTokens).toBe(34);
      const threadId = first.providerMetadata?.[provider]?.threadId;
      if (typeof threadId !== 'string') throw new Error('Missing thread identifier');
      const next = await mastra
        .getAgent('editor')
        .resumeStream({ message: 'Shorten it.', threadId }, { abortSignal: AbortSignal.timeout(10000) });
      let text = '';
      for await (const part of next.textStream) {
        text += part;
        release();
      }
      expect(text).toBe('Answer 2');
      expect((await next.providerMetadata)?.[provider]?.threadId).toBe(threadId);
      expect(requests[1]).toContain('Review the opening.');
      expect(requests[1]).toContain('Shorten it.');
      await agents[0]?.close();
      const last = await make().resumeGenerate({ message: 'Add a title.', threadId });
      expect(last.text).toBe('Answer 3');
      expect(requests[2]).toContain('Shorten it.');
      const separate = await mastra.getAgent('editor').stream('Review a different note.');
      expect(await separate.text).toBe('Answer 4');
      expect(requests[3]).not.toContain('Review the opening.');
      expect((await separate.providerMetadata)?.[provider]?.threadId).not.toBe(threadId);
    } finally {
      release();
      for (const agent of agents) await agent.close();
      server.closeAllConnections();
      server.close();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  120000,
);
