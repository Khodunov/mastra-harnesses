import { z } from 'zod';
import { CodexAgentBase } from './base';
import type { CodexCatalog, TurnInput, TurnResult } from './base';
import type { ServerMessage } from './rpc';
import { AppServer } from './rpc';

export interface CodexApproval {
  runId: string;
  threadId: string;
  method: 'item/commandExecution/requestApproval' | 'item/fileChange/requestApproval';
  params: Readonly<Record<string, unknown>>;
}
export interface CodexAppServerOptions {
  id: string;
  name?: string;
  description: string;
  catalog?: CodexCatalog;
  server?: { executable?: string; args?: string[]; env?: Record<string, string> };
  threadOptions?: {
    cwd?: string;
    model?: string;
    modelProvider?: string;
    sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
    approvalPolicy?: 'never' | 'on-request' | 'untrusted';
    developerInstructions?: string;
  };
  onApproval?: (request: CodexApproval) => Promise<'accept' | 'decline' | 'cancel'>;
}
const threadResponse = z.object({ thread: z.object({ id: z.string().min(1) }) });
const turnResponse = z.object({ turn: z.object({ id: z.string().min(1) }) });
const usageSchema = z.object({
  last: z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    cachedInputTokens: z.number(),
    cacheWriteInputTokens: z.number().optional(),
  }),
});
const itemSchema = z.object({
  id: z.string(),
  type: z.string(),
  phase: z.string().nullish(),
  text: z.string().optional(),
  status: z.string().optional(),
  server: z.string().optional(),
  tool: z.string().optional(),
});
const input = (text: string) => [{ type: 'text', text }];

export class CodexAppServerAgent extends CodexAgentBase {
  readonly #options: CodexAppServerOptions;
  readonly #active = new Map<string, AppServer>();
  readonly #threads = new Set<string>();
  readonly #steer = new Map<string, (message: string) => Promise<void>>();
  #idle?: { threadId: string; client: AppServer };
  #timer?: NodeJS.Timeout;
  constructor(options: CodexAppServerOptions) {
    super(options, options.threadOptions?.model ?? 'codex', 'codex-app-server');
    const { onApproval, ...rest } = options;
    this.#options = { ...structuredClone(rest), onApproval };
  }

  /** Send input only to the active turn with this Mastra run ID. */
  async steer(runId: string, message: string) {
    const steer = this.#steer.get(runId);
    if (!steer || !message.trim()) throw new Error('Expected an active run and a text message');
    await steer(message);
  }

