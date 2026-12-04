import test from 'node:test';
import assert from 'node:assert/strict';
import { STANDING_DUTIES } from '../src/organization/workforce/duties.ts';
import { resolveDuties, validateCustomDuty, validateOverride, DutyConfigError, saveCustomDuty, InMemoryDutyConfigStore } from '../src/organization/workforce/duty-config.ts';
import { extractHandoffs, queueHandoff, processHandoffs, InMemoryHandoffStore, HandoffError, colleagueList, isFounderClarificationRequest, resumeFounderHandoff, resumeFounderTaskRoom, type HandoffDeps } from '../src/organization/workforce/handoffs.ts';
import { buildDutyPrompt, runDuty, type DutyDeps } from '../src/organization/workforce/duty-runner.ts';
import { InMemoryDutyStore } from '../src/organization/workforce/duty-store.ts';
import { EMPLOYEE_NUMBERS, getEmployeeProfiles } from '../src/organization/workforce/profiles.ts';
import { deterministicBriefing } from '../src/organization/workforce/briefing.ts';
import { localTime } from '../src/organization/workforce/schedule.ts';
import { STANDARD_WRITE_TOOLS } from '../src/organization/write-guard.ts';
import { registerAllTools } from '../src/tools/registry.ts';

const at = (iso: string) => new Date(iso);
const duty = (id: string) => resolveDuties([], []).find((d) => d.id === id)!;

test('employee numbers are frozen, unique and complete', () => {
  const numbers = Object.values(EMPLOYEE_NUMBERS);
  assert.equal(new Set(numbers).size, numbers.length);
  for (const n of numbers) assert.match(n, /^TT-\d{3}$/);
  assert.equal(EMPLOYEE_NUMBERS.orchestrator, 'TT-001');
  assert.equal(EMPLOYEE_NUMBERS.outreach, 'TT-002');
  assert.equal(EMPLOYEE_NUMBERS.governance, 'TT-019');
  assert.equal(getEmployeeProfiles().length, numbers.length);
  assert.ok(!numbers.includes('TT-000')); // reserved for the Founder
});

test('handoff parsing keeps valid requests, drops bad ones, strips the block', () => {
  const body = `Pipeline looks thin.\n\nHANDOFFS:\n- to: marketing | task: Prepare a one-page overview of our web services for lodge owners\n- to: marketing | task: Prepare a one-page overview of our web services for lodge owners\n- to: nobody | task: Do something that does not exist at all\n- to: outreach | task: Ping the pipeline again for me please\n- to: orchestrator | task: Tell the CEO something quite important\n- to: finance | task: short\n- to: security | task: Check whether the lodge domains look legitimate before outreach\n- to: legal | task: Review wording of our outreach for compliance concerns`;
  const r = extractHandoffs(body, 'outreach');
  assert.equal(r.body, 'Pipeline looks thin.');
  assert.deepEqual(r.handoffs.map((h) => h.toAgent), ['marketing', 'security']); // dupes, self, CEO, unknown, too short dropped; capped at 2
  assert.equal(extractHandoffs('No block here', 'outreach').handoffs.length, 0);
  assert.ok(!colleagueList('outreach').includes('outreach ('));
});

test('duty prompts introduce the employee and allow handoffs, but not for the CEO briefing', () => {
  const lt = localTime(at('2026-11-09T07:00:00Z'));
  const sales = buildDutyPrompt(duty('sales-pipeline-review'), lt, { employeeNumber: 'TT-002', title: 'Head of Sales' });
  assert.match(sales, /You are employee TT-002, Head of Sales/); assert.match(sales, /Do not sign/); assert.match(sales, /HANDOFFS:/); assert.match(sales, /never claim a message was sent/i);
  assert.doesNotMatch(buildDutyPrompt(duty('ceo-daily-briefing'), localTime(at('2026-11-09T14:45:00Z'))), /HANDOFFS:/);
});

function dutyDeps(answer: string, nowIso = '2026-11-09T07:00:00Z', list = resolveDuties([], [])) {
  const queued: any[] = []; const reports: any[] = [];
  const deps: DutyDeps = {
    store: new InMemoryDutyStore(), now: () => at(nowIso), duties: async () => list,
    employee: async () => ({ employeeNumber: 'TT-002', title: 'Head of Sales' }), sign: async () => ({ block: '— TT-002\n  ✍ TEST' }), actions: { run: async () => '' }, handoffs: { queue: async (i) => { queued.push(i); } },
    unavailableReason: async () => null, buildContext: async () => ({}), ask: async () => answer,
    tasks: { begin: async () => ({ taskId: 't1', tracking: 'unavailable' }), advance: async () => {}, fail: async () => {} },
    approvals: { create: async () => {} }, reports: { save: async (r) => { reports.push(r); } },
  };
  return { deps, queued, reports };
}

