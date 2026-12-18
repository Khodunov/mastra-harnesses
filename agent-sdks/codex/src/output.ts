// Mastra output helpers adapted from the sibling Claude SDK package.
import { ReadableStream } from 'node:stream/web';
import type { ReadableStreamDefaultController } from 'node:stream/web';

import type { AgentExecutionOptionsBase, MastraLanguageModel, PublicStructuredOutputOptions } from '@mastra/core/agent';
import { MessageList } from '@mastra/core/agent/message-list';
import type { MessageListInput } from '@mastra/core/agent/message-list';
import type { CostContext } from '@mastra/core/observability';
import { standardSchemaToJSONSchema, toStandardSchema } from '@mastra/core/schema';
import type { ChunkType, FullOutput, LanguageModelUsage, ProviderMetadata } from '@mastra/core/stream';
import { ChunkFrom, MastraModelOutput } from '@mastra/core/stream';
type MastraModelOutputOptions<OUTPUT = undefined> = ConstructorParameters<
  typeof MastraModelOutput<OUTPUT>
>[0]['options'];

export type SDKAgentRunOptions<OUTPUT = unknown> = AgentExecutionOptionsBase<OUTPUT> & {
  signal?: AbortSignal;
  structuredOutput?: OUTPUT extends {} ? PublicStructuredOutputOptions<OUTPUT> : never;
  [key: string]: unknown;
};

export type V3Usage = {
  inputTokens: {
    total: number | undefined;
    noCache?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  outputTokens: {
    total: number | undefined;
    text?: number;
  };
};

export type SDKModelGenerateResult = {
  content: Array<{ type: 'text'; text: string }>;
  finishReason: { unified: 'stop'; raw: 'stop' };
  usage: V3Usage;
  response: {
    id: string;
    modelId: string;
    timestamp: Date;
  };
  providerMetadata?: ProviderMetadata;
  costContext?: CostContext;
  object?: unknown;
};

export function createNoopModel({ modelId, provider }: { modelId: string; provider: string }): MastraLanguageModel {
  return {
    modelId,
    provider,
    specificationVersion: 'v3',
    supportedUrls: {},
    doGenerate: async () => createNoopStreamResult(),
    doStream: async () => createNoopStreamResult(),
  } as MastraLanguageModel;
}

function createNoopStreamResult(): { stream: ReadableStream<never> } {
  return {
    stream: new ReadableStream<never>({
      start: controller => controller.close(),
    }),
  };
}

export function createCompletedMastraStream({
  runId,

  text,
  responseId,
  modelId,
  usage,
  providerMetadata,
  costContext,
  object,
}: {
  runId: string;

  text: string;
  responseId: string;
  modelId: string;
  usage: LanguageModelUsage;
  providerMetadata?: ProviderMetadata;
  costContext?: CostContext;
  object?: unknown;
}): ReadableStream<ChunkType> {
  return new ReadableStream<ChunkType>({
    start(controller) {
      const textId = globalThis.crypto.randomUUID();
      enqueueStartChunks(controller, {
        runId,

        textId,
        responseId,
        modelId,
        providerMetadata,
      });
      if (text) {
        enqueueTextDelta(controller, runId, textId, text);
      }
      enqueueFinishChunks(controller, {
        runId,

        textId,
        text,
        responseId,
        modelId,
        usage,
        providerMetadata,
        costContext,
        object,
      });
      controller.close();
    },
  });
}

export function createMastraOutput<OUTPUT>({
  messages,
  runId,
  modelId,
  provider,
  stream,
  responseText = '',
  options,
}: {
  messages: MessageListInput;
  runId: string;
  modelId: string;
  provider: string;
  stream: ReadableStream<ChunkType>;
  responseText?: string;
  options?: Partial<MastraModelOutputOptions<OUTPUT>>;
}): MastraModelOutput<OUTPUT> {
  const messageList = new MessageList();
  messageList.add(messages, 'input');
  messageList.add([{ role: 'assistant', content: responseText }], 'response');

  return new MastraModelOutput<OUTPUT>({
    model: {
      modelId,
      provider,
      version: 'v3',
    },
    stream: stream as ReadableStream<ChunkType<OUTPUT>>,
    messageList,
    messageId: globalThis.crypto.randomUUID(),
    options: {
      ...options,
      runId,
    },
  });
}

export function toFullOutput<OUTPUT>({
  messages,
  runId,
  provider,
  result,
  options,
}: {
  messages: MessageListInput;
  runId: string;
  provider: string;
  result: SDKModelGenerateResult;
  options?: Partial<MastraModelOutputOptions<OUTPUT>>;
}): Promise<FullOutput<OUTPUT>> {
  const text = result.content.map(part => part.text).join('');
  const stream = createCompletedMastraStream({
    runId,

    text,
    responseId: result.response.id,
    modelId: result.response.modelId,
    usage: toLanguageModelUsage(result.usage),
    providerMetadata: result.providerMetadata,
    costContext: result.costContext,
    object: result.object,
  });

  return createMastraOutput<OUTPUT>({
    messages,
    runId,
    modelId: result.response.modelId,
    provider,
    stream,
    responseText: text,
    options,
  }).getFullOutput();
}

export function enqueueStartChunks(
  controller: ReadableStreamDefaultController<ChunkType>,
  {
    runId,

    textId,
    responseId,
    modelId,
    providerMetadata,
  }: {
    runId: string;

    textId: string;
    responseId: string;
    modelId: string;
    providerMetadata?: ProviderMetadata;
  },
): void {
  controller.enqueue({
    type: 'start',
    runId,
    from: ChunkFrom.AGENT,
    payload: {},
  });
  controller.enqueue({
    type: 'step-start',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      request: {},
    },
  });
  controller.enqueue({
    type: 'response-metadata',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      id: responseId,
      modelId,
      timestamp: new Date().toISOString(),
    },
  });
  controller.enqueue({
    type: 'text-start',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      id: textId,
      providerMetadata,
    },
  });
}

