const test = require('node:test');
const assert = require('node:assert/strict');
const { family, shortModel, verdict, summary, label } = require('../src/team');
const { Store } = require('../src/store');

const S = { session_id: 's', cwd: 'C:\\p' };
const ev = (name, extra = {}) => ({ ...S, hook_event_name: name, ...extra });
const call = (id, description, extra = {}) => ({
  tool_name: 'Agent',
  tool_use_id: id,
  tool_input: { description, prompt: 'p', subagent_type: 'general-purpose', ...extra },
});

test('role families, so a step that comes round again is counted', () => {
  assert.equal(family('Spec review task 3', 'general-purpose'), 'spec-review');
  assert.equal(family('Check spec compliance', ''), 'spec-review');
  assert.equal(family('Code quality review', 'general-purpose'), 'review');
  assert.equal(family('', 'superpowers:code-reviewer'), 'review');
  assert.equal(family('Implement task 3: retry logic', 'general-purpose'), 'implement');
  assert.equal(family('Fix spec gaps in task 3', ''), 'implement');
  assert.equal(family('Find auth handlers', 'Explore'), 'explore');
  assert.equal(family('Plan the migration', 'Plan'), 'plan');
  assert.equal(family('Run the test suite', ''), 'test');
  assert.equal(family('Field check, no tools', 'general-purpose'), 'other');
});

test('model ids shorten to the family name', () => {
  assert.equal(shortModel('claude-sonnet-5-5'), 'sonnet');
  assert.equal(shortModel('claude-haiku-5-5-20261001'), 'haiku');
  assert.equal(shortModel('opus'), 'opus');
  assert.equal(shortModel('claude-fable-5-2'), 'fable');
  assert.equal(shortModel('gpt-x'), 'gpt-x');
  assert.equal(shortModel(undefined), '');
});

test('verdicts: superpowers statuses and plain reviewer answers', () => {
  assert.equal(verdict('Spec review: ✅ compliant'), 'pass');
  assert.equal(verdict('✅ Spec compliant - all requirements met, nothing extra'), 'pass');
  assert.equal(verdict('Code reviewer: Strengths: Solid. Issues: None. Approved.'), 'pass');
  assert.equal(verdict('❌ Issues:\n- Missing: progress reporting'), 'fail');
  assert.equal(verdict('Not spec compliant: 2 gaps'), 'fail');
  assert.equal(verdict('Found 3 issues in error handling'), 'fail');
  assert.equal(verdict('Status: DONE\nImplemented install-hook, 5/5 tests passing'), 'pass');
  assert.equal(verdict('Status: DONE_WITH_CONCERNS\nthis file is getting large'), 'warn');
  assert.equal(verdict('Status: BLOCKED - cannot reach the database'), 'fail');
  assert.equal(verdict('NEEDS_CONTEXT: which config file?'), 'fail');
  assert.equal(verdict('All 12 tests pass.'), 'pass');
  assert.equal(verdict('2 tests failed'), 'fail');
  assert.equal(verdict('Here is what I found in src/: three handlers.'), null); // no verdict: just a report
  assert.equal(verdict(''), null);
});

test('store: events in the order measured live make one entry, not two', () => {
  const store = new Store();
  store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
  // Measured on 2.1.322: SubagentStart lands before the Agent call's PreToolUse.
  store.handle(ev('SubagentStart', { agent_id: 'a1', agent_type: 'general-purpose' }));
  store.handle(ev('PreToolUse', call('t1', 'Spec review task 1', { model: 'haiku' })));
  store.handle(ev('PostToolUse', { ...call('t1', 'Spec review task 1', { model: 'haiku' }), tool_response: { agentId: 'a1', resolvedModel: 'claude-haiku-5-5', status: 'async_launched' } }));
  store.handle(ev('SubagentStop', { agent_id: 'a1', agent_type: 'general-purpose', last_assistant_message: 'Spec review: ✅ compliant' }));
  const t = store.snapshot()[0].team;
  assert.equal(t.length, 1);
  assert.deepEqual(
    { label: t[0].label, model: t[0].model, status: t[0].status, verdict: t[0].verdict, family: t[0].family },
    { label: 'Spec review task 1', model: 'haiku', status: 'done', verdict: 'pass', family: 'spec-review' }
  );
});