test('a duty that asks a colleague for help queues the handoff and keeps the summary clean', async () => {
  const { deps, queued } = dutyDeps('Two warm leads.\nHANDOFFS:\n- to: marketing | task: Prepare a one-page overview of web services for lodge owners');
  const out = await runDuty(deps, duty('task-board-hygiene'));
  assert.equal(out.handoffs, 1);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].toAgent, 'marketing');
  assert.equal(queued[0].contextSummary, 'Two warm leads.');
  assert.equal(queued[0].fromRoleId, 'director-operations-administration');
  const ceo = dutyDeps('Briefing.\nHANDOFFS:\n- to: finance | task: This must be ignored for reports entirely', '2026-11-09T14:45:00Z');
  await runDuty(ceo.deps, duty('ceo-daily-briefing'));
  assert.equal(ceo.queued.length, 0);
});

test('a duty the Founder switched off does not run; Run now still can', async () => {
  const list = resolveDuties([{ duty_id: 'task-board-hygiene', enabled: false, time: null, job: null, deliverable: null }], []);
  const { deps } = dutyDeps('ok', '2026-11-09T07:00:00Z', list);
  const off = list.find((d) => d.id === 'task-board-hygiene')!;
  assert.equal((await runDuty(deps, off)).status, 'not_due');
  assert.equal((await runDuty(deps, off, { force: true })).status, 'completed');
});

function handoffDeps(over: Partial<HandoffDeps> = {}) {
  const store = new InMemoryHandoffStore(); const asked: string[] = [];
  const deps: HandoffDeps = {
    store, now: () => at('2026-11-09T07:00:00Z'), agentUnavailableReason: async () => null,
    senderLabel: async (r) => (r === 'founder' ? 'The Founder' : r), recipientLabel: async () => 'employee TT-005, Head of Marketing', actions: { run: async () => '' }, sign: async () => ({ block: '— TT-005\n  ✍ TEST-SIG' }),
    buildContext: async () => ({}), askAgent: async (agent, prompt) => { asked.push(prompt); return agent === 'orchestrator' ? 'DECISION: ACCEPT\nThe deliverable meets the request.' : 'SELF_REVIEW: PASS\nHere is the overview.'; },
    tasks: { begin: async () => ({ taskId: 't' }), advance: async () => {}, fail: async () => {} }, ...over,
  };
  return { deps, store, asked };
}

test('discovery queue reports are accepted by a deterministic evidence check, not a false CEO missing-deliverable escalation', async () => {
  let orchestratorCalled = false;
  let researchPrompt = '';
  const contextSummary = JSON.stringify({
    source: 'public.lead_discovery_queue',
    prospect: {
      id: 'queue-record-123',
      organisation_name: 'Malawi Lake Services',
      service_fit: ['Software Development', 'Digital Product Development', 'Web Development'],
      public_email: null,
      public_phone: null,
      source_urls: ['https://transport.gov.mw/index.php/component/content/', 'https://mwnation.com/example/'],
      verification_status: 'verified',
    },
  });
  const report = [
    'SELF_REVIEW: PASS',
    '**Organisation Name:** Malawi Lake Services',
    '**Queue Record ID:** queue-record-123',
    '**Service-Fit Evidence:** The supplied record supports Software Development and Web Development opportunities.',
    '**Source URLs:** https://transport.gov.mw/index.php/component/content/',
    '**Public Organisational Contact Evidence:** None. No public organisational email or phone is supplied in the record.',
    '**Verification Gaps:** No public organisational contact is verified; confirm an official contact before qualification.',
    '**Recommendation:** INVESTIGATE',
  ].join('\n');
  const { deps, store } = handoffDeps({
    askAgent: async (agent, prompt) => {
      if (agent === 'orchestrator') { orchestratorCalled = true; return 'DECISION: FOUNDER_INPUT_REQUIRED\nThe deliverable was not supplied.'; }
      researchPrompt = prompt;
      return report;
    },
  });
  await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'research',
    sourceDutyId: 'lead-discovery-queue-watcher',
    request: 'Review this existing discovery queue record and provide the required evidence-backed recommendation.',
    contextSummary,
  });
  const out = await processHandoffs(deps);
  assert.equal(orchestratorCalled, false);
  assert.match(researchPrompt, /MANDATORY DISCOVERY QUEUE REPORT FORMAT/);
  assert.match(researchPrompt, /Recommendation: QUALIFY \| INVESTIGATE \| REJECT/);
  assert.equal(out[0].status, 'completed');
  assert.equal(store.rows[0].status, 'completed');
});

