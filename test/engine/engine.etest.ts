// Engine QA: the BUILT engine (opencode-sdk/, copied outside the repo as the
// installed extension has it) driven through the extension's own createHost,
// OpencodeV2Client and event translator, against a scripted model. Catches
// what unit tests cannot: an SDK bump that changes events, tools, prompts or
// runtime file lookups. Run with `npm run test:engine` (scripts/test-engine.js
// prepares the copy, a private HOME and PATH, then runs this file).
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import * as zlib from 'node:zlib';
import { opencodePermission } from '../../src/core/permission';
import { toEngineProviderID } from '../../src/core/providerIds';
import { createHost, type SdkHost } from '../../src/opencode/embedded';
import { ENGINE_CONFIG_DEFAULTS } from '../../src/opencode/engineConfig';
import type { OpencodeEvent } from '../../src/opencode/protocol';
import { OpencodeV2Client } from '../../src/opencode/v2client';
import { FakeModel, MODEL, type Reply } from './fakeModel';
import { OpencodeServerManager } from '../../src/opencode/serverManager';
import { guardModelPorts } from '../../test-integration/modelPortGuard';

// The engine's own LM Studio / Ollama / vLLM plugins poll their default local
// ports whatever the config says; a test must never reach a real model server.
const portGuard = guardModelPorts();

const EXT = process.env.QA_EXT!;
const ROOT = process.env.QA_ROOT!;
const WORK = process.env.QA_WORK!;
const PTY_MARKER = process.env.QA_PTY_MARKER!;
const PANEL_PROVIDER = 'lmstudio';

const model = new FakeModel();
let host: SdkHost;
let client: OpencodeV2Client;
let agentsClient: OpencodeV2Client;
const events: OpencodeEvent[] = [];
const stop = new AbortController();

const sidOf = (e: OpencodeEvent) => {
  const p = e.properties as any;
  return p?.sessionID ?? p?.info?.sessionID ?? p?.part?.sessionID;
};
const of = (sid: string) => events.filter((e) => sidOf(e) === sid);

/** On a failure, what the panel and the model saw (QA_DEBUG=1 prints it always). */
function trace(sid: string): string {
  const evs = of(sid).map((e) => {
    const p = e.properties as any;
    return p?.part?.type === 'tool' ? `${e.type}[${p.part.tool}:${p.part.state.status}]` : e.type;
  });
  const reqs = model.requests.slice(-6).map((r) => `${r.users.at(-1)?.slice(0, 60)} | tool-msgs=${(r.raw.match(/"role":"tool"/g) ?? []).length}`);
  return `\n  events: ${evs.join(', ')}\n  last requests:\n    ${reqs.join('\n    ')}`;
}

async function until<T>(what: string, fn: () => T | undefined | false, ms = 20000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) {
      return v;
    }
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function engineConfig(): string {
  const pid = toEngineProviderID(PANEL_PROVIDER);
  return JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    ...ENGINE_CONFIG_DEFAULTS,
    enabled_providers: [pid],
    permission: opencodePermission('bypass'),
    provider: {
      [pid]: {
        npm: '@ai-sdk/openai-compatible',
        name: 'QA',
        options: { baseURL: model.url, includeUsage: true },
        models: {
          [MODEL]: {
            name: 'QA model',
            attachment: true,
            reasoning: true,
            tool_call: true,
            modalities: { input: ['text', 'image'], output: ['text'] },
            limit: { context: 65536, output: 8192 },
          },
        },
      },
    },
  });
}

async function newSession(c = client): Promise<string> {
  const s = await c.createSession('qa');
  return s.id;
}

async function send(sid: string, text: string, files: Array<{ mime: string; url: string; filename?: string }> = [], c = client) {
  await c.promptAsync(sid, {
    model: { providerID: PANEL_PROVIDER, modelID: MODEL },
    parts: [{ type: 'text', text }, ...files.map((f) => ({ type: 'file' as const, ...f }))],
  });
}