test('store: a superpowers round trip counts rounds per task', () => {
  const store = new Store();
  store.handle(ev('UserPromptSubmit', { prompt: 'run the plan' }));
  store.handle(ev('PreToolUse', { tool_name: 'TodoWrite', tool_use_id: 'td', tool_input: { todos: [{ content: 'Task 3', activeForm: 'Doing task 3', status: 'in_progress' }, { content: 'Task 4', status: 'pending' }] } }));
  const run = (id, desc, model, msg) => {
    store.handle(ev('PreToolUse', call(id, desc, { model })));
    store.handle(ev('SubagentStart', { agent_id: `ag-${id}`, agent_type: 'general-purpose' }));
    store.handle(ev('SubagentStop', { agent_id: `ag-${id}`, agent_type: 'general-purpose', last_assistant_message: msg }));
    store.handle(ev('PostToolUse', { ...call(id, desc, { model }), tool_response: { agentId: `ag-${id}`, resolvedModel: model, status: 'completed' } }));
  };
  run('1', 'Implement task 3', 'sonnet', 'Status: DONE\n5/5 tests passing');
  run('2', 'Spec review task 3', 'opus', '❌ Issues:\n- Missing progress reporting');
  run('3', 'Fix spec gaps task 3', 'sonnet', 'Status: DONE');
  run('4', 'Spec review task 3', 'opus', '✅ Spec compliant');
  const t = store.snapshot()[0].team;
  assert.deepEqual(
    t.map((a) => [a.family, a.round, a.verdict, a.model]),
    [
      ['implement', 1, 'pass', 'sonnet'],
      ['spec-review', 1, 'fail', 'opus'],
      ['implement', 2, 'pass', 'sonnet'],
      ['spec-review', 2, 'pass', 'opus'],
    ]
  );
  assert.equal(t[0].summary, '5/5 tests passing');
  assert.equal(t[1].summary, 'Missing progress reporting');
});

test('store: a failed Agent call fails its entry; a new prompt starts a new team', () => {
  const store = new Store();
  store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
  store.handle(ev('PreToolUse', call('t1', 'Explore the repo')));
  store.handle(ev('PostToolUseFailure', { ...call('t1', 'Explore the repo'), error: 'boom' }));
  let t = store.snapshot()[0].team;
  assert.equal(t.length, 1);
  assert.equal(t[0].status, 'failed');

  // A running subagent keeps the team across a new prompt; a finished team does not.
  store.handle(ev('PreToolUse', call('t2', 'Implement it')));
  store.handle(ev('UserPromptSubmit', { prompt: 'and also' }));
  assert.equal(store.snapshot()[0].team.length, 2);
  store.handle(ev('SubagentStop', { agent_id: 'x', agent_type: 'general-purpose', last_assistant_message: 'DONE' }));
  store.handle(ev('UserPromptSubmit', { prompt: 'next thing' }));
  assert.equal(store.snapshot()[0].team.length, 0);
});

// ---- many subagents at once (dynamic workflows) ----

const start = (id) => ev('SubagentStart', { agent_id: id, agent_type: 'general-purpose' });
const stop = (id, msg) => ev('SubagentStop', { agent_id: id, agent_type: 'general-purpose', last_assistant_message: msg });
const post = (id, desc, agentId) => ev('PostToolUse', { ...call(id, desc), tool_response: { agentId, status: 'completed' } });
const rows = (store) => store.snapshot()[0].team.map((a) => [a.key, a.id, a.label, a.status, a.message]);
const running = (store) => store.snapshot()[0].team.filter((a) => a.status === 'running').length;

test('store: over the cap, finished subagents go first and are still counted', () => {
  const { teamCounts } = require('../src/renderer/view');
  const store = new Store();
  store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
  for (let i = 0; i < 3; i++) store.handle(ev('PreToolUse', call(`r${i}`, `Long job ${i}`)));
  for (let i = 0; i < 50; i++) {
    // Workflow agents of another type, so they are not paired with the long jobs.
    store.handle(ev('SubagentStart', { agent_id: `d${i}`, agent_type: 'Explore' }));
    store.handle(ev('SubagentStop', { agent_id: `d${i}`, agent_type: 'Explore', last_assistant_message: 'DONE' }));
  }
  const s = store.snapshot()[0];
  assert.equal(s.team.length, 40);
  assert.deepEqual(s.team.slice(0, 3).map((a) => a.key), ['r0', 'r1', 'r2']);
  assert.deepEqual(teamCounts(s), { running: 3, done: 50 });
  assert.equal(require('../src/renderer/view').teamCountText(s), '3 running, 50 done');
});

