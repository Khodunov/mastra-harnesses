import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod';

const envelope = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
export type ServerMessage = z.infer<typeof envelope>;

/** Each connection is leased to one turn at a time. Responses and notifications
 * can interleave, including while an approval is pending. */
export class AppServer {
  readonly #child;
  #next = 0;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  readonly #closed = new AbortController();
  readonly exited: Promise<void>;
  readonly ready: Promise<void>;
  onMessage?: (message: ServerMessage) => void;
  get closed() {
    return this.#closed.signal;
  }
  constructor(executable: string, args: string[], env?: Record<string, string>) {
    const child = (this.#child = spawn(executable, [...args, 'app-server', '--stdio'], {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    }));
    this.exited = new Promise(resolve => child.once('close', () => resolve()));
    const stop = () => this.close();
    child.on('error', stop);
    child.on('exit', stop);
    child.stdin.on('error', stop);
    child.stdout.on('error', stop);
    const lines = createInterface({ input: child.stdout });
    lines.on('close', stop);
    lines.on('line', line => {
      try {
        const msg = envelope.parse(JSON.parse(line));
        if (msg.method) {
          if (this.onMessage) this.onMessage(msg);
          else if (msg.id !== undefined) this.unsupported(msg.id);
          return;
        }
        if (typeof msg.id !== 'number') return;
        const pending = this.#pending.get(msg.id);
        if (msg.error) pending?.reject(new Error('Codex app-server request failed'));
        else pending?.resolve(msg.result);
      } catch {
        this.close();
      }
    });
    this.ready = this.request('initialize', { clientInfo: { name: 'mastra', version: '1' } }).then(() =>
      this.send({ method: 'initialized', params: {} }),
    );
  }
  send(message: object) {
    if (!this.closed.aborted) this.#child.stdin.write(JSON.stringify(message) + '\n');
  }
  unsupported(id: string | number) {
    this.send({ id, error: { code: -32601, message: 'Unsupported client request' } });
  }
  async request(method: string, params: object): Promise<unknown> {
    this.closed.throwIfAborted();
    const id = ++this.#next;
    const timer = setTimeout(() => this.close(), 30000);
    try {
      return await new Promise((resolve, reject) => {
        this.#pending.set(id, { resolve, reject });
        this.send({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      this.#pending.delete(id);
    }
  }
  close() {
    if (this.closed.aborted) return;
    const error = new Error('Codex app-server disconnected');
    this.#closed.abort(error);
    for (const entry of this.#pending.values()) entry.reject(error);
    this.#child.stdin.end();
    const child = this.#child;
    if (child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    }
  }
}