const idles = (sid: string) => of(sid).filter((e) => e.type === 'session.idle').length;
const toolRows = (sid: string) =>
  of(sid)
    .filter((e) => e.type === 'message.part.updated' && (e.properties as any).part.type === 'tool')
    .map((e) => (e.properties as any).part);

/** A solid-colour RGB PNG, big enough that the engine downscales it (photon). */
function png(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) {
      c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = 200;
    row[2 + x * 3] = 40;
    row[3 + x * 3] = 90;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Width and height of a PNG or JPEG. */
function imageSize(b: Buffer): [number, number] {
  if (b.readUInt32BE(0) === 0x89504e47) {
    return [b.readUInt32BE(16), b.readUInt32BE(20)];
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i < b.length) {
      const marker = b[i + 1];
      const len = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xc3) {
        return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
      }
      i += 2 + len;
    }
  }
  return [0, 0];
}

const workspace = path.join(WORK, 'workspace');
const agentsWorkspace = path.join(WORK, 'agents-workspace');

before(async () => {
  await model.start();
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'CLAUDE.md'), 'QA-PROJECT-CLAUDE-MD\n');
  fs.writeFileSync(path.join(workspace, 'app.txt'), 'hello\n');
  fs.mkdirSync(path.join(workspace, '.opencode', 'skills', 'qa-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, '.opencode', 'skills', 'qa-skill', 'SKILL.md'),
    '---\nname: qa-skill\ndescription: A QA skill\n---\nQA-SKILL-BODY: answer in haiku.\n',
  );
  fs.mkdirSync(agentsWorkspace, { recursive: true });
  fs.writeFileSync(path.join(agentsWorkspace, 'AGENTS.md'), 'QA-AGENTS-MD\n');
  host = await createHost(EXT, { root: ROOT }, engineConfig());
  const version = fs.readFileSync(path.join(EXT, 'opencode-sdk', 'version'), 'utf8').split('\n')[0];
  client = new OpencodeV2Client(host, workspace, version);
  agentsClient = new OpencodeV2Client(host, agentsWorkspace, version);
  void client.subscribeEvents((e) => events.push(e), stop.signal);
});

after(async () => {
  if (portGuard.blocked.length) {
    console.log(`[engine-qa] refused ${portGuard.blocked.length} connection(s) to local model-server ports: ${[...new Set(portGuard.blocked)].join(', ')}`);
  }
  stop.abort();
  client?.dispose();
  agentsClient?.dispose();
  await host?.close();
  await model.stop();
});

