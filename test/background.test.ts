// Background jobs (OpenCode 2.3+): a subagent call returns at once, the
// parent's run ends, and the subagent's report wakes the parent later. The
// sequences below follow what 2.4.5 emits (captured with a scripted model).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backgroundResultText, EventTranslator, toolPartId, v1History, type V2Event } from '../src/opencode/translate';

const P = 'ses_parent';
const C = 'ses_child';
const CALL = 'call_1';
const A1 = 'msg_a1';
const A2 = 'msg_a2';
const A3 = 'msg_a3';
const WAKE = 'msg_wake';
const REPORT = `<background-result kind="subagent" sessionID="${C}" state="completed" description="review">\nCHILD-RESULT: looks good\n</background-result>`;

const job = (status: string): V2Event => ({
  type: 'experimental.job.updated',
  data: { info: { kind: 'subagent', id: C, sessionID: P, status, title: 'review', childSessionID: C, agent: 'General', description: 'review' } },
});
const wake = (state = 'completed', text = REPORT): V2Event => ({
  type: 'session.inbox.enqueued',
  data: {
    inboxID: WAKE,
    sessionID: P,
    item: { type: 'synthetic', payload: { text, description: 'review', metadata: { source: 'subagent', childID: C, agent: 'General', state } }, delivery: 'steer' },
  },
});

/** The parent's first run: the subagent call, then a short reply, then the run ends. */
const firstRun: V2Event[] = [
  { type: 'session.execution.started', data: { sessionID: P } },
  { type: 'session.step.started', data: { sessionID: P, assistantMessageID: A1, agent: 'build', model: { id: 'm', providerID: 'p' } } },
  { type: 'session.tool.input.started', data: { sessionID: P, assistantMessageID: A1, id: CALL, name: 'subagent' } },
  { type: 'session.tool.called', data: { sessionID: P, assistantMessageID: A1, id: CALL, input: { agent: 'general', description: 'review', prompt: 'REVIEW-TASK' } } },
  job('running'),
  {
    type: 'session.tool.success',
    data: {
      sessionID: P,
      assistantMessageID: A1,
      id: CALL,
      content: [{ type: 'text', text: `The subagent is working in the background (sessionID: ${C}). …` }],
      metadata: { sessionID: C, status: 'running', truncated: false },
    },
  },
  { type: 'session.step.ended', data: { sessionID: P, assistantMessageID: A1, finish: 'tool-calls' } },
  { type: 'session.step.started', data: { sessionID: P, assistantMessageID: A2, agent: 'build', model: { id: 'm', providerID: 'p' } } },
  { type: 'session.text.ended', data: { sessionID: P, assistantMessageID: A2, ordinal: 0, text: 'Delegated the review.' } },
  { type: 'session.step.ended', data: { sessionID: P, assistantMessageID: A2, finish: 'stop' } },
  { type: 'session.execution.succeeded', data: { sessionID: P } },
];

/** The child's own run (another session: the panel never shows it). */
const childRun: V2Event[] = [
  { type: 'session.execution.started', data: { sessionID: C } },
  { type: 'session.execution.succeeded', data: { sessionID: C } },
];

/** The report waking the parent: queued, job done, a new run reads it. */
const reportRun: V2Event[] = [
  wake(),
  job('completed'),
  { type: 'session.execution.started', data: { sessionID: P } },
  { type: 'session.inbox.delivered', data: { sessionID: P, inboxID: WAKE } },
  { type: 'session.step.started', data: { sessionID: P, assistantMessageID: A3, agent: 'build', model: { id: 'm', providerID: 'p' } } },
  { type: 'session.text.ended', data: { sessionID: P, assistantMessageID: A3, ordinal: 0, text: 'The reviewer says it looks good.' } },
  { type: 'session.step.ended', data: { sessionID: P, assistantMessageID: A3, finish: 'stop' } },
  { type: 'session.execution.succeeded', data: { sessionID: P } },
];

const forParent = (out: Array<{ type: string; properties: any }>) =>
  out.filter((e) => (e.properties?.sessionID ?? e.properties?.info?.sessionID ?? e.properties?.part?.sessionID) !== C);
const toolRows = (out: Array<{ type: string; properties: any }>) =>
  out.filter((e) => e.type === 'message.part.updated' && e.properties.part.type === 'tool').map((e) => e.properties.part);

