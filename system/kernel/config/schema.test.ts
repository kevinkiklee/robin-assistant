import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelsSchema, policiesSchema } from './schema.ts';

test('policiesSchema: applies agent block defaults when absent', () => {
  const p = policiesSchema.parse({});
  assert.equal(p.agent.enabled, false); // opt-in: agentic runs cost real money
  assert.equal(p.agent.caps.agentic_on_demand_daily_usd, 50);
  assert.equal(p.agent.caps.agentic_autonomous_daily_usd, 25);
  assert.equal(p.agent.session.default_model, 'claude-sonnet-5-5');
  assert.equal(p.agent.session.default_max_turns, 30);
  assert.equal(p.agent.session.default_timeout_ms, 1_800_000);
  assert.equal(p.agent.session.default_max_budget_usd, 5);
  assert.equal(p.agent.write.file_checkpointing, true);
  assert.equal(p.agent.credit.notify_on_exhaustion, true);
  assert.equal(p.agent.bill_to_pool, true);
});

test('policiesSchema: merges partial agent overrides with defaults', () => {
  const p = policiesSchema.parse({
    agent: {
      enabled: true, // override the opt-in default off
      caps: { agentic_on_demand_daily_usd: 10 },
      session: { default_max_turns: 5 },
    },
  });
  assert.equal(p.agent.enabled, true);
  assert.equal(p.agent.caps.agentic_on_demand_daily_usd, 10);
  // Sibling default preserved within a partially-specified sub-object.
  assert.equal(p.agent.caps.agentic_autonomous_daily_usd, 25);
  assert.equal(p.agent.session.default_max_turns, 5);
  assert.equal(p.agent.session.default_model, 'claude-sonnet-5-5');
});

test('policiesSchema: still applies the other block defaults', () => {
  const p = policiesSchema.parse({});
  assert.equal(p.power.state, 'active');
  assert.equal(p.notifications.health, true);
});

test('policiesSchema: applies scouts block defaults when absent', () => {
  const p = policiesSchema.parse({});
  assert.equal(p.scouts.enabled, true); // master switch ON by default
  assert.equal(p.scouts.finance, true);
  assert.equal(p.scouts.health, true);
  assert.equal(p.scouts.travel, true);
  assert.equal(p.scouts.career, true);
  assert.equal(p.scouts.social, true);
});

test('policiesSchema: merges partial scouts overrides with defaults', () => {
  const p = policiesSchema.parse({ scouts: { health: false } });
  assert.equal(p.scouts.health, false);
  // Master switch and sibling domains keep their defaults.
  assert.equal(p.scouts.enabled, true);
  assert.equal(p.scouts.finance, true);
});

test('policiesSchema: memory.structuredSources defaults when absent', () => {
  const p = policiesSchema.parse({});
  assert.deepEqual(p.memory.structuredSources, ['weather', 'finance_quote']);
});

test('policiesSchema: memory.structuredSources can be overridden', () => {
  const p = policiesSchema.parse({ memory: { structuredSources: ['tides'] } });
  assert.deepEqual(p.memory.structuredSources, ['tides']);
  const empty = policiesSchema.parse({ memory: {} });
  assert.deepEqual(empty.memory.structuredSources, ['weather', 'finance_quote']);
});

test('policiesSchema: defaults alerts.staleness to {} when the block is absent', () => {
  // Existing policies.yaml files have no `alerts` key — they must still parse,
  // with an empty staleness map (no per-integration overrides).
  const p = policiesSchema.parse({});
  assert.deepEqual(p.alerts.staleness, {});
});

test('policiesSchema: keeps per-integration staleness overrides', () => {
  const p = policiesSchema.parse({
    alerts: {
      staleness: {
        acme_sync: { exempt: true },
        tracker: { warn_multiplier: 5, critical_multiplier: 20 },
      },
    },
  });
  assert.equal(p.alerts.staleness.acme_sync.exempt, true);
  assert.equal(p.alerts.staleness.tracker.warn_multiplier, 5);
  assert.equal(p.alerts.staleness.tracker.critical_multiplier, 20);
});

