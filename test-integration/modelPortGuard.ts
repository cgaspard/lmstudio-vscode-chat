// Keeps test runs away from the real model servers on this machine.
//
// The embedded engine ships OpenCode's own LM Studio, Ollama and vLLM provider
// plugins, and each polls its default loopback port (1234, 11434, 8000) every
// 30 seconds as soon as an engine runs, whatever the panel's config says.
// Suites that start an engine against a fake server would otherwise also list
// models on whatever local server happens to be running, and a test must
// never send anything to a real model server.
//
// Installed in-process: the engine runs inside the test process (the engine QA
// suite) or the extension host (the integration suite), so refusing the
// connection at the socket is enough. Nothing is sent: the socket fails with
// ECONNREFUSED before it connects.
import * as net from 'node:net';

/** The default ports of the local servers the engine's plugins and the panel's scan know. */
export const MODEL_SERVER_PORTS: ReadonlySet<number> = new Set([1234, 11434, 8000, 8080]);

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '::', '[::1]']);

export interface PortGuard {
  /** `host:port` of every connection refused so far. */
  readonly blocked: string[];
  uninstall(): void;
}

/**
 * Refuse loopback connections on `ports` (default: MODEL_SERVER_PORTS). With
 * `allow`, refuse every loopback port except those instead.
 */
export function guardModelPorts(opts: { ports?: ReadonlySet<number>; allow?: () => ReadonlySet<number> } = {}): PortGuard {
  const blocked: string[] = [];
  const original = net.Socket.prototype.connect;
  const refuses = (host: string, port: number): boolean => {
    if (!LOOPBACK.has(host.toLowerCase()) && !host.startsWith('127.')) {
      return false;
    }
    return opts.allow ? !opts.allow().has(port) : (opts.ports ?? MODEL_SERVER_PORTS).has(port);
  };
  const patched = function (this: net.Socket, ...args: unknown[]): net.Socket {
    // net.connect() hands over its already-normalized [options, callback] pair.
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    let port = NaN;
    let host = 'localhost';
    if (first && typeof first === 'object') {
      const o = first as { port?: unknown; host?: unknown; path?: unknown };
      if (o.path !== undefined && o.port === undefined) {
        return original.apply(this, args as never); // a pipe, not TCP
      }
      port = Number(o.port);
      host = typeof o.host === 'string' && o.host ? o.host : 'localhost';
    } else if (typeof first === 'number' || typeof first === 'string') {
      port = Number(first);
      host = typeof args[1] === 'string' && args[1] ? args[1] : 'localhost';
    }
    if (Number.isFinite(port) && refuses(host, port)) {
      blocked.push(`${host}:${port}`);
      const err = Object.assign(new Error(`connect ECONNREFUSED ${host}:${port} (blocked: tests never reach a real model server)`), {
        code: 'ECONNREFUSED',
        errno: -61,
        syscall: 'connect',
        address: host,
        port,
      });
      process.nextTick(() => this.destroy(err));
      return this;
    }
    return original.apply(this, args as never);
  };
  net.Socket.prototype.connect = patched as typeof original;
  return {
    blocked,
    uninstall() {
      if (net.Socket.prototype.connect === patched) {
        net.Socket.prototype.connect = original;
      }
    },
  };
}