test('store: concurrent same-type subagents are paired in order and repaired by agentId', () => {
  // Natural order: the first start belongs to the first call.
  let store = new Store();
  store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
  store.handle(start('a1'));
  store.handle(start('a2'));
  store.handle(ev('PreToolUse', call('t1', 'Alpha')));
  store.handle(ev('PreToolUse', call('t2', 'Beta')));
  store.handle(stop('a1', 'alpha result'));
  assert.deepEqual(rows(store).map((r) => [r[2], r[3]]), [['Alpha', 'done'], ['Beta', 'running']]);

  // Starts in the other order: wrong at first, right once the results say who is who.
  store = new Store();
  store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
  store.handle(ev('PreToolUse', call('t1', 'Review X')));
  store.handle(ev('PreToolUse', call('t2', 'Implement Y')));
  store.handle(start('a2'));
  store.handle(start('a1'));
  store.handle(stop('a1', 'X approved'));
  store.handle(stop('a2', 'DONE Y built'));
  store.handle(post('t1', 'Review X', 'a1'));
  store.handle(post('t2', 'Implement Y', 'a2'));
  assert.deepEqual(rows(store), [
    ['t1', 'a1', 'Review X', 'done', 'X approved'],
    ['t2', 'a2', 'Implement Y', 'done', 'DONE Y built'],
  ]);
  assert.equal(running(store), 0);

  // Starts reversed, and t1's result arrives while t2's agent still runs.
  store = new Store();
  store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
  store.handle(start('a2'));
  store.handle(start('a1'));
  store.handle(ev('PreToolUse', call('t1', 'Alpha')));
  store.handle(ev('PreToolUse', call('t2', 'Beta')));
  store.handle(stop('a1', 'alpha result'));
  store.handle(post('t1', 'Alpha', 'a1'));
  assert.equal(running(store), 1); // Beta, once
  store.handle(stop('a2', 'beta result'));
  store.handle(post('t2', 'Beta', 'a2'));
  assert.deepEqual(rows(store), [
    ['t1', 'a1', 'Alpha', 'done', 'alpha result'],
    ['t2', 'a2', 'Beta', 'done', 'beta result'],
  ]);
});

test('store: a workflow subagent claimed by mistake gets its own row back', () => {
  const store = new Store();
  store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
  store.handle(start('w1'));
  store.handle(start('x'));
  store.handle(start('w2'));
  store.handle(ev('PreToolUse', call('t1', 'Explore X')));
  store.handle(stop('x', 'x result'));
  store.handle(post('t1', 'Explore X', 'x'));
  const t = store.snapshot()[0].team;
  assert.equal(t.length, 3);
  assert.deepEqual(t.find((a) => a.key === 't1') && [t.find((a) => a.key === 't1').id, t.find((a) => a.key === 't1').status], ['x', 'done']);
  assert.deepEqual(t.filter((a) => a.status === 'running').map((a) => a.id).sort(), ['w1', 'w2']);

  // A background call whose agent never started yet must not take w's id either.
  store.handle(ev('PreToolUse', call('t9', 'Explore docs')));
  store.handle(post('t9', 'Explore docs', 'a9'));
  const ids = store.snapshot()[0].team.map((a) => a.id).sort();
  assert.deepEqual(ids, ['a9', 'w1', 'w2', 'x']);
});