test('modelsSchema: a role accepts an optional SDK effort (primary + fallback), rejects junk', () => {
  const m = modelsSchema.parse({
    roles: {
      classify: {
        provider: 'claude-agent',
        model: 'claude-sonnet-4-6',
        effort: 'low',
        fallback: { provider: 'claude-agent', model: 'claude-opus-4-8', effort: 'low' },
      },
      reasoning: { provider: 'claude-agent', model: 'claude-sonnet-4-6' },
    },
  });
  assert.equal(m.roles.classify?.effort, 'low');
  assert.equal(m.roles.classify?.fallback?.effort, 'low');
  assert.equal(m.roles.reasoning?.effort, undefined, 'unset stays unset (SDK default)');
  assert.throws(() =>
    modelsSchema.parse({ roles: { classify: { provider: 'claude-agent', effort: 'turbo' } } }),
  );
});

test('policiesSchema: agent.account_rotation defaults to auto, accepts manual, rejects others', () => {
  assert.equal(policiesSchema.parse({}).agent.account_rotation, 'auto');
  assert.equal(
    policiesSchema.parse({ agent: { account_rotation: 'manual' } }).agent.account_rotation,
    'manual',
  );
  assert.throws(() => policiesSchema.parse({ agent: { account_rotation: 'sometimes' } }));
});

test('policiesSchema: followups and checkIn defaults parse from {}', () => {
  const p = policiesSchema.parse({});
  assert.deepEqual(p.followups, { enabled: true, expiryDays: 14, briefSlots: 3 });
  assert.deepEqual(p.checkIn, {
    enabled: true,
    mode: 'log',
    maxSendsPerDay: 2,
    minGapHours: 3,
  });
  assert.equal(policiesSchema.parse({ checkIn: { mode: 'send' } }).checkIn.mode, 'send');
  assert.throws(() => policiesSchema.parse({ checkIn: { mode: 'loud' } }));
});

test('policiesSchema: recommendations attention-feedback defaults parse from {}', () => {
  const r = policiesSchema.parse({}).recommendations;
  assert.equal(r.attentionFeedback, true);
  assert.equal(r.feedbackMinResolved, 20);
  assert.equal(r.feedbackLowRatio, 0.5);
});

test('policiesSchema: actions defaults parse from {} (inert)', () => {
  assert.deepEqual(policiesSchema.parse({}).actions, {
    enabled: false,
    approvalTtlHours: 24,
    notifyOnApproval: true,
  });
});

test('policiesSchema: partial actions block keeps other defaults', () => {
  const a = policiesSchema.parse({ actions: { enabled: true } }).actions;
  assert.equal(a.enabled, true);
  assert.equal(a.approvalTtlHours, 24);
  assert.equal(a.notifyOnApproval, true);
});

test('policiesSchema: actions.approvalTtlHours must be in (0, 168]', () => {
  assert.throws(() => policiesSchema.parse({ actions: { approvalTtlHours: 0 } }));
  assert.throws(() => policiesSchema.parse({ actions: { approvalTtlHours: 500 } }));
  assert.equal(
    policiesSchema.parse({ actions: { approvalTtlHours: 168 } }).actions.approvalTtlHours,
    168,
  );
});

test('policiesSchema: recall defaults preferLocal=false and accepts overrides', () => {
  const defaults = policiesSchema.parse({});
  assert.deepEqual(defaults.recall, { preferLocal: false });

  const prefer = policiesSchema.parse({ recall: { preferLocal: true } });
  assert.equal(prefer.recall.preferLocal, true);
  assert.equal(prefer.recall.autoPreferLocal, undefined);

  const auto = policiesSchema.parse({ recall: { preferLocal: true, autoPreferLocal: false } });
  assert.deepEqual(auto.recall, { preferLocal: true, autoPreferLocal: false });

  assert.throws(() => policiesSchema.parse({ recall: { preferLocal: 'yes' } }));
});

test('modelsSchema: accepts positive integer embedNumCtx and rejects invalid values', () => {
  const m = modelsSchema.parse({
    roles: {
      'embed-local': { provider: 'ollama', model: 'qwen3-embedding:0.6b', embedNumCtx: 2048 },
    },
  });
  assert.equal(m.roles['embed-local']?.embedNumCtx, 2048);
  assert.throws(() =>
    modelsSchema.parse({ roles: { 'embed-local': { provider: 'ollama', embedNumCtx: 0 } } }),
  );
  assert.throws(() =>
    modelsSchema.parse({ roles: { 'embed-local': { provider: 'ollama', embedNumCtx: 1.5 } } }),
  );
});