test('the parent is not idle while its subagent works: one idle, after the report is read', () => {
  const t = new EventTranslator();
  const first = forParent(firstRun.flatMap((e) => t.translate(e)));
  assert.ok(!first.some((e) => e.type === 'session.idle'), 'no idle when the first run ends');
  const bg = first.find((e) => e.type === 'session.background');
  assert.ok(bg, 'the run ending with work in flight says so');
  assert.deepEqual(
    bg!.properties.jobs.map((j: any) => [j.kind, j.title, j.childSessionID]),
    [['subagent', 'review', C]],
  );
  assert.deepEqual(t.backgroundJobs(P).map((j) => j.id), [C]);

  const child = forParent(childRun.flatMap((e) => t.translate(e)));
  assert.ok(!child.some((e) => e.type === 'session.idle'), 'the child finishing is not the parent going idle');

  const report = forParent(reportRun.flatMap((e) => t.translate(e)));
  const types = report.map((e) => e.type);
  assert.equal(types.filter((x) => x === 'session.idle').length, 1, 'exactly one idle');
  assert.equal(types.at(-1), 'session.idle', 'and it comes last');
  assert.ok(types.indexOf('session.busy') < types.indexOf('message.updated'), 'the wake turns the panel busy before it streams');
  assert.deepEqual(t.backgroundJobs(P), []);
});

test("the subagent's row runs until the job ends, then shows its report", () => {
  const t = new EventTranslator();
  const rows = toolRows(firstRun.flatMap((e) => t.translate(e)));
  const last = rows.at(-1);
  assert.equal(last.id, toolPartId(A1, CALL));
  assert.equal(last.tool, 'task', 'still the 1.x name the webview draws as a delegation');
  assert.equal(last.state.status, 'running');
  assert.equal(last.state.input.subagent_type, 'general');

  const done = toolRows(reportRun.flatMap((e) => t.translate(e)));
  assert.equal(done.length, 1, 'the row is updated once, when the job ends');
  assert.equal(done[0].id, toolPartId(A1, CALL), 'in place');
  assert.equal(done[0].messageID, A1, 'under the turn it was called in');
  assert.equal(done[0].state.status, 'completed');
  assert.equal(done[0].state.output, 'CHILD-RESULT: looks good');
});

test('a report that lands before the tool result still completes the row', () => {
  const t = new EventTranslator();
  const events = [...firstRun];
  const success = events.findIndex((e) => e.type === 'session.tool.success');
  events.splice(success, 0, wake(), job('completed')); // the child finished first
  const rows = toolRows(events.flatMap((e) => t.translate(e)));
  assert.equal(rows.at(-1).state.status, 'completed');
  assert.equal(rows.at(-1).state.output, 'CHILD-RESULT: looks good');
});

test('a failed or cancelled subagent marks its row as an error', () => {
  for (const [state, error] of [
    ['cancelled', 'Stopped'],
    ['error', 'it broke'],
  ]) {
    const t = new EventTranslator();
    firstRun.forEach((e) => t.translate(e));
    const text = `<background-result kind="subagent" sessionID="${C}" state="${state}">\nit broke\n</background-result>`;
    const rows = toolRows([wake(state, text), job(state)].flatMap((e) => t.translate(e)));
    assert.equal(rows[0].state.status, 'error', state);
    assert.equal(rows[0].state.error, error, state);
  }
});

test('a run with no background work still ends in idle at once', () => {
  const t = new EventTranslator();
  const out = [
    { type: 'session.execution.started', data: { sessionID: P } },
    { type: 'session.execution.succeeded', data: { sessionID: P } },
  ].flatMap((e) => t.translate(e));
  assert.deepEqual(out.map((e) => e.type), ['session.busy', 'session.idle']);
});