test('store: a failed Agent call does not keep another subagent\'s card', () => {
  let store = new Store();
  store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
  store.handle(start('w1'));
  store.handle(ev('PreToolUse', call('t1', 'Alpha')));
  store.handle(ev('PostToolUseFailure', { ...call('t1', 'Alpha'), error: 'boom' }));
  store.handle(stop('w1', 'workflow result'));
  let t = store.snapshot()[0].team;
  assert.deepEqual(t.map((a) => [a.label, a.status]), [['Alpha', 'failed'], ['general-purpose', 'done']]);
  assert.equal(t[1].message, 'workflow result');

  store = new Store();
  store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
  store.handle(start('a2'));
  store.handle(ev('PreToolUse', call('t1', 'Alpha')));
  store.handle(ev('PreToolUse', call('t2', 'Beta')));
  store.handle(ev('PostToolUseFailure', { ...call('t1', 'Alpha'), error: 'boom' }));
  store.handle(stop('a2', 'beta result'));
  store.handle(post('t2', 'Beta', 'a2'));
  t = store.snapshot()[0].team;
  assert.deepEqual(t.map((a) => [a.label, a.status, a.message]), [['Alpha', 'failed', ''], ['Beta', 'done', 'beta result']]);
});

test('store: parallel reviewers are peers, not rounds', () => {
  const store = new Store();
  store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
  for (let i = 1; i <= 4; i++) store.handle(ev('PreToolUse', call(`t${i}`, `Review area ${i}`)));
  assert.deepEqual(store.snapshot()[0].team.map((a) => a.round), [1, 1, 1, 1]);
});

test('store: team rows get a stable id of their own, also without key or agent id', () => {
  const store = new Store();
  store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
  store.handle(ev('Routed', { model: 'haiku' }));
  store.handle(ev('SubagentStop', { last_assistant_message: 'one' }));
  store.handle(ev('SubagentStop', { last_assistant_message: 'two' }));
  const uids = store.snapshot()[0].team.map((a) => a.uid);
  assert.ok(uids.every((u) => u != null));
  assert.equal(new Set(uids).size, uids.length);
});

test('renderer: the dots are redrawn when a label or model arrives', () => {
  const { dotsKey } = require('../src/renderer/view');
  const a = { status: 'running', round: 1, label: 'general-purpose', model: '' };
  assert.notEqual(dotsKey([a]), dotsKey([{ ...a, label: 'Review risk.js', model: 'opus' }]));
});

test('verdict: "0 issues" is not a failure', () => {
  assert.equal(verdict('Review complete: 0 issues found. LGTM'), 'pass');
  assert.equal(verdict('Found 3 issues in error handling'), 'fail');
});

test('summary is the first readable line, label falls back to the type', () => {
  assert.equal(summary('## Result\n\n**Spec review:** ✅ compliant'), 'Spec review: compliant');
  assert.equal(summary('Status: DONE\n\nAdded retry with backoff.'), 'Added retry with backoff.');
  assert.equal(summary('Status: DONE - added the flag'), 'added the flag');
  assert.equal(summary('Status: DONE'), 'Status: DONE'); // nothing better to show
  assert.equal(summary('\n\n- `Issues:` none'), 'Issues: none');
  assert.equal(summary('x'.repeat(300)).length, 100);
  assert.equal(label('Implement task 3', 'general-purpose'), 'Implement task 3');
  assert.equal(label('', 'superpowers:code-reviewer'), 'code-reviewer');
  assert.equal(label('', ''), 'subagent');
});