describe('engine QA (built opencode-sdk, scripted model)', () => {
  it('starts from a copy outside the repo and lists the panel provider', async () => {
    const providers = await client.listProviders();
    const json = JSON.stringify(providers);
    assert.ok(json.includes(MODEL), `the configured model is listed: ${json.slice(0, 300)}`);
    assert.ok(json.includes(`"${PANEL_PROVIDER}"`), 'under the panel provider id, not the engine id');
  });

  it('a plain turn streams text and ends in exactly one idle', async () => {
    model.script = () => ({ text: 'QA-PLAIN-REPLY' });
    const sid = await newSession();
    await send(sid, 'say something');
    await until('idle', () => idles(sid) === 1);
    await sleep(300);
    assert.equal(idles(sid), 1);
    const texts = of(sid).filter((e) => e.type === 'message.part.updated' && (e.properties as any).part.type === 'text');
    assert.ok(texts.some((e) => (e.properties as any).part.text === 'QA-PLAIN-REPLY'));
  });

  it('a background subagent keeps the turn open until its report is read, and its row shows the report', async () => {
    let parentAfterReport = false;
    model.script = (req): Reply => {
      if (req.users[0]?.includes('QA-REVIEW-TASK')) {
        return { text: 'QA-CHILD-REPORT', delayMs: 1500 };
      }
      if (req.users.some((u) => u.includes('<background-result'))) {
        parentAfterReport = true;
        return { text: 'QA-PARENT-FINAL' };
      }
      if (req.users.some((u) => u.includes('QA-DELEGATE')) && !req.raw.includes('"role":"tool"')) {
        return { tool: 'subagent', args: { agent: 'general', description: 'qa review', prompt: 'QA-REVIEW-TASK review app.txt' } };
      }
      return { text: 'QA-PARENT-INTERIM' };
    };
    const sid = await newSession();
    await send(sid, 'QA-DELEGATE please delegate');
    const bg = await until('session.background', () => of(sid).find((e) => e.type === 'session.background')).catch((err) => {
      throw new Error(`${err.message}${trace(sid)}`);
    });
    assert.equal(idles(sid), 0, 'not idle while the subagent runs');
    assert.equal((bg.properties as any).jobs[0].kind, 'subagent');
    assert.equal(client.backgroundJobs(sid).length, 1);
    const running = toolRows(sid).at(-1);
    assert.equal(running.tool, 'task');
    assert.equal(running.state.status, 'running', 'the delegation row is still running');

    await until('idle after the report', () => idles(sid) === 1, 30000);
    await sleep(500);
    assert.equal(idles(sid), 1, 'exactly one idle for the whole turn');
    assert.ok(parentAfterReport, 'the model read the report before the turn ended');
    assert.ok(of(sid).some((e) => e.type === 'session.busy'), 'the report run turned the panel busy');
    const done = toolRows(sid).filter((r) => r.id === running.id).at(-1);
    assert.equal(done.state.status, 'completed');
    assert.equal(done.state.output, 'QA-CHILD-REPORT');
    assert.deepEqual(client.backgroundJobs(sid), []);

    // History reloads with the same row.
    const history = await client.getMessages(sid);
    const row = history.flatMap((m) => m.parts).find((p: any) => p.id === running.id) as any;
    assert.equal(row?.state.output, 'QA-CHILD-REPORT', 'history shows the report on the row');
  });

  it('Stop during a background subagent cancels it, and nothing wakes the session afterwards', async () => {
    model.script = (req): Reply => {
      if (req.users[0]?.includes('QA-SLOW-TASK')) {
        return { text: 'QA-SLOW-REPORT', delayMs: 8000 };
      }
      if (req.users.some((u) => u.includes('QA-STOP-ME')) && !req.raw.includes('"role":"tool"')) {
        return { tool: 'subagent', args: { agent: 'general', description: 'qa slow', prompt: 'QA-SLOW-TASK' } };
      }
      return { text: 'QA-STOP-INTERIM' };
    };
    const sid = await newSession();
    await send(sid, 'QA-STOP-ME');
    await until('background wait', () => of(sid).find((e) => e.type === 'session.background'));
    const before = model.requests.length;
    await client.abort(sid);
    await until('idle after Stop', () => idles(sid) === 1, 5000);
    await sleep(3000); // longer than a cancelled job takes to report
    const after = model.requests.slice(before);
    assert.ok(!after.some((r) => r.users.some((u) => u.includes('<background-result'))), 'no run read the cancelled report');
    assert.equal(idles(sid), 1, `one idle${trace(sid)}`);
    const chips = of(sid).filter((e) => e.type === 'session.error' && (e.properties as any).error?.name === 'MessageAbortedError');
    assert.equal(chips.length, 1, 'one Stopped chip');
    assert.ok(!of(sid).slice(-5).some((e) => e.type === 'session.busy'), 'the panel did not flash busy again');
    assert.deepEqual(client.backgroundJobs(sid), []);
    const row = toolRows(sid).at(-1);
    assert.equal(row.state.status, 'error');
    assert.equal(row.state.error, 'Stopped');
  });

  it('shell commands run in-process, never through an opencode-pty daemon', async () => {
    model.script = (req): Reply =>
      req.raw.includes('QA-SHELL-OK') && req.raw.includes('"role":"tool"')
        ? { text: 'ran it' }
        : { tool: 'shell', args: { command: 'echo QA-SHELL-OK', description: 'echo' } };
    const sid = await newSession();
    await send(sid, 'run the echo');
    await until('idle', () => idles(sid) === 1);
    const row = toolRows(sid).filter((r) => r.tool === 'bash').at(-1);
    assert.equal(row?.state.status, 'completed', JSON.stringify(row?.state).slice(0, 300));
    assert.match(String(row.state.output), /QA-SHELL-OK/);
    assert.equal(fs.existsSync(PTY_MARKER), false, 'the opencode-pty on PATH was never started');
  });

  it("the engine's scratch dir lives under the private root, not the system temp dir (#18)", () => {
    assert.equal(fs.existsSync(path.join(process.env.QA_SYSTMP!, 'opencode')), false, 'nothing in os.tmpdir()/opencode');
    assert.ok(fs.statSync(path.join(ROOT, 'tmp', 'opencode')).isDirectory(), '<root>/tmp/opencode is used instead');
  });

  it('CLAUDE.md files are not sent to the model; AGENTS.md still is', async () => {
    model.script = () => ({ text: 'ok' });
    const sid = await newSession();
    const before = model.requests.length;
    await send(sid, 'hello');
    await until('idle', () => idles(sid) === 1);
    const req = model.requests.slice(before)[0];
    assert.ok(!req.raw.includes('QA-PROJECT-CLAUDE-MD'), "the workspace's CLAUDE.md is not read");
    assert.ok(!req.raw.includes('QA-HOME-CLAUDE-MD'), '~/.claude/CLAUDE.md is not read');

    const asid = await newSession(agentsClient);
    const before2 = model.requests.length;
    await send(asid, 'hello', [], agentsClient);
    await until('agents request', () => model.requests.length > before2);
    assert.ok(model.requests[before2].raw.includes('QA-AGENTS-MD'), "the workspace's AGENTS.md is read");
  });

  it('a workspace skill is listed with its id, and running it from the slash menu sends its body (#13)', async () => {
    const skills = await client.listSkills();
    const skill = skills.find((s) => s.name === 'qa-skill') as (typeof skills)[number] & { id?: string };
    assert.ok(skill, `qa-skill is listed: ${JSON.stringify(skills.map((s) => s.name))}`);
    assert.ok(skill.id, 'it carries an id to attach');
    const commands = await client.listCommands();
    assert.ok(!commands.some((c) => c.name === 'qa-skill'), 'the engine does not list skills as commands');

    model.script = () => ({ text: 'ok' });
    const sid = await newSession();
    const before = model.requests.length;
    await client.runCommand(sid, { command: 'qa-skill', skill: skill.id, arguments: 'about autumn', model: `${PANEL_PROVIDER}/${MODEL}` });
    await until('idle', () => idles(sid) === 1, 30000);
    assert.deepEqual(of(sid).filter((e) => e.type === 'session.error'), [], 'no error');
    const req = model.requests.slice(before)[0];
    assert.ok(req.raw.includes('QA-SKILL-BODY'), 'the skill body reaches the model');
    assert.ok(req.raw.includes('about autumn'), 'with the arguments');
  });

  it('automations are off: no automation tools or instructions reach the model', async () => {
    const req = model.requests.at(-1)!;
    assert.ok(!/automation/i.test(req.raw), 'no mention of automations in the request');
    for (const tool of ['shell', 'read', 'edit', 'write', 'subagent', 'question', 'todowrite']) {
      assert.ok(req.tools.includes(tool), `the ${tool} tool is offered`);
    }
  });

  it('an image attachment reaches the model as attached', async () => {
    model.script = () => ({ text: 'a pink square' });
    const sid = await newSession();
    const before = model.requests.length;
    const url = `data:image/png;base64,${png(64, 64).toString('base64')}`;
    await send(sid, 'what is this?', [{ mime: 'image/png', url, filename: 'qa.png' }]);
    await until('idle', () => idles(sid) === 1, 30000);
    assert.deepEqual(of(sid).filter((e) => e.type === 'session.error'), [], 'no error');
    const req = model.requests.slice(before)[0];
    assert.ok(req?.raw.includes(url.slice(22, 200)), 'the request carries the image');
  });

  it('a large image the agent reads is downscaled (the photon wasm loads)', async () => {
    fs.writeFileSync(path.join(workspace, 'qa-big.png'), png(2400, 2400));
    model.script = (req): Reply => (req.raw.includes('"role":"tool"') ? { text: 'seen' } : { tool: 'read', args: { path: 'qa-big.png' } });
    const sid = await newSession();
    const before = model.requests.length;
    await send(sid, 'look at qa-big.png');
    await until('idle', () => idles(sid) === 1, 30000);
    const row = toolRows(sid).filter((r) => r.tool === 'read').at(-1);
    assert.equal(row?.state.status, 'completed', `read succeeded: ${JSON.stringify(row?.state).slice(0, 300)}`);
    const followUp = model.requests.slice(before).find((r) => r.raw.includes('"role":"tool"'));
    const img = followUp?.raw.match(/data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)/);
    assert.ok(img, 'the image went back to the model');
    const [w, h] = imageSize(Buffer.from(img![2], 'base64'));
    assert.ok(w > 0 && w <= 2000 && h <= 2000, `downscaled to fit 2000x2000 (got ${w}x${h})`);
  });
});