test('discovery queue QUALIFY requires a verified public WhatsApp phone number', async () => {
  const contextSummary = JSON.stringify({
    prospect: {
      id: 'queue-record-789',
      organisation_name: 'Example Malawi Limited',
      service_fit: ['Web Development'],
      public_email: 'info@example.mw',
      public_phone: null,
      source_urls: ['https://example.mw/'],
      verification_status: 'verified',
    },
  });
  const report = [
    'SELF_REVIEW: PASS',
    '**Organisation Name:** Example Malawi Limited',
    '**Queue Record ID:** queue-record-789',
    '**Service-Fit Evidence:** Web Development fits the organisation’s public-facing service information.',
    '**Source URLs:** https://example.mw/',
    '**Public Organisational Contact Evidence:** info@example.mw',
    '**Verification Gaps:** No public WhatsApp phone number is supplied, so WhatsApp-first outreach cannot proceed.',
    '**Recommendation:** QUALIFY',
  ].join('\n');
  const { deps, store } = handoffDeps({ askAgent: async () => report });
  await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'research',
    sourceDutyId: 'lead-discovery-queue-research-review',
    request: 'Review this existing discovery queue record and provide the required evidence-backed recommendation.',
    contextSummary,
  });
  const out = await processHandoffs(deps);
  assert.equal(out[0].status, 'retry');
  assert.match(store.rows[0].error ?? '', /public WhatsApp phone number/i);
});

test('discovery queue reports with missing required evidence are returned for revision, not escalated as missing Founder input', async () => {
  let orchestratorCalled = false;
  const contextSummary = JSON.stringify({
    prospect: {
      id: 'queue-record-456',
      organisation_name: 'Example Malawi Limited',
      service_fit: ['Web Development'],
      public_email: 'info@example.mw',
      public_phone: null,
      source_urls: ['https://example.mw/'],
      verification_status: 'verified',
    },
  });
  const { deps, store } = handoffDeps({
    askAgent: async (agent) => {
      if (agent === 'orchestrator') { orchestratorCalled = true; return 'DECISION: ACCEPT\nLooks good.'; }
      return 'SELF_REVIEW: PASS\nOrganisation: Example Malawi Limited. Recommendation: QUALIFY.';
    },
  });
  await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'research',
    sourceDutyId: 'lead-discovery-queue-research-review',
    request: 'Review this existing discovery queue record and provide the required evidence-backed recommendation.',
    contextSummary,
  });
  const out = await processHandoffs(deps);
  assert.equal(orchestratorCalled, false);
  assert.equal(out[0].status, 'retry');
  assert.match(store.rows[0].error ?? '', /service-fit evidence|record ID/i);
});

test('InMemory handoff store returns pending discovery Founder reviews beyond the generic recent window', async () => {
  const store = new InMemoryHandoffStore();
  for (let index = 0; index < 125; index++) {
    const handoff = await queueHandoff(store, {
      fromRoleId: 'ceo',
      toAgent: 'research',
      sourceDutyId: 'lead-discovery-queue-watcher',
      request: `Review pending discovery record number ${index}.`,
      now: at('2026-11-09T06:00:00.000Z'),
    });
    await store.update(handoff.id, {
      status: 'awaiting_founder',
      error: 'DECISION: FOUNDER_INPUT_REQUIRED — No employee deliverable was provided.',
      result: 'Stored report awaiting deterministic review.',
    });
  }
  const pending = await store.awaitingFounderDiscoverySince('2026-11-09T00:00:00.000Z', 250);
  assert.equal(pending.length, 125);
  assert.ok(pending.every((row) => row.status === 'awaiting_founder' && row.source_duty_id === 'lead-discovery-queue-watcher'));
});