test('Stop while only background work remains: one Stopped chip, one idle, and no wake', () => {
  const t = new EventTranslator();
  firstRun.forEach((e) => t.translate(e));
  t.beginStop(P, 5000);
  assert.equal(t.isStopping(P), true);
  // The client cancels the jobs and interrupts (a no-op on an idle session).
  const settled = t.settleStop(P);
  assert.deepEqual(settled.map((e) => e.type), ['session.error', 'session.idle']);
  assert.equal((settled[0].properties as any).error.name, 'MessageAbortedError');
  // The cancelled job still reports; the client withdraws the report.
  const late = [
    wake('cancelled', `<background-result kind="subagent" sessionID="${C}" state="cancelled">\n</background-result>`),
    job('cancelled'),
    { type: 'session.inbox.cancelled', data: { sessionID: P, inboxID: WAKE } },
  ].flatMap((e) => t.translate(e));
  assert.ok(!late.some((e) => e.type === 'session.idle' || e.type === 'session.error' || e.type === 'session.busy'), 'nothing more ends the turn');
  assert.equal(toolRows(late)[0].state.error, 'Stopped');
  assert.ok(!late.some((e) => e.type === 'inbox.cancelled'), 'the withdrawn report was never in the pending strip');
});

test('a wake that starts during Stop anyway is interrupted without a second chip', () => {
  const t = new EventTranslator();
  firstRun.forEach((e) => t.translate(e));
  t.beginStop(P, 5000);
  t.settleStop(P);
  const out = [
    { type: 'session.execution.started', data: { sessionID: P } },
    { type: 'session.execution.interrupted', data: { sessionID: P } },
  ].flatMap((e) => t.translate(e));
  assert.deepEqual(out.map((e) => e.type), [], 'no busy flash, no second chip, no second idle');
});

test('a wake that starts before Stop settles is swallowed, and the turn still ends once', () => {
  const t = new EventTranslator();
  firstRun.forEach((e) => t.translate(e));
  t.beginStop(P, 5000);
  // Cancelling the job queued its report and the engine started a run for it
  // before the client could withdraw it.
  const all = [wake('cancelled', `<background-result kind="subagent" state="cancelled">\n</background-result>`), job('cancelled'), { type: 'session.execution.started', data: { sessionID: P } }].flatMap((e) => t.translate(e));
  all.push(...t.settleStop(P));
  all.push(...t.translate({ type: 'session.execution.interrupted', data: { sessionID: P } }));
  assert.ok(!all.some((e) => e.type === 'session.busy'), 'no busy flash');
  assert.equal(all.filter((e) => e.type === 'session.idle').length, 1, 'one idle');
  assert.equal(all.filter((e) => e.type === 'session.error').length, 1, 'one Stopped chip');
});

test('after Stop, a message the user sends runs and ends normally', () => {
  const t = new EventTranslator();
  firstRun.forEach((e) => t.translate(e));
  t.beginStop(P, 5000);
  t.settleStop(P);
  t.translate(job('cancelled'));
  t.resumeAfterStop(P);
  assert.equal(t.suppressesRuns(P), false);
  const out = [
    { type: 'session.execution.started', data: { sessionID: P } },
    { type: 'session.execution.succeeded', data: { sessionID: P } },
  ].flatMap((e) => t.translate(e));
  assert.deepEqual(out.map((e) => e.type), ['session.busy', 'session.idle']);
});

test('Stop during a run with background work: the run is interrupted and the turn ends there', () => {
  const t = new EventTranslator();
  firstRun.slice(0, 6).forEach((e) => t.translate(e)); // job running, parent still running
  t.beginStop(P, 5000);
  assert.deepEqual(t.settleStop(P), [], 'a running session ends through its interrupt');
  const out = t.translate({ type: 'session.execution.interrupted', data: { sessionID: P } });
  assert.deepEqual(out.map((e) => e.type), ['session.error', 'session.idle']);
});

test('Stop: the cancelled job updates before its report is queued (2.4.5 order), still one chip and one idle', () => {
  const t = new EventTranslator();
  firstRun.forEach((e) => t.translate(e));
  t.beginStop(P, 5000);
  const all = [
    job('cancelled'),
    wake('cancelled', `<background-result kind="subagent" state="cancelled">\n</background-result>`),
  ].flatMap((e) => t.translate(e));
  all.push(...t.settleStop(P));
  all.push(...[{ type: 'session.execution.started', data: { sessionID: P } }, { type: 'session.execution.interrupted', data: { sessionID: P } }].flatMap((e) => t.translate(e)));
  assert.equal(all.filter((e) => e.type === 'session.idle').length, 1);
  assert.equal(all.filter((e) => e.type === 'session.error').length, 1);
});

