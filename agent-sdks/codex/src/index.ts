import { Codex } from '@openai/codex-sdk';
import type { CodexOptions, ThreadOptions, TurnOptions, Usage } from '@openai/codex-sdk';
import { CodexAgentBase } from './base';
import type { TurnInput, TurnResult, CodexCatalog } from './base';
export type { CodexCatalog, CodexSDKAgentRunOptions, CodexSDKAgentResumeData } from './base';
export { CodexAppServerAgent } from './app-server';
export type { CodexAppServerOptions, CodexApproval } from './app-server';
export interface CodexAgentOptions {
  id: string;
  name?: string;
  description: string;
  sdkOptions?: CodexOptions;
  threadOptions?: ThreadOptions;
  catalog?: CodexCatalog;
}

export class CodexSDKAgent extends CodexAgentBase {
  readonly #sdk: CodexOptions;
  readonly #thread: ThreadOptions;
  constructor(options: CodexAgentOptions) {
    super(options, options.threadOptions?.model ?? 'codex-sdk', '@openai/codex-sdk');
    this.#sdk = structuredClone(options.sdkOptions ?? {});
    const thread = structuredClone(options.threadOptions ?? {});
    this.#thread = {
      ...thread,
      sandboxMode: thread.sandboxMode ?? 'read-only',
      networkAccessEnabled: thread.networkAccessEnabled ?? false,
      webSearchMode: thread.webSearchMode ?? (thread.webSearchEnabled ? 'live' : 'disabled'),
    };
  }

  // CLI exceptions can contain stderr, absolute paths and server responses.
  async *#events(prompt: string, id: string | undefined, options: TurnOptions) {
    try {
      const sdk = new Codex(this.#sdk);
      const thread = id ? sdk.resumeThread(id, this.#thread) : sdk.startThread(this.#thread);
      const { events } = await thread.runStreamed(prompt, options);
      yield* events;
    } catch {
      options.signal?.throwIfAborted();
      throw new Error('Codex SDK execution failed. Check the CLI installation, authentication and working directory.');
    }
  }

  protected async executeTurn({ prompt, threadId: id, signal, emit, outputSchema }: TurnInput): Promise<TurnResult> {
    const events = this.#events(prompt, id, { signal, outputSchema });
    let text = '';
    let usage: Usage | undefined;
    let threadId = id;
    for await (const event of events) {
      signal?.throwIfAborted();
      if (event.type === 'thread.started') {
        if (id && event.thread_id !== id) throw new Error('Codex resumed a different thread');
        threadId = event.thread_id;
      }
      if (event.type === 'error') throw new Error('Codex reported a fatal error');
      if (event.type === 'turn.failed') throw new Error('Codex turn failed');
      if (event.type === 'turn.completed') usage = event.usage;
      if (event.type !== 'item.completed' || event.item.type !== 'agent_message') continue;
      const item = event.item;
      if (item.phase === 'commentary' || item.phase === 'partial_answer') continue;
      // The SDK emits complete message items. Never expose raw commands or tool payloads.
      const delta = (text ? '\n' : '') + item.text;
      text += delta;
      emit?.(delta);
    }
    signal?.throwIfAborted();
    if (!usage || !threadId || !text.trim()) throw new Error('Incomplete Codex turn');
    return {
      text,
      threadId,
      usage: {
        inputTokens: {
          total: usage.input_tokens,
          cacheRead: usage.cached_input_tokens,
          cacheWrite: usage.cache_write_input_tokens,
        },
        outputTokens: { total: usage.output_tokens },
      },
    };
  }
}
