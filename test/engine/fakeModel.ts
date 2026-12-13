// A scripted OpenAI-compatible chat server for the engine QA suite. Each test
// sets `script` to decide, per request, whether the "model" answers with text
// or calls a tool, and after how long.
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export const MODEL = 'qa/model';

export type Reply = { text: string; delayMs?: number } | { tool: string; args: Record<string, unknown>; delayMs?: number };

export interface ChatRequest {
  body: any;
  /** Every user message's text, oldest first. */
  users: string[];
  /** Tool names offered. */
  tools: string[];
  /** The whole request as JSON, for "does it mention X" checks. */
  raw: string;
}

export class FakeModel {
  private server: http.Server | undefined;
  port = 0;
  readonly requests: ChatRequest[] = [];
  script: (req: ChatRequest) => Reply = () => ({ text: 'ok' });
  /**
   * Reported prompt tokens. Fixed by default; 'measured' reports ~1 token per 4
   * characters of the request, like a real server, so the engine's context
   * accounting (and compaction) sees the prompt grow and shrink.
   */
  usage: 'fixed' | 'measured' = 'fixed';

  get url(): string {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server!.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path === '/v1/models') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: MODEL, object: 'model' }] }));
      return;
    }
    if (path !== '/v1/chat/completions') {
      res.statusCode = 404;
      res.end('{}');
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      const text = (c: unknown) => (typeof c === 'string' ? c : JSON.stringify(c ?? ''));
      const msgs: any[] = body.messages ?? [];
      const request: ChatRequest = {
        body,
        users: msgs.filter((m) => m.role === 'user').map((m) => text(m.content)),
        tools: (body.tools ?? []).map((t: any) => t.function?.name ?? t.name),
        raw,
      };
      // Internal title requests carry no tools: answer them without bothering the script.
      const sys = msgs.filter((m) => m.role === 'system').map((m) => text(m.content)).join('\n');
      const reply: Reply = !request.tools.length && /title/i.test(sys) ? { text: 'QA session' } : this.script(request);
      if (!(request.tools.length === 0 && /title/i.test(sys))) {
        this.requests.push(request);
      }
      const promptTokens = this.usage === 'measured' ? Math.ceil(raw.length / 4) : 100;
      setTimeout(() => this.stream(res, reply, promptTokens), reply.delayMs ?? 0);
    });
  }

  private stream(res: http.ServerResponse, reply: Reply, promptTokens: number): void {
    if (res.destroyed) {
      return;
    }
    const id = `c${Date.now()}`;
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created: 1,
        model: MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(finish ? { usage: { prompt_tokens: promptTokens, completion_tokens: 10, total_tokens: promptTokens + 10 } } : {}),
      })}\n\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(chunk({ role: 'assistant', content: '' }));
    if ('tool' in reply) {
      res.write(chunk({ tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] }));
      res.write(chunk({}, 'tool_calls'));
    } else {
      res.write(chunk({ content: reply.text }));
      res.write(chunk({}, 'stop'));
    }
    res.end('data: [DONE]\n\n');
  }
}