test('a stop window expires', () => {
  const t = new EventTranslator();
  t.beginStop(P, -1);
  assert.equal(t.isStopping(P), false);
});

test('a withdrawn report outside Stop still lets the held-back idle through', () => {
  const t = new EventTranslator();
  firstRun.forEach((e) => t.translate(e));
  const out = [wake(), job('completed'), { type: 'session.inbox.cancelled', data: { sessionID: P, inboxID: WAKE } }].flatMap((e) => t.translate(e));
  assert.equal(out.filter((e) => e.type === 'session.idle').length, 1);
});

test('two subagents: idle only after both have reported', () => {
  const t = new EventTranslator();
  const second: V2Event = { type: 'experimental.job.updated', data: { info: { kind: 'subagent', id: 'ses_c2', sessionID: P, status: 'running', title: 'tests', childSessionID: 'ses_c2' } } };
  const events = [...firstRun];
  events.splice(5, 0, second);
  const first = events.flatMap((e) => t.translate(e));
  assert.equal((first.find((e) => e.type === 'session.background')!.properties as any).jobs.length, 2);
  const one = reportRun.flatMap((e) => t.translate(e));
  assert.ok(!one.some((e) => e.type === 'session.idle'), 'one still running after the first report');
  assert.ok(one.some((e) => e.type === 'session.background'), 'and the panel hears what is left');
  const done = { type: 'experimental.job.updated', data: { info: { kind: 'subagent', id: 'ses_c2', sessionID: P, status: 'completed', childSessionID: 'ses_c2' } } };
  const two = [
    { ...wake(), data: { ...wake().data, inboxID: 'w2', item: { ...wake().data.item, payload: { text: '<background-result>ok</background-result>', metadata: { childID: 'ses_c2', state: 'completed' } } } } },
    done,
    { type: 'session.execution.started', data: { sessionID: P } },
    { type: 'session.inbox.delivered', data: { sessionID: P, inboxID: 'w2' } },
    { type: 'session.execution.succeeded', data: { sessionID: P } },
  ].flatMap((e) => t.translate(e as V2Event));
  assert.equal(two.filter((e) => e.type === 'session.idle').length, 1);
});

test('backgroundResultText unwraps the report', () => {
  assert.equal(backgroundResultText(REPORT), 'CHILD-RESULT: looks good');
  assert.equal(backgroundResultText('plain'), 'plain');
  assert.equal(backgroundResultText(`<background-result kind="shell">\n\n</background-result>`), '');
});

test("history shows a background subagent's report on its row", () => {
  const rows = [
    { id: 'u1', type: 'user', text: 'delegate', time: { created: 1 } },
    {
      id: A1,
      type: 'assistant',
      time: { created: 2, completed: 3 },
      content: [
        {
          type: 'tool',
          id: CALL,
          name: 'subagent',
          state: {
            status: 'completed',
            input: { agent: 'general', description: 'review', prompt: 'REVIEW-TASK' },
            content: [{ type: 'text', text: 'The subagent is working in the background …' }],
            metadata: { sessionID: C, status: 'running' },
          },
          time: { created: 2, completed: 3 },
        },
      ],
    },
    { id: 'i1', type: 'idle', time: { created: 4 } },
    { id: WAKE, type: 'synthetic', text: REPORT, metadata: { source: 'subagent', childID: C, state: 'completed' }, time: { created: 5 } },
    { id: A3, type: 'assistant', time: { created: 6, completed: 7 }, content: [{ type: 'text', text: 'It looks good.' }] },
  ];
  const msgs = v1History(P, rows);
  const row = msgs.flatMap((m) => m.parts).find((p: any) => p.type === 'tool') as any;
  assert.equal(row.tool, 'task');
  assert.equal(row.state.status, 'completed');
  assert.equal(row.state.output, 'CHILD-RESULT: looks good');
  assert.ok(!msgs.some((m) => m.parts.some((p: any) => p.text?.includes('<background-result'))), 'the raw report is not a chat message');

  const noReport = v1History(P, rows.slice(0, 3));
  const pending = noReport.flatMap((m) => m.parts).find((p: any) => p.type === 'tool') as any;
  assert.equal(pending.state.status, 'completed', 'no report (still running or lost): not a forever-spinning row');
  assert.equal(pending.state.output, 'Working in the background…');
});