test('reconciles false Founder escalations when the stored discovery report passes deterministic review', async () => {
  const taskTransitions: string[] = [];
  const { deps, store } = handoffDeps({
    tasks: {
      begin: async () => ({ taskId: 'unused-task' }),
      advance: async (_taskId, updates) => { taskTransitions.push(...updates.map((item) => item.status)); },
      fail: async () => {},
      getStatus: async () => 'awaiting_founder',
    },
  });
  const contextSummary = JSON.stringify({
    source: 'public.lead_discovery_queue',
    prospect: {
      id: 'queue-record-123',
      organisation_name: 'Example Malawi',
      service_fit: ['Web Development'],
      source_urls: ['https://example.mw/about'],
      public_email: 'info@example.mw',
      public_phone: null,
      verification_status: 'partially_verified',
    },
  });
  const report = [
    'Organisation Name: Example Malawi',
    'Queue Record ID: queue-record-123',
    'Service-Fit Evidence: Web Development is supported by the supplied organisation profile.',
    'Source URLs: https://example.mw/about',
    'Public Organisational Contact Evidence: info@example.mw',
    'Verification Gaps: A public WhatsApp phone number was not supplied.',
    'Recommendation: INVESTIGATE',
  ].join('\n');
  const handoff = await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'research',
    sourceDutyId: 'lead-discovery-queue-watcher',
    request: 'Review this discovery queue record.',
    contextSummary,
  });
  await store.update(handoff.id, {
    status: 'awaiting_founder',
    task_id: 'task-false-founder-escalation',
    result: report,
    error: 'DECISION: FOUNDER_INPUT_REQUIRED\nNo employee deliverable was provided for review.',
    completed_at: null,
  });
  const outcomes = await processHandoffs(deps);
  assert.equal(store.rows.find((row) => row.id === handoff.id)?.status, 'completed');
  assert.equal(store.rows.find((row) => row.id === handoff.id)?.error, null);
  assert.deepEqual(taskTransitions, ['ceo_analyzing', 'delegated', 'executing', 'department_review', 'returned_to_ceo', 'completed']);
  assert.equal(outcomes.find((row) => row.handoffId === handoff.id)?.status, 'completed');
});

test('quota-paused expired Research handoffs fail safely instead of escalating to Founder', async () => {
  const taskTransitions: string[] = [];
  const { deps, store } = handoffDeps({
    tasks: {
      begin: async () => ({ taskId: 'unused-task' }),
      advance: async (_taskId, updates) => { taskTransitions.push(updates[0].status); },
      fail: async () => {},
    },
  });
  const quotaFailure = await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'research',
    request: 'Research request that exhausted the daily free quota.',
    now: at('2026-11-09T06:45:00.000Z'),
  });
  await store.update(quotaFailure.id, {
    status: 'failed',
    error: 'HTTP 429: free-models-per-day quota exceeded',
    completed_at: '2026-11-09T06:50:00.000Z',
  });
  const stale = await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'research',
    request: 'Research handoff whose worker lease expired during quota cooldown.',
    now: at('2026-11-09T05:00:00.000Z'),
  });
  await store.update(stale.id, { task_id: 'stale-research-task' });
  await store.claim(stale.id, '2026-11-09T05:10:00.000Z');
  await store.heartbeat(stale.id, '2026-11-09T05:10:00.000Z');
  const outcomes = await processHandoffs(deps);
  assert.equal(store.rows.find((row) => row.id === stale.id)?.status, 'failed');
  assert.match(store.rows.find((row) => row.id === stale.id)?.error ?? '', /free-models-per-day/i);
  assert.ok(taskTransitions.includes('failed'));
  assert.ok(!taskTransitions.includes('awaiting_founder'));
  assert.equal(outcomes.find((row) => row.handoffId === stale.id)?.status, 'waiting');
});

test('preserves queued Research handoffs when the daily free-model quota is exhausted', async () => {
  const { deps, store } = handoffDeps({
    askAgent: async (agent) => agent === 'orchestrator'
      ? 'DECISION: ACCEPT\nThe deliverable meets the request.'
      : 'SELF_REVIEW: PASS\nHere is the overview.',
  });
  const failed = await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'research',
    request: 'Previous Research request that exhausted the provider daily free quota.',
  });
  await store.update(failed.id, {
    status: 'failed',
    error: 'HTTP 429: free-models-per-day quota exceeded',
    created_at: '2026-11-09T06:00:00.000Z',
    completed_at: '2026-11-09T06:00:00.000Z',
  });
  const queuedResearch = await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'research',
    request: 'Research the next prospect from the verified discovery queue.',
  });
  const queuedOutreach = await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'outreach',
    request: 'Prepare a routine internal outreach strategy report for the team.',
  });
  const outcomes = await processHandoffs(deps);
  assert.equal(store.rows.find((row) => row.id === queuedResearch.id)?.status, 'queued');
  assert.equal(store.rows.find((row) => row.id === queuedOutreach.id)?.status, 'completed');
  assert.equal(outcomes.find((row) => row.handoffId === queuedResearch.id)?.status, 'waiting');
  assert.equal(outcomes.find((row) => row.handoffId === queuedOutreach.id)?.status, 'completed');
});