// ---- skeptic cases: Agent calls that never start, and late events of evicted rows ----
{
  const { teamCounts } = require('../src/renderer/view');
  const running = (s) => s.team.filter((a) => a.status === 'running').length;
  // Foreground subagent whose SubagentStop lands before its Agent call's PostToolUse.
  const finishedResultLate = (store, i) => {
    store.handle(ev('PreToolUse', call('k' + i, 'task ' + i)));
    store.handle(ev('SubagentStart', { agent_id: 'a' + i, agent_type: 'general-purpose' }));
    store.handle(ev('SubagentStop', { agent_id: 'a' + i, agent_type: 'general-purpose', last_assistant_message: 'ok' }));
  };
  const result = (i) => ev('PostToolUse', { ...call('k' + i, 'task ' + i), tool_response: { agentId: 'a' + i } });

  test('an Agent call denied in Huddle ends its row, and Stop reaches done', async () => {
    const store = new Store();
    store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
    store.handle(ev('PreToolUse', call('K1', 'Review the diff')));
    const held = store.handle(ev('PermissionRequest', call('K1', 'Review the diff')), 'wait');
    const [s] = store.snapshot();
    store.answer(s.pending[0].id, { type: 'deny' });
    await held.promise;
    assert.equal(running(s), 0);
    assert.equal(s.team[0].summary, 'Denied');
    // No SubagentStart, PostToolUse or SubagentStop ever comes.
    store.handle(ev('Stop', { last_assistant_message: 'ok, not reviewing' }));
    assert.equal(s.state, 'done');
  });

  test('an Agent call blocked in the editor (no further events) does not keep the session working', () => {
    const store = new Store();
    store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
    store.handle(ev('PreToolUse', call('K1', 'Review the diff')));
    store.handle(ev('Stop', { last_assistant_message: 'done' }));
    const [s] = store.snapshot();
    assert.equal(s.state, 'done');
    assert.equal(s.team[0].summary, 'Did not start');
    // Later turns are not held up by it either.
    for (let i = 0; i < 3; i++) {
      store.handle(ev('UserPromptSubmit', { prompt: 'next ' + i }));
      store.handle(ev('Stop', {}));
      assert.equal(s.state, 'done');
    }
  });

  test('an Agent call taken for unstarted at Stop comes back when its agent turns up late', () => {
    const store = new Store();
    store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
    store.handle(ev('PreToolUse', call('K1', 'Task')));
    store.handle(ev('Stop', {}));
    const [s] = store.snapshot();
    assert.equal(s.state, 'done');
    store.handle(ev('PostToolUse', { ...call('K1', 'Task'), tool_response: { agentId: 'A1' } }));
    assert.equal(s.team.length, 1);
    assert.equal(s.team[0].status, 'running');
    assert.equal(s.state, 'working');
    store.handle(ev('SubagentStop', { agent_id: 'A1', agent_type: 'general-purpose', last_assistant_message: 'ok' }));
    assert.equal(s.team[0].status, 'done');
    assert.equal(s.state, 'done');
  });

  test('a late result of an evicted finished agent does not bring it back as running', () => {
    const store = new Store();
    store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
    finishedResultLate(store, 0); // k0's result is still in flight
    for (let i = 1; i <= 40; i++) {
      finishedResultLate(store, i);
      store.handle(result(i));
    }
    const [s] = store.snapshot();
    assert.equal(s.teamGone, 1); // k0, the oldest finished, was dropped
    store.handle(result(0));
    store.handle(ev('Stop', { last_assistant_message: 'all done' }));
    assert.equal(s.team.length, 40);
    assert.deepEqual(teamCounts(s), { running: 0, done: 41 });
    assert.equal(s.state, 'done');
  });

  test('a late result of an evicted finished agent does not push a running one off a full list', () => {
    const store = new Store();
    store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
    finishedResultLate(store, 0);
    for (let i = 1; i <= 40; i++) {
      store.handle(ev('PreToolUse', call('k' + i, 'task ' + i)));
      store.handle(ev('SubagentStart', { agent_id: 'a' + i, agent_type: 'general-purpose' }));
    }
    const [s] = store.snapshot();
    store.handle(result(0));
    assert.ok(s.team.some((a) => a.id === 'a1'));
    assert.deepEqual(teamCounts(s), { running: 40, done: 1 });
  });

  test('a running agent dropped from a full list is still counted, and done once it stops', () => {
    const store = new Store();
    store.handle(ev('UserPromptSubmit', { prompt: 'go' }));
    for (let i = 0; i <= 40; i++) store.handle(ev('SubagentStart', { agent_id: 'W' + i, agent_type: 'general-purpose' }));
    const [s] = store.snapshot();
    assert.equal(s.team.length, 40);
    assert.deepEqual(teamCounts(s), { running: 41, done: 0 });
    store.handle(ev('Stop', {}));
    assert.equal(s.state, 'working');
    store.handle(ev('SubagentStop', { agent_id: 'W0', agent_type: 'general-purpose', last_assistant_message: 'ok' }));
    assert.equal(s.team.length, 40); // no new row for the dropped one
    assert.deepEqual(teamCounts(s), { running: 40, done: 1 });
    for (let i = 1; i <= 40; i++) store.handle(ev('SubagentStop', { agent_id: 'W' + i, agent_type: 'general-purpose', last_assistant_message: 'ok' }));
    assert.deepEqual(teamCounts(s), { running: 0, done: 41 });
    assert.equal(s.state, 'done');
  });
}
