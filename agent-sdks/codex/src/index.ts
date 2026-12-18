import { ReadableStream } from 'node:stream/web';
import { Agent } from '@mastra/core/agent';
import type { MessageListInput } from '@mastra/core/agent/message-list';
import { ChunkFrom } from '@mastra/core/stream';
import type { ChunkType, FullOutput, MastraModelOutput } from '@mastra/core/stream';
import { Codex } from '@openai/codex-sdk';
import type { CodexOptions, ThreadOptions, TurnOptions, Usage } from '@openai/codex-sdk';
import { describeTools, readSkills } from './catalog';
import type { CodexCatalog } from './catalog';
import {
  createMastraOutput,
  createNoopModel,
  enqueueFinishChunks,
  enqueueStartChunks,
  enqueueTextDelta,
  getStructuredOutput,
  getStructuredOutputSchema,
  promptToText,
  toFullOutput,
  toLanguageModelUsage,
} from './output';
import type { SDKAgentRunOptions, SDKModelGenerateResult } from './output';

export type { CodexCatalog };
export type CodexSDKAgentRunOptions<OUTPUT = unknown> = SDKAgentRunOptions<OUTPUT>;
export interface CodexAgentOptions {
  id: string;
  name?: string;
  description: string;
  sdkOptions?: CodexOptions;
  threadOptions?: ThreadOptions;
  catalog?: CodexCatalog;
}
export interface CodexSDKAgentResumeData {
  message: MessageListInput;
  threadId: string;
}

type Workflows = Awaited<ReturnType<Agent['listWorkflows']>>;
const provider = '@openai/codex-sdk';

function resumeId(data: CodexSDKAgentResumeData) {
  if (
    !data ||
    typeof data !== 'object' ||
    !('message' in data) ||
    typeof data.threadId !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(data.threadId)
  ) {
    throw new Error('Provide a message and a valid Codex threadId');
  }
  return data.threadId;
}

function preparePrompt(messages: MessageListInput, instructions: unknown) {
  const prompt = promptToText(messages);
  if (!prompt.trim()) throw new Error('Codex requires a text message');
  return [promptToText(instructions), prompt].filter(Boolean).join('\n\n');
}

export class CodexSDKAgent extends Agent {
  readonly #sdk: CodexOptions;
  readonly #thread: ThreadOptions;
  readonly #modelId: string;
  readonly #catalog: CodexCatalog;
  #workflows: Workflows = {};