test('the Founder assigns work and the employee completes it', async () => {
  const { deps, store, asked } = handoffDeps();
  const h = await queueHandoff(store, { fromRoleId: 'founder', toAgent: 'marketing', request: 'Draft a one-page overview of our web services' });
  assert.equal(h.to_role_id, 'director-marketing-brand');
  const out = await processHandoffs(deps);
  assert.equal(out[0].status, 'completed');
  assert.equal(store.rows[0].status, 'completed');
  assert.equal(store.rows[0].result, 'Here is the overview.\n\n— TT-005\n  ✍ TEST-SIG');
  assert.match(asked[0], /The Founder has assigned this work to your room/); assert.match(asked[0], /Do not hand work on/);
  assert.equal((await processHandoffs(deps)).length, 0); // nothing left in the inbox
});

test('employee self-review runs before independent CEO acceptance, and actions wait until acceptance', async () => {
  const events: string[] = [];
  const { deps, store } = handoffDeps({
    askAgent: async (agent, prompt) => {
      events.push(agent);
      if (agent === 'orchestrator') return 'DECISION: ACCEPT\\nThe deliverable and proposed notification are acceptable.';
      return 'SELF_REVIEW: PASS\nThe requested overview is complete.\n\nACTIONS:\n{"type":"notify_founder","text":"The approved internal overview is ready."}';
    },
    actions: { run: async () => { events.push('action'); return 'Actions:\n✔ notify_founder: Message to the Founder queued.'; } },
  });
  await queueHandoff(store, { fromRoleId: 'founder', toAgent: 'marketing', request: 'Draft a one-page overview of our web services' });
  const out = await processHandoffs(deps);
  assert.equal(out[0].status, 'completed');
  assert.deepEqual(events, ['marketing', 'orchestrator', 'action']);
  assert.ok(store.roomEvents.some((event) => event.event_type === 'ceo_approved_actions_executed'));
});

test('an employee deliverable without a passing self-review cannot reach CEO approval or execute actions', async () => {
  let ceoCalled = false;
  let actionCalled = false;
  const { deps, store } = handoffDeps({
    askAgent: async (agent) => {
      if (agent === 'orchestrator') { ceoCalled = true; return 'DECISION: ACCEPT\\nAccept.'; }
      return 'Here is an overview without a self-review marker.';
    },
    actions: { run: async () => { actionCalled = true; return 'Actions:\n✔ notify_founder: queued.'; } },
  });
  await queueHandoff(store, { fromRoleId: 'founder', toAgent: 'marketing', request: 'Draft a one-page overview of our web services' });
  const out = await processHandoffs(deps);
  assert.equal(out[0].status, 'retry');
  assert.equal(ceoCalled, false);
  assert.equal(actionCalled, false);
  assert.match(store.rows[0].error ?? '', /SELF_REVIEW: PASS/);
});

test('approved-prospect first-contact handoffs wait for explicit Founder message approval', async () => {
  const prompts: string[] = [];
  const { deps, store } = handoffDeps({
    askAgent: async (agent, prompt) => {
      prompts.push(`${agent}: ${prompt}`);
      if (agent === 'orchestrator') return `DECISION: ACCEPT\nThe verified WhatsApp action was queued.`;
      return `Prepared a personalised introduction.\n\nACTIONS:\n{"type":"whatsapp","to":"+265888123456","purpose":"outreach","text":"Hello AgriTrust team."}`;
    },
    actions: { run: async () => 'Actions:\n✔ whatsapp: message is awaiting Founder approval.' },
  });
  await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'outreach',
    sourceDutyId: 'approved-prospect-first-contact',
    request: 'Founder-approved first contact for AgriTrust',
    contextSummary: JSON.stringify({ prospect: { organisation_name: 'AgriTrust', service_fit: ['web_development'], first_contact_message: 'Hello AgriTrust team, Tambala Technologies supports businesses with web development and digital solutions. I came across your organisation while researching companies in Malawi and wanted to ask whether you are currently considering any website improvements or digital tools to support your work?' }, crm_lead: { phone: '+265888123456' } }),
  });
  const out = await processHandoffs(deps);
  assert.equal(out[0].status, 'waiting');
  assert.equal(store.rows[0].status, 'awaiting_founder');
  assert.equal(prompts.length, 0, 'approved first-contact is assembled deterministically from the verified prospect record');
  assert.match(store.rows[0].result ?? '', /awaiting Founder approval/);
});