export function enqueueTextDelta(
  controller: ReadableStreamDefaultController<ChunkType>,
  runId: string,
  textId: string,
  text: string,
): void {
  controller.enqueue({
    type: 'text-delta',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      id: textId,
      text,
    },
  });
}

export function enqueueFinishChunks(
  controller: ReadableStreamDefaultController<ChunkType>,
  {
    runId,

    textId,
    text,
    responseId,
    modelId,
    usage,
    providerMetadata,
    costContext,
    object,
  }: {
    runId: string;

    textId: string;
    text: string;
    responseId: string;
    modelId: string;
    usage: LanguageModelUsage;
    providerMetadata?: ProviderMetadata;
    costContext?: CostContext;
    object?: unknown;
  },
): void {
  const timestamp = new Date();
  const response = {
    id: responseId,
    modelId,
    timestamp,
  };
  const metadata = {
    providerMetadata,
    costContext,
    request: {},
    modelId,
    timestamp,
  };

  controller.enqueue({
    type: 'text-end',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      id: textId,
      providerMetadata,
    },
  });
  if (object !== undefined) {
    controller.enqueue({
      type: 'object-result',
      runId,
      from: ChunkFrom.AGENT,
      object,
    } as unknown as ChunkType);
  }
  controller.enqueue({
    type: 'step-finish',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      id: responseId,
      providerMetadata,
      totalUsage: usage,
      response,
      stepResult: {
        reason: 'stop',
        warnings: [],
      },
      output: {
        text,
        usage,
        steps: [],
      },
      metadata,
    },
  });
  controller.enqueue({
    type: 'finish',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      stepResult: {
        reason: 'stop',
        warnings: [],
      },
      output: {
        usage,
        steps: [],
      },
      metadata,
      providerMetadata,
      messages: {
        all: [],
        user: [],
        nonUser: [],
      },
      response,
    },
  });
}

export function toLanguageModelUsage(usage: V3Usage): LanguageModelUsage {
  const inputTokens = usage.inputTokens.total ?? 0;
  const outputTokens = usage.outputTokens.total ?? 0;

  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cachedInputTokens: usage.inputTokens.cacheRead,
    cacheCreationInputTokens: usage.inputTokens.cacheWrite,
    raw: usage,
  };
}

export function promptToText(prompt: unknown): string {
  if (typeof prompt === 'string') {
    return prompt;
  }

  if (Array.isArray(prompt)) {
    return prompt.map(promptToText).filter(Boolean).join('\n');
  }

  if (!prompt || typeof prompt !== 'object') {
    return '';
  }

  const record = prompt as Record<string, unknown>;
  if (typeof record.text === 'string') {
    return record.text;
  }
  if (typeof record.content === 'string') {
    return record.content;
  }
  if (record.content) {
    return promptToText(record.content);
  }

  return '';
}

export function getStructuredOutputSchema<OUTPUT>(
  structuredOutput?: PublicStructuredOutputOptions<OUTPUT>,
): Record<string, unknown> | undefined {
  if (!structuredOutput?.schema) {
    return undefined;
  }

  return standardSchemaToJSONSchema(toStandardSchema(structuredOutput.schema)) as Record<string, unknown>;
}

export async function getStructuredOutput<OUTPUT>(
  text: string,
  structuredOutput?: PublicStructuredOutputOptions<OUTPUT>,
): Promise<OUTPUT | undefined> {
  return getStructuredOutputFromValue(text, structuredOutput);
}

export async function getStructuredOutputFromValue<OUTPUT>(
  value: unknown,
  structuredOutput?: PublicStructuredOutputOptions<OUTPUT>,
): Promise<OUTPUT | undefined> {
  if (!structuredOutput?.schema) {
    return undefined;
  }

  let parsed: unknown;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      return handleStructuredOutputError(
        new Error('Structured output must be valid JSON.', { cause: error }),
        structuredOutput,
      );
    }
  } else {
    parsed = value;
  }

  const schema = toStandardSchema(structuredOutput.schema);
  const result = await schema['~standard'].validate(parsed);
  if (!result.issues) {
    return result.value as OUTPUT;
  }

  const message = result.issues.map(issue => `- ${issue.path?.join('.') || 'root'}: ${issue.message}`).join('\n');
  return handleStructuredOutputError(new Error(`Structured output validation failed:\n${message}`), structuredOutput);
}

function handleStructuredOutputError<OUTPUT>(
  error: Error,
  structuredOutput: PublicStructuredOutputOptions<OUTPUT>,
): OUTPUT | undefined {
  if (structuredOutput.errorStrategy === 'fallback') {
    return structuredOutput.fallbackValue;
  }

  if (structuredOutput.errorStrategy === 'warn') {
    structuredOutput.logger?.warn(error.message);
    return undefined;
  }

  throw error;
}