// Runs last: it stops the shared engine above and starts its own through the
// extension's real server manager, over the same private root.
describe('a model that appears after start (#14)', () => {
  const NEW_MODEL = 'qa/new-model';
  const listed = [MODEL];
  const fakeLmStudio = {
    getBaseUrl: () => model.url,
    getApiKey: () => undefined,
    listModels: async () =>
      listed.map((id) => ({ id, displayName: id, state: 'loaded', loadedContextLength: 65536, maxContextLength: 65536, toolUse: true })),
  };
  let mgr: OpencodeServerManager;

  before(async () => {
    stop.abort();
    client?.dispose();
    agentsClient?.dispose();
    await host?.close();
    client = agentsClient = host = undefined as never;
    mgr = new OpencodeServerManager({} as never, fakeLmStudio as never, EXT, ROOT);
  });

  after(() => mgr?.dispose());

  it('the manager knows which models the running engine was started with', async () => {
    await mgr.start();
    assert.ok(mgr.hasModel(MODEL), 'a model listed at start is declared');
    assert.ok(!mgr.hasModel(NEW_MODEL), 'one that appears later is not');
    // The bug itself: the running engine refuses a model it was not started with.
    const { client: c } = await mgr.start();
    const evs: OpencodeEvent[] = [];
    const ac = new AbortController();
    void c.subscribeEvents((e) => evs.push(e), ac.signal);
    const sid = (await c.createSession('qa-14-before')).id;
    let thrown = '';
    await c
      .promptAsync(sid, { model: { providerID: PANEL_PROVIDER, modelID: NEW_MODEL }, parts: [{ type: 'text', text: 'hi' }] })
      .catch((err: unknown) => (thrown = String(err)));
    await until('a refusal', () => thrown || evs.some((e) => e.type === 'session.error' && sidOf(e) === sid), 20000);
    ac.abort();
    const why = thrown || JSON.stringify(evs.find((e) => e.type === 'session.error')?.properties);
    assert.match(why, /not ?found|ModelNotFound|unavailable|no-route/i, `refused as unknown: ${why.slice(0, 200)}`);
  });

  it('after the restart the bridge does for an undeclared model, the engine runs it', async () => {
    listed.push(NEW_MODEL);
    const { client: c } = await mgr.restart();
    assert.ok(mgr.hasModel(NEW_MODEL), 'the restarted engine declares the new model');
    const evs: OpencodeEvent[] = [];
    const ac = new AbortController();
    void c.subscribeEvents((e) => evs.push(e), ac.signal);
    model.script = () => ({ text: 'QA-NEW-MODEL-REPLY' });
    const sid = (await c.createSession('qa-14')).id;
    await c.promptAsync(sid, { model: { providerID: PANEL_PROVIDER, modelID: NEW_MODEL }, parts: [{ type: 'text', text: 'hi' }] });
    await until('idle', () => evs.some((e) => e.type === 'session.idle' && sidOf(e) === sid), 30000);
    ac.abort();
    assert.deepEqual(evs.filter((e) => e.type === 'session.error' && sidOf(e) === sid), [], 'no ProviderModelNotFoundError');
    assert.ok(
      evs.some((e) => e.type === 'message.part.updated' && (e.properties as any).part.text === 'QA-NEW-MODEL-REPLY'),
      'the new model answered',
    );
  });
});