test('approved first-contact handoffs convert legacy WhatsApp action shape and wait for approval', async () => {
  const prompts: string[] = [];
  const contextSummary = JSON.stringify({
    prospect: { organisation_name: 'AgriTrust', service_fit: ['web_development'], first_contact_message: 'Hello AgriTrust team, Tambala Technologies supports businesses with web development and digital solutions. I came across your organisation while researching companies in Malawi and wanted to ask whether you are currently considering any website improvements or digital tools to support your work?' },
    crm_lead: { phone: '+265 994 136 898', business_name: 'AgriTrust' },
  });
  const { deps, store } = handoffDeps({
    askAgent: async (agent, prompt) => {
      prompts.push(`${agent}: ${prompt}`);
      if (agent === 'orchestrator') return `DECISION: ACCEPT\nThe WhatsApp action was queued.`;
      return `**WhatsApp Outreach Action**\n\n\`\`\`json\n{\"action\":\"whatsapp\",\"purpose\":\"outreach\",\"destination\":\"+265 994 136 898\",\"message\":\"Hello AgriTrust team.\"}\n\`\`\`\n\nWhat I did: prepared the message.`;
    },
    actions: { run: async () => 'Actions:\n✔ whatsapp: message is awaiting Founder approval.' },
  });
  await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'outreach',
    sourceDutyId: 'approved-prospect-first-contact',
    request: 'Founder-approved first contact for AgriTrust',
    contextSummary,
  });
  const out = await processHandoffs(deps);
  assert.equal(out[0].status, 'waiting');
  assert.equal(store.rows[0].status, 'awaiting_founder');
  assert.equal(prompts.length, 0, 'legacy model action text is not needed when the verified prospect record supplies the message inputs');
  assert.match(store.rows[0].result ?? '', /awaiting Founder approval/);
});

test('approved first-contact handoffs cannot complete on a draft without an action', async () => {
  const { deps, store } = handoffDeps({
    askAgent: async (agent) => agent === 'orchestrator'
      ? 'DECISION: ACCEPT\nThe draft looks good.'
      : 'Here is a draft for AgriTrust. No message has been sent.',
    actions: { run: async () => 'This should not be called.' },
  });
  await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'outreach',
    sourceDutyId: 'approved-prospect-first-contact',
    request: 'Founder-approved first contact for AgriTrust',
    contextSummary: JSON.stringify({ prospect: { organisation_name: 'AgriTrust' }, crm_lead: { phone: '+265 994 136 898' } }),
  });
  const out = await processHandoffs(deps);
  assert.equal(out[0].status, 'retry');
  assert.match(store.rows[0].error ?? '', /no safe message or supported service fit/i);
});

test('approved first contacts resume WhatsApp-registration clarifications without resuming other Founder approvals', async () => {
  const prompts: string[] = [];
  const { deps, store } = handoffDeps({
    askAgent: async (agent, prompt) => {
      prompts.push(`${agent}: ${prompt}`);
      if (agent === 'orchestrator') return `DECISION: ACCEPT\nThe WhatsApp action was queued.`;
      return `ACTIONS:\n{"type":"whatsapp","to":"+265888123456","purpose":"outreach","text":"Hello AgriTrust team."}`;
    },
    actions: { run: async () => 'Actions:\n✔ whatsapp: message is awaiting Founder approval.' },
  });
  const first = await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'outreach',
    sourceDutyId: 'approved-prospect-first-contact',
    request: 'Founder-approved first contact for AgriTrust',
    contextSummary: JSON.stringify({ prospect: { organisation_name: 'AgriTrust', service_fit: ['web_development'], first_contact_message: 'Hello AgriTrust team, Tambala Technologies supports businesses with web development and digital solutions. I came across your organisation while researching companies in Malawi and wanted to ask whether you are currently considering any website improvements or digital tools to support your work?' }, crm_lead: { phone: '+265888123456' } }),
  });
  await store.update(first.id, {
    status: 'awaiting_founder',
    result: 'Clarification Required: Is +265888123456 WhatsApp‑registered?',
    error: 'Awaiting Founder clarification.',
  });
  const other = await queueHandoff(store, {
    fromRoleId: 'ceo',
    toAgent: 'marketing',
    sourceDutyId: 'weekly-marketing-focus',
    request: 'Founder approval is required for this separate customer-facing work.',
  });
  await store.update(other.id, {
    status: 'awaiting_founder',
    result: 'Clarification Required: Is the customer message approved?',
    error: 'Awaiting Founder clarification.',
  });
  const out = await processHandoffs(deps);
  assert.equal(out[0].status, 'waiting');
  assert.equal(store.rows.find((row) => row.id === first.id)?.status, 'awaiting_founder');
  assert.equal(prompts.length, 0, 'resumed first-contact uses the same deterministic outbox path');
  assert.equal(store.rows.find((row) => row.id === other.id)?.status, 'awaiting_founder');
});