  /** Stop active runs and release the cached subprocess. */
  async close() {
    const clients = [...this.#active.values()];
    if (this.#idle) clients.push(this.#idle.client);
    clearTimeout(this.#timer);

    this.#idle = undefined;
    for (const client of clients) client.close();
    await Promise.all(clients.map(client => client.exited));
  }

  protected async executeTurn(args: TurnInput): Promise<TurnResult> {
    const { runId, signal, threadId: id } = args;
    if (this.#active.has(runId) || (id && this.#threads.has(id))) throw new Error('Codex run or thread already active');
    const { server, threadOptions } = this.#options;
    // A server can retain a writer lock even after thread/unsubscribe.
    // Reuse it only for its own thread, never for a different conversation.
    const cached = this.#idle?.threadId === id ? this.#idle?.client : undefined;
    if (cached) {
      clearTimeout(this.#timer);
      this.#idle = undefined;
    }
    const client =
      cached && !cached.closed.aborted
        ? cached
        : new AppServer(server?.executable ?? 'codex', server?.args ?? [], server?.env);
    this.#active.set(runId, client);
    let threadId = id;
    if (id) this.#threads.add(id);
    let turnId: string | undefined;
    const abort = () => {
      if (turnId) void client.request('turn/interrupt', { threadId, turnId }).catch(() => {});
      client.close();
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await Promise.all([client.ready, cached?.closed.aborted ? cached.exited : undefined]);
      const response = await client.request(id ? 'thread/resume' : 'thread/start', {
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
        ...threadOptions,
        threadId: id,
        config: { web_search: 'disabled', sandbox_workspace_write: { network_access: false } },
      });
      const actual = threadResponse.parse(response).thread.id;
      if (id && id !== actual) throw new Error('Codex resumed a different thread');
      threadId = actual;
      this.#threads.add(actual);
      const result = await this.#run(client, actual, args, active => {
        turnId = active;
        this.#steer.set(runId, async message => {
          await client.request('turn/steer', { threadId: actual, expectedTurnId: active, input: input(message) });
        });
      });
      turnId = undefined;
      this.#steer.delete(runId);
      client.onMessage = undefined;

      if (!client.closed.aborted && !this.#idle) {
        this.#idle = { threadId, client };
        void client.exited.then(() => {
          if (this.#idle?.client === client) this.#idle = undefined;
        });
        this.#timer = setTimeout(() => client.close(), 30000);
        this.#timer.unref();
      }
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
      this.#active.delete(runId);
      this.#steer.delete(runId);

      if (this.#idle?.client !== client) {
        client.close();
        await client.exited;
      }
      if (threadId) this.#threads.delete(threadId);
    }
  }

  async #run(client: AppServer, threadId: string, args: TurnInput, started: (id: string) => void): Promise<TurnResult> {
    const { runId, prompt, outputSchema, emit } = args;
    let text = '';
    let usage: TurnResult['usage'] = { inputTokens: { total: undefined }, outputTokens: { total: undefined } };
    const messages = new Map<string, string>();
    let turnId: string | undefined;
    let done = false;
    const events: ServerMessage[] = [];
    const completed = new Promise<TurnResult>((resolve, reject) => {
      const stop = () => reject(client.closed.reason);
      client.closed.addEventListener('abort', stop, { once: true });
      const finish = (error?: Error) => {
        done = true;
        client.closed.removeEventListener('abort', stop);
        if (error) reject(error);
        else resolve({ threadId, text, usage });
      };
      const append = (key: string, delta: string) => {
        const previous = messages.get(key);
        if (previous === undefined || !delta) return;
        const chunk = (!previous && text ? '\n' : '') + delta;
        messages.set(key, previous + delta);
        text += chunk;
        emit?.(chunk);
      };
      client.onMessage = event => {
        const { id, method, params: p } = event;
        if (done || !p || p.threadId !== threadId) {
          if (id !== undefined) client.unsupported(id);
          return;
        }
        if (!turnId) {
          // Some servers flush notifications before the turn/start response.
          if (events.length >= 1024) {
            client.close();
            return;
          }
          events.push(event);
          return;
        }
        const turn = method === 'turn/completed' ? turnResponse.parse(p).turn.id : p.turnId;
        if (turn !== turnId) {
          if (id !== undefined) client.unsupported(id);
          return;
        }
        if (id !== undefined) {
          if (method !== 'item/commandExecution/requestApproval' && method !== 'item/fileChange/requestApproval') {
            client.unsupported(id);
            return;
          }
          void Promise.resolve()
            .then(() => this.#options.onApproval?.({ method, runId, threadId, params: p }))
            .catch(() => 'decline')
            .then(decision => {
              if (!done)
                client.send({
                  id,
                  result: { decision: decision === 'accept' || decision === 'cancel' ? decision : 'decline' },
                });
            });
          return;
        }
        switch (method) {
          case 'item/started':
          case 'item/completed': {
            const item = itemSchema.parse(p.item);
            if (item.type !== 'agentMessage') {
              args.tool(item, method === 'item/started');
              break;
            }
            if (item.phase === 'commentary' || item.phase === 'partial_answer') break;
            if (!messages.has(item.id)) messages.set(item.id, '');
            if (method === 'item/completed') {
              const previous = messages.get(item.id)!;
              if (item.text?.startsWith(previous)) append(item.id, item.text.slice(previous.length));
              messages.delete(item.id);
            }
            break;
          }
          case 'item/agentMessage/delta':
            if (typeof p.itemId === 'string' && typeof p.delta === 'string') append(p.itemId, p.delta);
            break;
          case 'thread/tokenUsage/updated': {
            const { last } = usageSchema.parse(p.tokenUsage);
            usage = {
              inputTokens: {
                total: last.inputTokens,
                cacheRead: last.cachedInputTokens,
                cacheWrite: last.cacheWriteInputTokens,
              },
              outputTokens: { total: last.outputTokens },
            };
            break;
          }
          case 'turn/completed':
            finish(
              z.object({ status: z.string() }).parse(p.turn).status === 'completed'
                ? undefined
                : new Error('Codex turn failed'),
            );
        }
      };
      void client
        .request('turn/start', { threadId, input: input(prompt), outputSchema })
        .then(value => {
          turnId = turnResponse.parse(value).turn.id;
          if (client.closed.aborted) return;
          started(turnId);
          for (const event of events) client.onMessage?.(event);
          events.length = 0;
        })
        .catch(finish);
    });
    return completed;
  }
}
