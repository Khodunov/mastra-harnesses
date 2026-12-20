import { ReadableStream } from 'node:stream/web';
import { Agent } from '@mastra/core/agent';
import type { MessageListInput } from '@mastra/core/agent/message-list';
import type { Mastra } from '@mastra/core/mastra';
import { EntityType, executeWithContext, getOrCreateSpan, SpanType } from '@mastra/core/observability';
import type { Span } from '@mastra/core/observability';
import { RequestContext } from '@mastra/core/request-context';
import { toStandardSchema } from '@mastra/core/schema';
import { ChunkFrom } from '@mastra/core/stream';
import type { ChunkType, FullOutput, MastraModelOutput } from '@mastra/core/stream';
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

export interface CodexSDKAgentResumeData {
  message: MessageListInput;
  threadId: string;
}

type Workflows = Awaited<ReturnType<Agent['listWorkflows']>>;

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

export abstract class CodexAgentBase extends Agent {
  readonly #modelId: string;
  readonly #catalog: CodexCatalog;
  #workflows: Workflows = {};
  constructor(
    options: { id: string; name?: string; description: string; catalog?: CodexCatalog },
    modelId: string,
    private readonly provider: string,
  ) {
    super({
      id: options.id,
      name: options.name ?? options.id,
      description: options.description,
      instructions: '',
      model: createNoopModel({ modelId, provider }),
    });
    this.#modelId = modelId;
    this.#catalog = structuredClone(options.catalog ?? {});
  }