test('task rooms pause on clarification and retain their history instead of completing', async () => {
  assert.equal(isFounderClarificationRequest('Clarification Required — do you mean Malabi Exclusive Lodges or the dessert?'), true);
  assert.equal(isFounderClarificationRequest('The lodge is in Lilongwe. Would you like a summary?'), false);
  const { deps, store } = handoffDeps({ askAgent: async () => '## Clarification Required\\nDo you mean Malabi Exclusive Lodges in Lilongwe or the dessert?' });
  const h = await queueHandoff(store, { fromRoleId: 'founder', toAgent: 'research', request: 'Research Malabi and verify the correct entity' });
  assert.ok(h.room_id);
  const out = await processHandoffs(deps);
  assert.equal(out[0].status, 'waiting');
  assert.equal(store.rows[0].status, 'awaiting_founder');
  assert.equal(store.rooms[0].status, 'awaiting_founder');
  assert.equal(store.rooms[0].closed_at, null);
  assert.ok(store.roomEvents.some((event) => event.event_type === 'clarification_requested'));
  assert.equal((await processHandoffs(deps)).length, 0);
});
test('Founder clarification reopens the same room and resumes its original task', async () => {
  let answer = 'Clarification Required: which Malabi do you mean?';
  let starts = 0;
  const { deps, store } = handoffDeps({
    askAgent: async (agent) => agent === 'orchestrator' ? 'DECISION: ACCEPT\nThe deliverable meets the request.' : answer.includes('Clarification Required') ? answer : `SELF_REVIEW: PASS\n${answer}`,
    tasks: { begin: async () => { starts += 1; return { taskId: 'same-task' }; }, advance: async () => {}, fail: async () => {} },
  });
  const handoff = await queueHandoff(store, { fromRoleId: 'founder', toAgent: 'research', request: 'Research Malabi and verify the correct entity' });
  await processHandoffs(deps);
  const roomId = store.rows[0].room_id;
  await resumeFounderHandoff(store, handoff.id, 'I mean Malabi Exclusive Lodges in Lilongwe.');
  answer = 'Verified findings and source links are ready.';
  await processHandoffs(deps);
  assert.equal(starts, 1);
  assert.equal(store.rows[0].status, 'completed');
  assert.equal(store.rows[0].room_id, roomId);
  assert.equal(store.rows[0].task_id, 'same-task');
  assert.equal(store.rooms[0].status, 'archived');
  assert.ok(store.roomEvents.some((event) => event.event_type === 'founder_clarification_received'));
});

test('Founder room reply resolves the room id rather than confusing it with the handoff id', async () => {
  const store = new InMemoryHandoffStore();
  const handoff = await queueHandoff(store, { fromRoleId: 'founder', toAgent: 'research', request: 'Research Malabi and verify the correct entity' });
  await store.update(handoff.id, { status: 'awaiting_founder' });
  await store.updateRoom(handoff.room_id!, { status: 'awaiting_founder' });
  assert.notEqual(handoff.id, handoff.room_id);
  const resumed = await resumeFounderTaskRoom(store, handoff.room_id!, 'I mean Malabi Exclusive Lodges in Lilongwe.');
  assert.equal(resumed.id, handoff.id);
  assert.equal(resumed.status, 'queued');
  assert.equal(store.rooms[0].status, 'active');
  assert.ok(store.roomEvents.some((event) => event.event_type === 'founder_clarification_received'));
});

test('an unavailable colleague leaves the work waiting without rewriting it every tick', async () => {
  const { deps, store } = handoffDeps({ agentUnavailableReason: async () => 'Role is not active.' });
  await queueHandoff(store, { fromRoleId: 'founder', toAgent: 'marketing', request: 'Draft a one-page overview of our web services' });
  assert.equal((await processHandoffs(deps))[0].status, 'waiting');
  assert.equal(store.rows[0].status, 'queued'); assert.match(store.rows[0].error!, /Waiting/);
  assert.equal((await processHandoffs(deps))[0].status, 'waiting');
});

test('failed handoffs retry five total attempts and keep the room open until the final failure', async () => {
  const { deps, store } = handoffDeps({ askAgent: async () => { throw new Error('model down'); } });
  await queueHandoff(store, { fromRoleId: 'founder', toAgent: 'marketing', request: 'Draft a one-page overview of our web services' });
  const statuses: string[] = [];
  for (let i = 0; i < 5; i += 1) for (const o of await processHandoffs(deps)) statuses.push(o.status);
  assert.deepEqual(statuses, ['retry', 'retry', 'retry', 'retry', 'failed']);
  assert.equal(store.rows[0].attempts, 5);
  assert.equal(store.rows[0].status, 'failed');
  assert.equal(store.rooms[0].status, 'failed');
  assert.ok(store.rooms[0].closed_at);
  assert.equal(store.roomEvents.filter((event) => event.event_type === 'room_retry_scheduled').length, 4);
  assert.equal(store.roomEvents.filter((event) => event.event_type === 'room_failed').length, 1);
});