// #33: a chat showed a long run of compaction markers in one turn. On the
// panel's default 32K window the engine's auto-compaction ceiling is ~16.7K
// tokens (it reserves 16K of the window), the tightest fit a real model sees.
// Guard that a turn which keeps reading files there compacts once and goes on,
// rather than compacting on every step.
describe('compaction on a 32K window (#33)', () => {
  const fakeLmStudio = {
    getBaseUrl: () => model.url,
    getApiKey: () => undefined,
    listModels: async () => [
      { id: MODEL, displayName: MODEL, state: 'loaded', loadedContextLength: 32768, maxContextLength: 32768, toolUse: true },
    ],
  };
  let mgr: OpencodeServerManager;

  before(() => {
    // ~3K tokens per read: a few of them pass the 32K window's ceiling.
    const line = 'The quick brown fox jumps over the lazy dog, line ';
    // The manager's engine runs in the home dir (the stub opens no folder).
    fs.writeFileSync(path.join(process.env.HOME!, 'mid.txt'), Array.from({ length: 200 }, (_, i) => `${line}${i}`).join('\n'));
    mgr = new OpencodeServerManager({} as never, fakeLmStudio as never, EXT, ROOT);
  });

  after(() => {
    model.usage = 'fixed';
    mgr?.dispose();
  });

  it('compacts once and finishes the turn instead of compacting in a loop', async () => {
    const { client: c } = await mgr.start();
    const evs: OpencodeEvent[] = [];
    const ac = new AbortController();
    void c.subscribeEvents((e) => evs.push(e), ac.signal);
    model.usage = 'measured';
    let reads = 0;
    model.script = (req) => {
      // The summarizer: its prompt carries the engine's summary template.
      if (req.raw.includes('## Objective')) {
        return { text: '## Objective\n- Count the lines of mid.txt.\n\n## Next Move\n1. Answer.' };
      }
      // The agent reads the file ten times, one read per step, then answers.
      if (reads < 10) {
        reads++;
        return { tool: 'read', args: { path: 'mid.txt' } };
      }
      return { text: 'QA-COMPACT-DONE' };
    };
    const sid = (await c.createSession('qa-33')).id;
    await c.promptAsync(sid, {
      model: { providerID: PANEL_PROVIDER, modelID: MODEL },
      parts: [{ type: 'text', text: 'Read mid.txt ten times and tell me how many lines it has.' }],
    });
    const compactions = () => evs.filter((e) => e.type === 'session.compacted' && sidOf(e) === sid).length;
    try {
      await until('idle, or a compaction loop', () => evs.some((e) => e.type === 'session.idle' && sidOf(e) === sid) || compactions() > 4, 90000);
    } finally {
      ac.abort();
      await c.abort(sid).catch(() => undefined);
    }
    assert.ok(compactions() >= 1, 'the reads filled the window enough to compact');
    assert.ok(compactions() <= 2, `compacted ${compactions()} times in one turn`);
    assert.deepEqual(evs.filter((e) => e.type === 'session.error' && sidOf(e) === sid), [], 'no compaction failure');
    assert.ok(evs.some((e) => e.type === 'session.idle' && sidOf(e) === sid), 'the turn finished');
  });
});