  #mastra?: Mastra;
  override __registerMastra(mastra: Mastra) {
    super.__registerMastra(mastra);
    this.#mastra = mastra;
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
    const skills = await readSkills(this.#catalog);
    return skills.map(({ name, path, description }) => ({ name, path, description }));
  }

  override async getSkill(key: string, options?: Parameters<Agent['getSkill']>[1]): ReturnType<Agent['getSkill']> {
    const skills = await readSkills(this.#catalog);
    return skills.find(skill => skill.name === key || skill.path === key) ?? super.getSkill(key, options);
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

  #prepare<O>(messages: MessageListInput, options: SDKAgentRunOptions<O> | undefined, method: 'generate' | 'stream') {
    const prompt = preparePrompt(messages, options?.instructions);
    const runId = options?.runId ?? crypto.randomUUID();
    const metadata = { runId, sdkAgent: true, sdkProvider: this.provider, sdkMethod: method };
    const requestContext = options?.requestContext ?? new RequestContext();
    const agent = getOrCreateSpan({
      type: SpanType.AGENT_RUN,
      name: "agent run: '" + this.id + "'",
      entityType: EntityType.AGENT,
      entityId: this.id,
      entityName: this.name,
      input: prompt,
      metadata,
      requestContext,
      mastra: this.#mastra,
      tracingOptions: options?.tracingOptions,
      tracingContext: options?.tracingContext,
    });

    return {
      agent,
      metadata,
      requestContext,
      runId,
      prompt,
      outputOptions: {
        structuredOutput: options?.structuredOutput
          ? { schema: toStandardSchema<O>(options.structuredOutput.schema) }
          : undefined,
        requestContext,
        tracingContext: agent ? { currentSpan: agent } : options?.tracingContext,
        onFinish: options?.onFinish,
        onStepFinish: options?.onStepFinish,
      },
    };
  }

  async #generate<O>(messages: MessageListInput, options?: SDKAgentRunOptions<O>, id?: string) {
    const context = this.#prepare(messages, options, 'generate');
    const { runId } = context;
    const result = await this.#turn(context, options, id, options?.abortSignal ?? options?.signal);
    return toFullOutput<O>({
      messages,
      runId,
      provider: this.provider,
      result,
      options: context.outputOptions,
    });
  }

  #stream<O>(messages: MessageListInput, options?: SDKAgentRunOptions<O>, id?: string) {
    const context = this.#prepare(messages, options, 'stream');
    const { prompt, runId } = context;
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
        void this.#turn(
          context,
          options,
          id,
          signal,
          delta => {
            if (!stop.signal.aborted) enqueueTextDelta(controller, runId, textId, delta);
          },
          chunk => {
            if (!stop.signal.aborted) controller.enqueue(chunk);
          },
        )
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
      provider: this.provider,
      stream,
      options: context.outputOptions,
    });
  }

  protected abstract executeTurn(input: TurnInput): Promise<TurnResult>;
  async #turn<O>(
    context: {
      agent?: Span<SpanType.AGENT_RUN>;
      metadata: Record<string, unknown>;
      requestContext: RequestContext;
      prompt: string;
      runId: string;
    },
    options: SDKAgentRunOptions<O> | undefined,
    id: string | undefined,
    signal?: AbortSignal,
    emit?: (delta: string) => void,
    emitTool?: (chunk: ChunkType) => void,
  ): Promise<SDKModelGenerateResult> {
    const { agent, metadata, requestContext, prompt, runId } = context;
    const model = agent?.createChildSpan({
      type: SpanType.MODEL_GENERATION,
      name: "llm: '" + this.#modelId + "'",
      attributes: { model: this.#modelId, provider: this.provider, streaming: !!emit },
      input: { messages: [{ role: 'user', content: prompt }] },
      metadata,
      requestContext,
    });
    const tools = new Map<string, Span<SpanType.TOOL_CALL> | Span<SpanType.MCP_TOOL_CALL>>();
    const tool: TurnInput['tool'] = (item, start) => {
      const name = toolName(item);
      if (!name) return;
      const payload = { toolName: name, toolCallId: item.id, providerExecuted: true };
      const failed = item.status === 'failed' || item.status === 'declined';
      // Show progress in Mastra without forwarding raw arguments or command output.
      if (start) emitTool?.({ type: 'tool-call', runId, from: ChunkFrom.AGENT, payload });
      else
        emitTool?.({
          type: 'tool-result',
          runId,
          from: ChunkFrom.AGENT,
          payload: { ...payload, isError: failed, result: { status: item.status } },
        });
      if (!agent) return;
      if (start) {
        const info = {
          name,
          entityType: EntityType.TOOL,
          entityId: name,
          metadata: { ...metadata, toolCallId: item.id },
          requestContext,
        };
        tools.set(
          item.id,
          item.server
            ? agent.createChildSpan({ ...info, type: SpanType.MCP_TOOL_CALL, attributes: { mcpServer: item.server } })
            : agent.createChildSpan({ ...info, type: SpanType.TOOL_CALL }),
        );
      } else {
        const span = tools.get(item.id);
        if (failed) span?.error({ error: new Error('Codex tool failed') });
        else span?.end({});
        tools.delete(item.id);
      }
    };
    try {
      signal?.throwIfAborted();
      const { text, usage, threadId } = await executeWithContext({
        span: model ?? agent,
        fn: () =>
          this.executeTurn({
            tool,
            prompt,
            threadId: id,
            runId,
            signal,
            emit,
            outputSchema: getStructuredOutputSchema(options?.structuredOutput),
          }),
      });
      signal?.throwIfAborted();
      if (!threadId || !text.trim()) throw new Error('Incomplete Codex turn');
      const object = await getStructuredOutput(text, options?.structuredOutput);
      model?.end({
        output: { text },
        attributes: {
          finishReason: 'stop',
          usage: {
            inputTokens: usage.inputTokens.total,
            outputTokens: usage.outputTokens.total,
            inputDetails: { cacheRead: usage.inputTokens.cacheRead },
          },
        },
      });
      agent?.end({ output: { text } });
      return {
        content: [{ type: 'text', text }],
        finishReason: { unified: 'stop', raw: 'stop' },
        response: { id: crypto.randomUUID(), modelId: this.#modelId, timestamp: new Date() },
        providerMetadata: { [this.provider]: { threadId } },
        usage,
        object,
      };
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error('Codex turn failed');
      model?.error({ error });
      agent?.error({ error });
      throw cause;
    } finally {
      for (const span of tools.values()) span.error({ error: new Error('Incomplete Codex tool call') });
    }
  }
}
interface ToolItem {
  id: string;
  type: string;
  server?: string;
  tool?: string;
  status?: string;
}
function toolName(item: ToolItem) {
  switch (item.type) {
    case 'commandExecution':
      return 'command_execution';
    case 'fileChange':
      return 'file_change';
    case 'webSearch':
      return 'web_search';
    case 'mcpToolCall':
      return 'mcp__' + item.server + '__' + item.tool;
    case 'dynamicToolCall':
      return item.tool;
  }
}
export interface TurnInput {
  tool: (item: ToolItem, start: boolean) => void;
  prompt: string;
  threadId?: string;
  runId: string;
  signal?: AbortSignal;
  emit?: (delta: string) => void;
  outputSchema?: Record<string, unknown>;
}
export interface TurnResult {
  text: string;
  threadId: string;
  usage: SDKModelGenerateResult['usage'];
}