test('handoff requests are validated and cannot target the CEO', async () => {
  const store = new InMemoryHandoffStore();
  await assert.rejects(queueHandoff(store, { fromRoleId: 'founder', toAgent: 'orchestrator', request: 'Do the thing please now' }), HandoffError);
  await assert.rejects(queueHandoff(store, { fromRoleId: 'founder', toAgent: 'marketing', request: 'hi' }), HandoffError);
  await assert.rejects(queueHandoff(store, { fromRoleId: 'founder', toAgent: 'nope' as never, request: 'Do the thing please now' }), HandoffError);
});

test('custom duties validate, get unique ids, and run through the same engine', async () => {
  const ok = { title: 'Weekly lodge lead list', agent: 'outreach', cadence: { kind: 'weekly', day: 3 }, time: '10:15', contexts: ['crm'], job: 'List ten lodges worth contacting this week.', deliverable: 'A ranked list with reasons.', requiresApproval: true };
  const store = new InMemoryDutyConfigStore();
  const first = await saveCustomDuty(store, ok); const second = await saveCustomDuty(store, ok);
  assert.equal(first.id, 'weekly-lodge-lead-list'); assert.equal(second.id, 'weekly-lodge-lead-list-2');
  const list = resolveDuties([], await store.customs());
  const custom = list.find((d) => d.id === first.id)!;
  assert.equal(custom.custom, true); assert.equal(custom.cadence.kind, 'weekly'); assert.ok(custom.approval);
  const { deps } = dutyDeps('Ten lodges.', '2026-11-11T09:00:00Z', list); // Wednesday 11:00 office
  assert.equal((await runDuty(deps, custom)).status, 'awaiting_approval');
  const ceoMinutes = validateCustomDuty({ ...ok, title: 'Morning board minutes', agent: 'orchestrator', cadence: { kind: 'weekdays' }, time: '08:25', contexts: ['briefing', 'organization'], requiresApproval: false }, new Set());
  assert.deepEqual(ceoMinutes.contexts, ['briefing', 'organization']);
  for (const bad of [{ ...ok, title: 'x' }, { ...ok, agent: 'ghost' }, { ...ok, time: '25:00' }, { ...ok, time: '03:00' }, { ...ok, cadence: { kind: 'weekly', day: 9 } }, { ...ok, contexts: ['briefing'] }, { ...ok, job: 'short' }]) {
    assert.throws(() => validateCustomDuty(bad, new Set()), DutyConfigError);
  }
});

test('built-in duty overrides validate and apply', () => {
  assert.throws(() => validateOverride('nope', {}), DutyConfigError);
  assert.throws(() => validateOverride('task-board-hygiene', { time: '8am' }), DutyConfigError);
  const o = validateOverride('task-board-hygiene', { enabled: true, time: '07:45', job: 'Check only overdue items today.', deliverable: '' });
  const d = resolveDuties([o], []).find((x) => x.id === 'task-board-hygiene')!;
  assert.equal(d.time, '07:45'); assert.equal(d.job, 'Check only overdue items today.'); assert.equal(d.deliverable, STANDING_DUTIES.find((x) => x.id === 'task-board-hygiene')!.deliverable); assert.equal(d.edited, true);
  assert.equal(resolveDuties([validateOverride('task-board-hygiene', { enabled: true, time: '', job: '', deliverable: '' })], []).find((x) => x.id === 'task-board-hygiene')!.edited, false);
});

test('the briefing lists work handed between staff', () => {
  const body = deterministicBriefing({ briefing: { date: '2026-11-09', handoffs: [{ from: 'TT-002 Head of Sales', to: 'TT-005 Head of Marketing', request: 'Prepare a one-page overview', status: 'completed', result: 'Overview ready' }], duties: [], pendingApprovals: [], failedTasks: [] } })!;
  assert.match(body, /Work handed between staff/); assert.match(body, /TT-002.*→.*TT-005/); assert.match(body, /Overview ready/);
});

test('assignment is a guarded write tool and registered; migration creates the tables', async () => {
  const names: string[] = [];
  registerAllTools({ registerTool: (n: string) => { names.push(n); } } as never);
  assert.ok(names.includes('assign_work_to_employee')); assert.ok(STANDARD_WRITE_TOOLS.has('assign_work_to_employee'));
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(new URL('../supabase/migrations/20261030_organization_staff_handoffs_duties.sql', import.meta.url), 'utf8');
  for (const t of ['organization_staff_names', 'organization_handoffs', 'organization_duty_config', 'organization_custom_duties']) assert.ok(sql.includes(t), t);
});