  constructor(options: CodexAgentOptions) {
    const modelId = options.threadOptions?.model ?? 'codex-sdk';
    super({
      id: options.id,
      name: options.name ?? options.id,
      description: options.description,
      instructions: '',
      model: createNoopModel({ modelId, provider }),
    });
    this.#modelId = modelId;
    this.#sdk = structuredClone(options.sdkOptions ?? {});
    this.#catalog = structuredClone(options.catalog ?? {});
    const thread = structuredClone(options.threadOptions ?? {});
    this.#thread = {
      ...thread,
      sandboxMode: thread.sandboxMode ?? 'read-only',
      networkAccessEnabled: thread.networkAccessEnabled ?? false,
      webSearchMode: thread.webSearchMode ?? (thread.webSearchEnabled ? 'live' : 'disabled'),
    };
  }

  supportsMemory() {
    return false;
  }

  attachWorkflows(workflows: Workflows): this {
    this.#workflows = { ...this.#workflows, ...workflows };
    return this;
  }

  override async listWorkflows(options?: Parameters<Agent['listWorkflows']>[0]): Promise<Workflows> {
    return { ...(await super.listWorkflows(options)), ...this.#workflows };
  }

  override async listTools(options?: Parameters<Agent['listTools']>[0]): ReturnType<Agent['listTools']> {
    return { ...(await super.listTools(options)), ...describeTools(this.#catalog) };
  }

  override async listSkills() {
    const skills = await readSkills(this.#catalog.skills ?? []);
    return skills.map(({ name, path, description }) => ({ name, path, description }));
  }

  override async getSkill(key: string): ReturnType<Agent['getSkill']> {
    const skills = await readSkills(this.#catalog.skills ?? []);
    return skills.find(skill => skill.name === key || skill.path === key) ?? null;
  }

  override async generate<O = undefined>(
    messages: MessageListInput,
    options?: SDKAgentRunOptions<O>,
  ): Promise<FullOutput<O>> {
    return this.#generate(messages, options);
  }

  override async stream<O = undefined>(
    messages: MessageListInput,
    options?: SDKAgentRunOptions<O>,
  ): Promise<MastraModelOutput<O>> {
    return this.#stream(messages, options);
  }

  override async resumeGenerate<O = undefined>(
    data: CodexSDKAgentResumeData,
    options?: SDKAgentRunOptions<O>,
  ): Promise<FullOutput<O>> {
    const id = resumeId(data);
    return this.#generate(data.message, options, id);
  }

  override async resumeStream<O = undefined>(
    data: CodexSDKAgentResumeData,
    options?: SDKAgentRunOptions<O>,
  ): Promise<MastraModelOutput<O>> {
    const id = resumeId(data);
    return this.#stream(data.message, options, id);
  }

  async #generate<O>(messages: MessageListInput, options?: SDKAgentRunOptions<O>, id?: string) {
    const prompt = preparePrompt(messages, options?.instructions);
    const result = await this.#turn(prompt, options, id, options?.abortSignal ?? options?.signal);
    return toFullOutput<O>({
      messages,
      runId: options?.runId ?? crypto.randomUUID(),
      provider,
      result,
      options: { onFinish: options?.onFinish, onStepFinish: options?.onStepFinish },
    });
  }

  #stream<O>(messages: MessageListInput, options?: SDKAgentRunOptions<O>, id?: string) {
    const prompt = preparePrompt(messages, options?.instructions);
    const runId = options?.runId ?? crypto.randomUUID();
    const modelId = this.#modelId;
    const stop = new AbortController();
    const external = options?.abortSignal ?? options?.signal;
    const signal = external ? AbortSignal.any([external, stop.signal]) : stop.signal;
    const stream = new ReadableStream<ChunkType>({
      start: controller => {
        const textId = crypto.randomUUID();
        const responseId = crypto.randomUUID();
        const base = { runId, prompt, textId, responseId, modelId };
        enqueueStartChunks(controller, base);
        // Keep start synchronous so cancellation can interrupt an active CLI process.
        void this.#turn(prompt, options, id, signal, delta => {
          if (!stop.signal.aborted) enqueueTextDelta(controller, runId, textId, delta);
        })
          .then(result => {
            if (stop.signal.aborted) return;
            enqueueFinishChunks(controller, {
              ...base,
              text: result.content[0]!.text,
              usage: toLanguageModelUsage(result.usage),
              providerMetadata: result.providerMetadata,
              object: result.object,
            });
            controller.close();
          })
          .catch(error => {
            if (stop.signal.aborted) return;
            controller.enqueue({ type: 'error', runId, from: ChunkFrom.AGENT, payload: { error } });
            controller.close();
          });
      },
      cancel: () => stop.abort(),
    });
    return createMastraOutput<O>({
      messages,
      runId,
      modelId,
      provider,
      stream,
      options: { onFinish: options?.onFinish, onStepFinish: options?.onStepFinish },
    });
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

  async #turn<O>(
    prompt: string,
    options: SDKAgentRunOptions<O> | undefined,
    id: string | undefined,
    signal?: AbortSignal,
    emit?: (text: string) => void,
  ): Promise<SDKModelGenerateResult> {
    signal?.throwIfAborted();
    const outputSchema = getStructuredOutputSchema(options?.structuredOutput);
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
      content: [{ type: 'text', text }],
      finishReason: { unified: 'stop', raw: 'stop' },
      response: { id: crypto.randomUUID(), modelId: this.#modelId, timestamp: new Date() },
      providerMetadata: { [provider]: { threadId } },
      usage: {
        inputTokens: {
          total: usage.input_tokens,
          cacheRead: usage.cached_input_tokens,
          cacheWrite: usage.cache_write_input_tokens,
        },
        outputTokens: { total: usage.output_tokens },
      },
      object: await getStructuredOutput(text, options?.structuredOutput),
    };
  }
}
