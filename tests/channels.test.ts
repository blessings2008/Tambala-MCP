import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { jidToNumber, maskNumber, normalizePhone, normalizePhoneFromLabel } from '../src/channels/phone.ts';
import { CLIENT_FACING_AGENTS, decide, sendWindowOpen, validateText, OPT_OUT_PATTERN } from '../src/channels/policy.ts';
import { connectionState, EvolutionError, evolutionConfigured, findMessages, isWhatsAppNumber, sendDocument, sendText } from '../src/channels/evolution.ts';
import { InMemoryMessageStore } from '../src/channels/message-store.ts';
import { onApprovalDecided, OutboxError, processOutbox, queueMessage, sanitizeCustomerMessage, type OutboxDeps } from '../src/channels/outbox.ts';
import { classifyCustomerReply, extractSharedContacts, handleEvolutionWebhook, messageText, quotedProviderMessageId, senderNumber, type InboundDeps } from '../src/channels/inbound.ts';

const at = (iso: string) => new Date(iso);
const MON_10AM = '2026-11-09T08:00:00Z';   // 10:00 office time, Monday
const SUN_10AM = '2026-11-08T08:00:00Z';
const MON_8PM = '2026-11-09T18:30:00Z';    // 20:30 office time
const FOUNDER = '265999000111';

test('phone numbers normalise to international digits', () => {
  assert.equal(normalizePhone('0888 123 456'), '265888123456');
  assert.equal(normalizePhone('+265 888 123 456'), '265888123456');
  assert.equal(normalizePhone('265888123456'), '265888123456');
  assert.equal(normalizePhone('00265888123456'), '265888123456');
  assert.equal(normalizePhone('+44 7700 900123'), '447700900123');
  for (const bad of ['', 'abc', '123', '+26588812345', '0888', null, 42, '+265 8881234567890']) assert.equal(normalizePhone(bad as never), null, String(bad));
  assert.equal(jidToNumber('265888123456@s.whatsapp.net'), '265888123456');
  assert.equal(jidToNumber('265888123456:12@s.whatsapp.net'), '265888123456');
  assert.equal(jidToNumber('103899771998284@lid'), null);
  assert.equal(jidToNumber('1203630@g.us'), null);
  assert.equal(maskNumber('265888123456'), '26588***56');
});

test('CRM phone labels normalize only when exactly one valid number is present', () => {
  assert.equal(normalizePhoneFromLabel('Lilongwe: +265 888 826 648 (office)'), '265888826648');
  assert.equal(normalizePhoneFromLabel('Limbe: 0888 123 456'), '265888123456');
  assert.equal(normalizePhoneFromLabel('+265 1 832 085'), null);
  assert.equal(normalizePhoneFromLabel('322'), null);
  assert.equal(normalizePhoneFromLabel('+265 888 123 456 / +265 999 123 456'), null);
});

test('policy: customers always need approval, the Founder never does, rules are enforced', () => {
  const state = { founderNumber: FOUNDER, blocked: new Set(['265888000001']) };
  const base = { purpose: 'followup' as const, agent: 'followup', text: 'Hello there', hasDocument: false };
  assert.equal(decide({ ...base, to: FOUNDER }, state).verdict, 'allow_now');
  assert.equal(decide({ ...base, to: '265888123456' }, state).verdict, 'needs_approval');
  assert.equal(decide({ ...base, to: '265888000001' }, state).verdict, 'block');                    // opted out
  assert.equal(decide({ ...base, to: '265888123456', agent: 'security' }, state).verdict, 'block');   // not a customer-facing role
  assert.equal(decide({ ...base, to: '265888123456', purpose: 'notify_founder' }, state).verdict, 'block');
  assert.equal(decide({ ...base, to: '265888123456', agent: 'founder' }, state).verdict, 'needs_approval');
  assert.deepEqual([...CLIENT_FACING_AGENTS].sort(), ['customer_relations', 'finance', 'followup', 'outreach', 'payments']);
  assert.ok(validateText('') && validateText('x'.repeat(1501)) && validateText('see http://a.com http://b.com http://c.com'));
  assert.equal(validateText('Hello'), null);
  assert.equal(OPT_OUT_PATTERN.test('STOP'), true);
  assert.equal(OPT_OUT_PATTERN.test('Please stop messaging me.'), true);
  assert.equal(OPT_OUT_PATTERN.test('Do not contact me again'), true);
  assert.equal(OPT_OUT_PATTERN.test('Remove me from your list'), true);
  assert.equal(OPT_OUT_PATTERN.test('Not interested, thank you'), false);
});

test('sending window: Monday to Saturday, 07:30 to 19:30 office time', () => {
  assert.equal(sendWindowOpen(at(MON_10AM)), true);
  assert.equal(sendWindowOpen(at('2026-11-09T05:00:00Z')), false); // 07:00
  assert.equal(sendWindowOpen(at('2026-11-09T05:30:00Z')), true);  // 07:30
  assert.equal(sendWindowOpen(at(MON_8PM)), false);
  assert.equal(sendWindowOpen(at('2026-11-14T08:00:00Z')), true);  // Saturday
  assert.equal(sendWindowOpen(at(SUN_10AM)), false);
});

// ---- Evolution client against a real local server ----
function mockEvolution(handler: (req: IncomingMessage, body: string) => { status: number; json: unknown }) {
  const seen: { method?: string; url?: string; headers: IncomingMessage['headers']; body: any }[] = [];
  const server = createServer((req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const out = handler(req, raw);
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });
      res.writeHead(out.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(out.json));
    });
  });
  return new Promise<{ url: string; seen: typeof seen; close: () => void }>((resolve) => server.listen(0, '127.0.0.1', () => {
    const port = (server.address() as { port: number }).port;
    resolve({ url: `http://127.0.0.1:${port}`, seen, close: () => server.close() });
  }));
}
async function withEvolution<T>(handler: Parameters<typeof mockEvolution>[0], fn: (m: Awaited<ReturnType<typeof mockEvolution>>) => Promise<T>) {
  const m = await mockEvolution(handler);
  const prev = { u: process.env.EVOLUTION_API_URL, k: process.env.EVOLUTION_API_KEY, i: process.env.EVOLUTION_INSTANCE };
  process.env.EVOLUTION_API_URL = m.url + '/'; process.env.EVOLUTION_API_KEY = 'secret-key'; process.env.EVOLUTION_INSTANCE = 'tambala main';
  try { return await fn(m); } finally {
    for (const [k, v] of [['EVOLUTION_API_URL', prev.u], ['EVOLUTION_API_KEY', prev.k], ['EVOLUTION_INSTANCE', prev.i]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    m.close();
  }
}

test('Evolution client: sendText, sendDocument and connection state use the documented shapes', async () => {
  await withEvolution(() => ({ status: 201, json: { key: { id: 'WA-123' }, status: 'PENDING' } }), async (m) => {
    assert.equal(evolutionConfigured(), true);
    assert.deepEqual(await sendText('265888123456', 'Hello'), { id: 'WA-123' });
    assert.equal(m.seen[0].url, '/message/sendText/tambala%20main');
    assert.equal(m.seen[0].headers.apikey, 'secret-key');
    assert.equal(m.seen[0].body.number, '265888123456'); assert.equal(m.seen[0].body.text, 'Hello');
    await sendDocument('265888123456', 'JVBERi0=', 'TT-Q-2026-0001.pdf', 'Your quotation');
    assert.equal(m.seen[1].url, '/message/sendMedia/tambala%20main');
    assert.deepEqual({ ...m.seen[1].body, delay: undefined }, { number: '265888123456', mediatype: 'document', mimetype: 'application/pdf', caption: 'Your quotation', media: 'JVBERi0=', fileName: 'TT-Q-2026-0001.pdf', delay: undefined });
  });
  await withEvolution(() => ({ status: 200, json: { instance: { instanceName: 'x', state: 'open' } } }), async () => assert.deepEqual(await connectionState(), { state: 'open' }));
  await withEvolution(() => ({ status: 200, json: { state: 'close' } }), async () => assert.deepEqual(await connectionState(), { state: 'close' }));
});

test('Evolution client: WhatsApp registration check confirms the exact number', async () => {
  await withEvolution(() => ({ status: 200, json: [{ exists: true, jid: '265888123456@s.whatsapp.net', number: '265888123456' }] }), async (m) => {
    assert.equal(await isWhatsAppNumber('+265 888 123 456'), true);
    assert.equal(m.seen[0].method, 'POST');
    assert.equal(m.seen[0].url, '/chat/whatsappNumbers/tambala%20main');
    assert.deepEqual(m.seen[0].body, { numbers: ['265888123456'] });
  });
  await withEvolution(() => ({ status: 200, json: [{ exists: false, number: '265888123456' }] }), async () => {
    assert.equal(await isWhatsAppNumber('265888123456'), false);
  });
});

test('Evolution client: bad numbers are not retried, server errors are, and unconfigured is explicit', async () => {
  await withEvolution(() => ({ status: 400, json: { response: { message: [{ exists: false, number: '1' }] } } }), async () => {
    await assert.rejects(sendText('1', 'x'), (e: unknown) => e instanceof EvolutionError && e.retryable === false && /400/.test(e.message));
  });
  await withEvolution(() => ({ status: 503, json: { error: 'down' } }), async () => {
    await assert.rejects(sendText('265888123456', 'x'), (e: unknown) => e instanceof EvolutionError && e.retryable === true);
  });
  await withEvolution(() => ({ status: 429, json: {} }), async () => assert.rejects(sendText('265888123456', 'x'), (e: unknown) => e instanceof EvolutionError && e.retryable));
  assert.equal(evolutionConfigured(), false);
  await assert.rejects(sendText('265888123456', 'x'), /not configured/);
});

// ---- outbox ----
function outboxHarness(over: Partial<OutboxDeps> & { nowIso?: string; founder?: string | null; configured?: boolean } = {}) {
  const store = new InMemoryMessageStore();
  const sent: { kind: string; number: string; text: string; file?: string }[] = [];
  const approvals: any[] = [];
  let nowIso = over.nowIso ?? MON_10AM;
  const deps: OutboxDeps = {
    store, now: () => at(nowIso), founderNumber: () => (over.founder === undefined ? FOUNDER : over.founder),
    transport: {
      configured: () => over.configured ?? true,
      sendText: async (n, t) => { sent.push({ kind: 'text', number: n, text: t }); return { id: `id-${sent.length}` }; },
      sendDocument: async (n, _b, f, c) => { sent.push({ kind: 'doc', number: n, text: c, file: f }); return { id: `id-${sent.length}` }; },
    },
    loadDocument: async (id) => (id === 'doc-1' ? { base64: 'JVBERi0=', fileName: 'TT-Q-2026-0001.pdf' } : null),
    sign: async () => ({ block: '— TT-002 · Head of Sales\n  ✍ AAAA-BBBB-CCCC-DDDD', fingerprint: 'AAAA-BBBB-CCCC-DDDD' }),
    approvals: { create: async (a) => { approvals.push(a); return `abcdef12-0000-4000-8000-000000000${approvals.length}`; } },
    senderLabel: (r) => `TT-002 ${r}`, pauseMs: 0,
    verifyOutreachLead: async (_number) => 'Verified Test Lodge (lead)', verifyFollowupContact: async () => true, ...over,
  };
  return { deps, store, sent, approvals, setNow: (v: string) => { nowIso = v; } };
}
const sales = { roleId: 'director-sales-business-development', agent: 'outreach' };

test('outbox: customer follow-ups wait for approval, tell the Founder, and go out only after approval', async () => {
  const h = outboxHarness();
  const r = await queueMessage(h.deps, { ...sales, to: '0888 123 456', text: 'Hello Chikondi, following up on the website.', purpose: 'followup', contactLabel: 'Lakeview Lodge' });
  assert.equal(r.status, 'pending_approval');
  assert.equal(h.approvals.length, 1); assert.equal(h.approvals[0].subjectType, 'outbox_message'); assert.equal(h.approvals[0].subjectId, r.id);
  const row = (await h.store.byId(r.id))!;
  assert.doesNotMatch(row.text, /Reply STOP to opt out\.$/); assert.equal(row.signature, 'AAAA-BBBB-CCCC-DDDD'); assert.equal(row.number, '265888123456');
  // the Founder is told right away, with a code he can reply to
  const notice = h.store.rows.find((x) => x.number === FOUNDER)!;
  assert.equal(notice.status, 'queued'); assert.match(notice.text, /Reply YES abcdef NO abcdef|YES abcdef/);
  assert.match(notice.text, /✍ AAAA-BBBB-CCCC-DDDD/); assert.match(notice.text, /^\[TT-002/);
  // nothing reaches the customer yet
  await processOutbox(h.deps);
  assert.deepEqual(h.sent.map((s) => s.number), [FOUNDER]);
  await onApprovalDecided(h.deps, r.id, 'approved', null);
  const out = await processOutbox(h.deps);
  assert.equal(out.find((o) => o.id === r.id)!.status, 'sent');
  assert.equal(h.sent.at(-1)!.number, '265888123456');
  assert.equal((await h.store.byId(r.id))!.status, 'sent');
});

test('outbox: attached document is marked sent only after the provider accepts delivery', async () => {
  const marked: Array<{ id: string; at: string }> = [];
  const h = outboxHarness({ markDocumentSent: async (id, at) => { marked.push({ id, at }); } });
  const queued = await queueMessage(h.deps, {
    ...sales, to: '0888123456', text: 'Your quotation is attached.', purpose: 'followup', documentId: 'doc-1',
    contactLabel: 'Lakeview Lodge',
  });
  await onApprovalDecided(h.deps, queued.id, 'approved', null);
  const result = await processOutbox(h.deps);
  assert.equal(result.find((item) => item.id === queued.id)?.status, 'sent');
  assert.deepEqual(marked, [{ id: 'doc-1', at: '2026-11-09T08:00:00.000Z' }]);
});

test('outbox: first-contact drafts remove internal analysis and routing notes before Founder approval', async () => {
  const h = outboxHarness();
  const result = await queueMessage(h.deps, { ...sales, to: '0888123456', text: 'Hello, we build business websites.\nInternal analysis: prioritise this prospect.\nRouting note: assign to CEO.', purpose: 'outreach', contactLabel: 'Verified Test Lodge (lead)' });
  assert.equal(result.status, 'pending_approval');
  assert.match(h.store.rows[0].text, /Hello, we build business websites/);
  assert.doesNotMatch(h.store.rows[0].text, /Internal analysis|Routing note|prioritise this prospect|assign to CEO/i);
});

test('outbox: first-contact Outreach waits for Founder approval and strips internal employee metadata', async () => {
  const h = outboxHarness({ cooldownMs: 90_000 });
  const r = await queueMessage(h.deps, {
    ...sales, to: '0888123456',
    text: 'Hello Lakeview Lodge, we build professional websites for businesses.\n\nPrepared by CEO · TT-001',
    purpose: 'outreach', contactLabel: 'Lakeview Lodge (lead)',
  });
  assert.equal(r.status, 'pending_approval');
  assert.equal(h.approvals.length, 1);
  const row = (await h.store.byId(r.id))!;
  assert.match(row.text, /professional websites/);
  assert.doesNotMatch(row.text, /Reply STOP to opt out|opt out/i);
  assert.doesNotMatch(row.text, /CEO|TT[- ]?001|Prepared by/i);
  const beforeApproval = await processOutbox(h.deps);
  assert.notEqual(beforeApproval.find((item) => item.id === r.id)?.status, 'sent');
  assert.equal(h.sent.some((item) => item.number === '265888123456'), false);
  await onApprovalDecided(h.deps, r.id, 'approved', null);
  const sent = await processOutbox(h.deps);
  assert.equal(sent.find((item) => item.id === r.id)?.status, 'sent');
  assert.doesNotMatch(h.sent.at(-1)!.text, /CEO|TT[- ]?001|Prepared by/i);
});

test('outbox: approved-prospect first-contact verifies CRM and WhatsApp, then waits for Founder approval', async () => {
  const verified: string[] = [];
  const h = outboxHarness({
    verifyOutreachLead: async (number) => { verified.push(number); return 'Verified Test Lodge (lead)'; },
  });
  const r = await queueMessage(h.deps, {
    ...sales, to: '0888 123 456', text: 'Hello Lakeview Lodge, we build professional websites for businesses.',
    purpose: 'outreach', contactLabel: 'Lakeview Lodge', taskId: 'task-first-contact',
    qualifiedProspectFirstContact: true,
  });
  assert.deepEqual(verified, ['265888123456']);
  assert.equal(r.status, 'pending_approval');
  assert.equal(h.approvals.length, 1);
  assert.equal((await h.store.byId(r.id))?.contact_label, 'Verified Test Lodge (lead)');
  await processOutbox(h.deps);
  assert.equal(h.sent.some((item) => item.number === '265888123456'), false);
  await onApprovalDecided(h.deps, r.id, 'approved', null);
  const sent = await processOutbox(h.deps);
  assert.equal(sent.find((item) => item.id === r.id)?.status, 'sent');
});

test('outbox: approved first-contact is blocked when CRM/WhatsApp verification fails', async () => {
  const h = outboxHarness({ verifyOutreachLead: async () => null });
  await assert.rejects(queueMessage(h.deps, {
    ...sales, to: '0888 123 456', text: 'Hello Lakeview Lodge, we build professional websites for businesses.',
    purpose: 'outreach', contactLabel: 'Lakeview Lodge', taskId: 'task-first-contact',
    founderApprovedFirstContact: true,
  }), /matching CRM lead with a verified WhatsApp number/i);
  assert.equal(h.store.rows.length, 0);
  assert.equal(h.approvals.length, 0);
});

test('outbox: first-contact verification flag cannot be used by another role', async () => {
  const h = outboxHarness();
  await assert.rejects(queueMessage(h.deps, {
    roleId: 'director-operations-administration', agent: 'operations', to: '0888 123 456',
    text: 'Hello there.', purpose: 'outreach', taskId: 'task-1', qualifiedProspectFirstContact: true,
  }), /restricted to the qualified Outreach workflow/i);
  assert.equal(h.store.rows.length, 0);
});

test('outbox: first-contact drafts reject unsupported past-work claims', async () => {
  const h = outboxHarness();
  await assert.rejects(
    queueMessage(h.deps, { ...sales, to: '0888123456', text: "We've helped similar firms attract more clients.", purpose: 'outreach' }),
    /unverified past-work or results claim/i,
  );
  assert.equal(h.store.rows.filter((row) => row.audience === 'client').length, 0);
});

test('outbox: first-contact messages with unresolved placeholders are never queued', async () => {
  const h = outboxHarness();
  await assert.rejects(
    queueMessage(h.deps, { ...sales, to: '0888123456', text: 'Hello [Name], we can help your business.', purpose: 'outreach' }),
    /unresolved placeholder/i,
  );
  assert.equal(h.store.rows.filter((row) => row.audience === 'client').length, 0);
});

test('first-contact messages without a matching verified CRM lead are rejected before approval', async () => {
  const h = outboxHarness({ verifyOutreachLead: async () => null });
  await assert.rejects(
    queueMessage(h.deps, { ...sales, to: '0888123456', text: 'Hello there.', purpose: 'outreach', contactLabel: 'Unverified Prospect' }),
    /matching CRM lead with a verified WhatsApp number/i,
  );
  assert.equal(h.approvals.length, 0);
  assert.equal(h.store.rows.length, 0);
  assert.equal(h.sent.some((item) => item.number === '265888123456'), false);
});

test('outbox: legacy queued customer messages without Founder approval are held', async () => {
  const h = outboxHarness();
  const row = await h.store.add({
    direction: 'out', number: '265888123456', audience: 'client', purpose: 'outreach',
    from_role_id: 'director-sales-business-development', text: 'Legacy first-contact message', document_id: null,
    approval_id: null, status: 'queued', reason: null, provider_message_id: null, attempts: 0,
    task_id: null, signature: 'AAAA-BBBB-CCCC-DDDD', contact_label: 'Legacy Prospect',
    created_at: MON_10AM, sent_at: null,
  });
  const results = await processOutbox(h.deps);
  assert.equal(results.find((item) => item.id === row.id)?.status, 'waiting');
  assert.equal((await h.store.byId(row.id))?.status, 'queued');
  assert.match((await h.store.byId(row.id))?.reason ?? '', /Founder approval record is missing/);
  assert.equal(h.sent.some((item) => item.number === '265888123456'), false);
});

test('outbox: at most one customer message is attempted per scheduler pass', async () => {
  const h = outboxHarness();
  const first = await queueMessage(h.deps, { ...sales, to: '0888123456', text: 'Hello first prospect.', purpose: 'outreach' });
  const second = await queueMessage(h.deps, { ...sales, to: '0888777888', text: 'Hello second prospect.', purpose: 'outreach' });
  await onApprovalDecided(h.deps, first.id, 'approved', null);
  await onApprovalDecided(h.deps, second.id, 'approved', null);
  const firstPass = await processOutbox(h.deps);
  assert.equal(firstPass.find((item) => item.id === first.id)?.status, 'sent');
  assert.equal(firstPass.find((item) => item.id === second.id)?.status, 'waiting');
  assert.match(firstPass.find((item) => item.id === second.id)?.reason ?? '', /one customer message per outbox pass/i);
  assert.equal((await h.store.byId(second.id))?.status, 'queued');
  assert.equal((await h.store.byId(second.id))?.claimed_at, null);
  const secondPass = await processOutbox(h.deps);
  assert.equal(secondPass.find((item) => item.id === second.id)?.status, 'sent');
});

test('outbox: customer cooldown is enforced between separate worker runs', async () => {
  const h = outboxHarness({ cooldownMs: 90_000 });
  const first = await queueMessage(h.deps, { ...sales, to: '0888123456', text: 'Hello first prospect.', purpose: 'outreach', contactLabel: 'First Lodge' });
  await onApprovalDecided(h.deps, first.id, 'approved', null);
  await processOutbox(h.deps);
  assert.equal((await h.store.byId(first.id))!.status, 'sent');
  const second = await queueMessage(h.deps, { ...sales, to: '0888777888', text: 'Hello second prospect.', purpose: 'outreach', contactLabel: 'Second Lodge' });
  await onApprovalDecided(h.deps, second.id, 'approved', null);
  const early = await processOutbox(h.deps);
  assert.equal(early.find((item) => item.id === second.id)?.status, 'waiting');
  assert.match(early.find((item) => item.id === second.id)?.reason ?? '', /cooldown/i);
  h.setNow('2026-11-09T08:01:30Z');
  const later = await processOutbox(h.deps);
  assert.equal(later.find((item) => item.id === second.id)?.status, 'sent');
});

test('outbox: customer message sanitizer removes employee identifiers and internal attribution', () => {
  const clean = sanitizeCustomerMessage('Hello, we can help with your website.\n\nReply STOP to opt out.\n\nBy CEO TT 001\nPrepared by CEO · TT-001');
  assert.equal(clean, 'Hello, we can help with your website.');
  assert.doesNotMatch(clean, /CEO|TT[- ]?001/i);
});

test('outbox: rejection retires the message; the Founder dashboard send skips approval but only for the Founder', async () => {
  const h = outboxHarness();
  const r = await queueMessage(h.deps, { ...sales, to: '0888123456', text: 'Hello again, quick question.', purpose: 'followup' });
  await onApprovalDecided(h.deps, r.id, 'rejected', 'Too pushy');
  const row = (await h.store.byId(r.id))!; assert.equal(row.status, 'rejected'); assert.equal(row.reason, 'Too pushy');
  assert.equal((await processOutbox(h.deps)).filter((o) => o.id === r.id).length, 0);
  const direct = await queueMessage(h.deps, { roleId: 'founder', agent: 'founder', to: '0888111222', text: 'Hi, your quotation is attached.', purpose: 'document', founderApproved: true });
  assert.equal(direct.status, 'queued');
  const faked = await queueMessage(h.deps, { ...sales, to: '0888333444', text: 'Hi there friend.', purpose: 'followup', founderApproved: true });
  assert.equal(faked.status, 'pending_approval'); // an employee cannot claim Founder approval
});

test('outbox: the sending window, no daily client cap, opt-outs and duplicates are enforced', async () => {
  const h = outboxHarness({ nowIso: SUN_10AM });
  const a = await queueMessage(h.deps, { ...sales, to: '0888123456', text: 'Hello Banda, checking in.', purpose: 'followup' });
  await onApprovalDecided(h.deps, a.id, 'approved', null);
  let out = await processOutbox(h.deps);
  assert.equal(out.find((o) => o.id === a.id)!.status, 'waiting'); assert.match(out[0].reason!, /sending window/);
  assert.equal(h.sent.filter((s) => s.number !== FOUNDER).length, 0);
  h.setNow(MON_10AM);
  out = await processOutbox(h.deps); assert.equal(out.find((o) => o.id === a.id)!.status, 'sent');

  const dup = await queueMessage(h.deps, { ...sales, to: '0888123456', text: 'Hello Banda, checking in.', purpose: 'followup' });
  assert.equal(dup.status, 'blocked'); assert.equal(dup.reason, 'duplicate');

  await h.store.addBlock('265888555666', 'STOP');
  const stopped = await queueMessage(h.deps, { ...sales, to: '0888555666', text: 'Hello Mr Stop.', purpose: 'followup' });
  assert.equal(stopped.status, 'blocked'); assert.match(stopped.reason!, /opted out/);

  const b = await queueMessage(h.deps, { ...sales, to: '0888777888', text: 'Hello Phiri, checking in.', purpose: 'followup' });
  await onApprovalDecided(h.deps, b.id, 'approved', null);
  h.setNow('2026-11-09T08:02:00Z'); // cooldown has elapsed; there is no five-message daily ceiling
  out = await processOutbox(h.deps);
  assert.equal(out.find((o) => o.id === b.id)!.status, 'sent');
});

test('outbox: a number that opts out after approval is not messaged', async () => {
  const h = outboxHarness();
  const r = await queueMessage(h.deps, { ...sales, to: '0888999000', text: 'Hello Mwale, quick note.', purpose: 'followup' });
  await onApprovalDecided(h.deps, r.id, 'approved', null);
  await h.store.addBlock('265888999000', 'STOP');
  const out = await processOutbox(h.deps);
  assert.equal(out.find((o) => o.id === r.id)!.status, 'blocked');
  assert.equal(h.sent.some((s) => s.number === '265888999000'), false);
});

test('outbox: documents are sent as attachments; missing documents fail cleanly; unconfigured WhatsApp waits', async () => {
  const h = outboxHarness();
  const r = await queueMessage(h.deps, { roleId: 'founder', agent: 'founder', to: FOUNDER, text: 'TT-Q-2026-0001 for Lakeview', purpose: 'document', documentId: 'doc-1' });
  await processOutbox(h.deps);
  assert.equal(h.sent.find((s) => s.kind === 'doc')!.file, 'TT-Q-2026-0001.pdf'); assert.equal((await h.store.byId(r.id))!.status, 'sent');
  const missing = await queueMessage(h.deps, { roleId: 'founder', agent: 'founder', to: FOUNDER, text: 'gone', purpose: 'document', documentId: 'nope' });
  await processOutbox(h.deps); assert.equal((await h.store.byId(missing.id))!.status, 'failed');
  const off = outboxHarness({ configured: false });
  const q = await queueMessage(off.deps, { roleId: 'ceo', agent: 'orchestrator', to: FOUNDER, text: 'Hello Boss', purpose: 'notify_founder' });
  assert.equal((await processOutbox(off.deps))[0].status, 'waiting'); assert.equal((await off.store.byId(q.id))!.status, 'queued');
});

test('outbox: transient failures retry three times then fail; permanent ones fail at once', async () => {
  let n = 0;
  const h = outboxHarness({ transport: { configured: () => true, sendDocument: async () => ({ id: null }), sendText: async () => { n += 1; throw new EvolutionError('Evolution API 503', true); } } });
  const q = await queueMessage(h.deps, { roleId: 'ceo', agent: 'orchestrator', to: FOUNDER, text: 'Hello Boss', purpose: 'notify_founder' });
  for (let i = 0; i < 5; i += 1) await processOutbox(h.deps);
  assert.equal(n, 3); assert.equal((await h.store.byId(q.id))!.status, 'failed');
  const p = outboxHarness({ transport: { configured: () => true, sendDocument: async () => ({ id: null }), sendText: async () => { throw new EvolutionError('Evolution API 400', false); } } });
  const q2 = await queueMessage(p.deps, { roleId: 'ceo', agent: 'orchestrator', to: FOUNDER, text: 'Hello Boss', purpose: 'notify_founder' });
  await processOutbox(p.deps); assert.equal((await p.store.byId(q2.id))!.status, 'failed'); assert.equal((await p.store.byId(q2.id))!.attempts, 1);
});

test('outbox: concurrent workers cannot claim the same in-memory queue row', async () => {
  const h = outboxHarness();
  const q = await queueMessage(h.deps, { roleId: 'ceo', agent: 'orchestrator', to: FOUNDER, text: 'Single delivery only', purpose: 'notify_founder' });
  const [a, b] = await Promise.all([processOutbox(h.deps), processOutbox(h.deps)]);
  assert.equal(a.concat(b).filter((x) => x.id === q.id && x.status === 'sent').length, 1);
  assert.equal(h.sent.filter((x) => x.text.includes('Single delivery only')).length, 1);
});

test('outbox: invalid numbers are refused up front', async () => {
  const h = outboxHarness();
  await assert.rejects(queueMessage(h.deps, { ...sales, to: 'call me', text: 'Hello there', purpose: 'followup' }), OutboxError);
});

// ---- inbound ----
function inboundHarness(extra: Partial<InboundDeps> = {}) {
  const store = new InMemoryMessageStore(); const replies: string[] = []; const told: string[] = []; const decisions: any[] = [];
  const deps: InboundDeps = {
    store, now: () => at(MON_10AM), founderNumber: () => FOUNDER, instance: () => 'tambala main',
    reply: async (_n, t) => { replies.push(t); }, tellFounder: async (t) => { told.push(t); }, contactLookup: async (n) => (n === '265888123456' ? 'Lakeview Lodge (lead)' : null),
    approvals: {
      pending: async () => [{ id: 'abcdef12-0000-4000-8000-000000000001', summary: 'WhatsApp followup to Lakeview' }],
      decide: async (prefix, decision, note) => { decisions.push({ prefix, decision, note }); return { ok: true, message: `${decision} ${prefix}` }; },
    }, ...extra,
  };
  return { deps, store, replies, told, decisions };
}
const evt = (jid: string, text: string, id = 'MSG1', extra: any = {}) => ({ event: 'messages.upsert', instance: 'tambala main', data: { key: { remoteJid: jid, fromMe: false, id }, pushName: 'Chikondi', message: { conversation: text }, ...extra } });

test('inbound: quoted WhatsApp context exposes the exact provider message ID', () => {
  assert.equal(quotedProviderMessageId({ extendedTextMessage: { text: 'reply', contextInfo: { stanzaId: 'WA-ORIGINAL-1' } } }), 'WA-ORIGINAL-1');
  assert.equal(quotedProviderMessageId({ ephemeralMessage: { message: { imageMessage: { caption: 'reply', contextInfo: { stanzaId: 'WA-IMAGE-2' } } } } }), 'WA-IMAGE-2');
  assert.equal(quotedProviderMessageId({ conversation: 'plain message' }), null);
});

test('inbound: actionable existing-client replies are passed to Customer Relations', async () => {
  const h = inboundHarness();
  const routed: string[] = [];
  h.deps.routeCustomerServiceMessage = async ({ number, text, message }) => {
    routed.push(`${number}:${text}:${message.id}`);
    return 'Customer Relations ticket T-100 created and assigned to Customer Relations.';
  };
  const result = await handleEvolutionWebhook(h.deps, evt('265888123456@s.whatsapp.net', 'Please update the website gallery.', 'CLIENT-REQ-1'));
  assert.equal(result.forwarded, 1);
  assert.equal(routed.length, 1);
  assert.match(routed[0], /^265888123456:Please update the website gallery\.:/);
  assert.match(h.told.at(-1)!, /Customer Relations ticket T-100 created/);
});

test('inbound: exact quoted provider ID wins over a newer message to the same number', async () => {
  const h = inboundHarness();
  const older = await h.store.add({
    direction: 'out', number: '265888123456', audience: 'client', purpose: 'followup',
    from_role_id: 'director-sales-business-development', text: 'Original proposal details.',
    document_id: null, approval_id: null, status: 'sent', reason: null, provider_message_id: 'WA-OLD-1',
    attempts: 1, task_id: null, signature: null, contact_label: 'Lakeview Lodge', created_at: MON_10AM, sent_at: MON_10AM,
  });
  await h.store.add({
    direction: 'out', number: '265888123456', audience: 'client', purpose: 'followup',
    from_role_id: 'director-sales-business-development', text: 'Newer reminder.',
    document_id: null, approval_id: null, status: 'sent', reason: null, provider_message_id: 'WA-NEW-2',
    attempts: 1, task_id: null, signature: null, contact_label: 'Lakeview Lodge', created_at: '2026-11-10T08:00:00Z', sent_at: '2026-11-10T08:00:00Z',
  });
  const payload = {
    event: 'messages.upsert', instance: 'tambala main',
    data: { key: { remoteJid: '265888123456@s.whatsapp.net', fromMe: false, id: 'REPLY-1' }, pushName: 'Chikondi',
      message: { extendedTextMessage: { text: 'Could you explain the original proposal?', contextInfo: { stanzaId: 'WA-OLD-1' } } } },
  };
  await handleEvolutionWebhook(h.deps, payload);
  const inbound = (await h.store.recent(1))[0];
  assert.equal(inbound.reply_to_message_id, older.id);
});

test('inbound: customer replies are stored, matched to the CRM and forwarded to the Founder', async () => {
  const h = inboundHarness();
  const s = await handleEvolutionWebhook(h.deps, evt('265888123456@s.whatsapp.net', 'Yes please send the quote'));
  assert.equal(s.stored, 1); assert.equal(s.forwarded, 1);
  assert.equal(h.store.rows[0].contact_label, 'Lakeview Lodge (lead)'); assert.match(h.told[0], /Lakeview Lodge \(lead\)/); assert.match(h.told[0], /interested/); assert.match(h.told[0], /send the quote/);
  assert.equal(classifyCustomerReply('What are your prices?'), 'question');
  assert.equal(classifyCustomerReply('Not interested, thank you.'), 'not_interested');
  assert.equal(classifyCustomerReply('Thanks, yes please send the quote.'), 'interested');
  assert.equal((await handleEvolutionWebhook(h.deps, evt('265888123456@s.whatsapp.net', 'Yes please send the quote'))).duplicates, 1);
});

test('inbound: explicit quotation acceptance links to the sent quote and employee message', async () => {
  const h = inboundHarness();
  const outbound = await h.store.add({
    direction: 'out', number: '265888123456', audience: 'client', purpose: 'followup',
    from_role_id: 'director-sales-business-development', text: 'Please find your quotation attached.',
    document_id: 'quote-123', approval_id: 'approval-1', status: 'sent', reason: null,
    provider_message_id: 'out-quote-1', attempts: 1, task_id: null, signature: 'AAAA-BBBB-CCCC-DDDD',
    contact_label: 'Lakeview Lodge (lead)', created_at: MON_10AM, sent_at: MON_10AM,
  });
  const accepted: Array<{ outboundId: string; inboundId: string; text: string }> = [];
  h.deps.recordQuotationAcceptance = async (sent, received, customerText) => {
    accepted.push({ outboundId: sent.id, inboundId: received.id, text: customerText });
    return true;
  };
  const result = await handleEvolutionWebhook(h.deps, evt('265888123456@s.whatsapp.net', 'We accept the quotation and are ready to proceed.', 'ACCEPT-1'));
  const inbound = (await h.store.recent(1))[0];
  assert.equal(result.forwarded, 1);
  assert.equal(classifyCustomerReply('We accept the quotation.'), 'accepted');
  assert.equal(classifyCustomerReply('Yes, please send the quote.'), 'interested');
  assert.equal(inbound.reply_to_message_id, outbound.id);
  assert.equal(inbound.reply_intent, 'accepted');
  assert.deepEqual(accepted, [{ outboundId: outbound.id, inboundId: inbound.id, text: 'We accept the quotation and are ready to proceed.' }]);
  assert.match(h.told.at(-1)!, /Explicit quotation acceptance recorded/);
});

test('inbound: acceptance wording without a sent quotation is never counted as accepted', async () => {
  const h = inboundHarness();
  const result = await handleEvolutionWebhook(h.deps, evt('265888123456@s.whatsapp.net', 'We accept the quotation.', 'ACCEPT-NO-QUOTE'));
  const inbound = (await h.store.recent(1))[0];
  assert.equal(result.forwarded, 1);
  assert.equal(inbound.reply_intent, 'accepted');
  assert.equal(inbound.reply_to_message_id, null);
  assert.match(h.told.at(-1)!, /no matching sent quotation could be verified/);
});

test('inbound: customer complaints trigger trust demotion and Founder escalation', async () => {
  const demotions: Array<{ number: string; reason: string }> = [];
  const h = inboundHarness({ demoteTrustForNumber: async (number, reason) => { demotions.push({ number, reason }); } });
  const result = await handleEvolutionWebhook(h.deps, evt('265888123456@s.whatsapp.net', 'I want to make a complaint about your service', 'COMPLAINT-1'));
  assert.equal(result.forwarded, 1);
  assert.deepEqual(demotions, [{ number: '265888123456', reason: 'Customer complaint or spam report' }]);
  assert.ok(h.told.some((message) => /complaint or spam-related message/.test(message)));
});

test('inbound: STOP opts the customer out, confirms, and tells the Founder', async () => {
  const h = inboundHarness();
  for (const word of ['STOP', ' stop. ', 'Unsubscribe', 'Please stop messaging me.', 'Do not contact me again', 'Remove me from your list']) {
    const s = await handleEvolutionWebhook(h.deps, evt('265888777000@s.whatsapp.net', word, `M-${word}`));
    assert.equal(s.optOuts, 1);
  }
  assert.ok((await h.store.blockedNumbers()).has('265888777000'));
  assert.match(h.replies[0], /unsubscribed/);
  const s2 = await handleEvolutionWebhook(h.deps, evt('265888777000@s.whatsapp.net', 'please stop calling me about this', 'M9'));
  assert.equal(s2.optOuts, 1); // An explicit request to stop calling/contacting is still a do-not-contact request.
});

test('inbound: only the Founder number can approve or reject by WhatsApp', async () => {
  const h = inboundHarness();
  await handleEvolutionWebhook(h.deps, evt(`${FOUNDER}@s.whatsapp.net`, 'YES abcdef', 'F1'));
  await handleEvolutionWebhook(h.deps, evt(`${FOUNDER}@s.whatsapp.net`, 'no abcdef too pushy for a first message', 'F2'));
  await handleEvolutionWebhook(h.deps, evt(`${FOUNDER}@s.whatsapp.net`, 'PENDING', 'F3'));
  await handleEvolutionWebhook(h.deps, evt(`${FOUNDER}@s.whatsapp.net`, 'hello?', 'F4'));
  assert.deepEqual(h.decisions, [{ prefix: 'abcdef', decision: 'approved', note: 'Approved by WhatsApp' }, { prefix: 'abcdef', decision: 'rejected', note: 'too pushy for a first message' }]);
  assert.match(h.replies[2], /abcdef · WhatsApp followup/); assert.match(h.replies[3], /Commands:/);
  const stranger = inboundHarness();
  const s = await handleEvolutionWebhook(stranger.deps, evt('265888000999@s.whatsapp.net', 'YES abcdef', 'S1'));
  assert.equal(stranger.decisions.length, 0); assert.equal(s.founderCommands, 0); assert.equal(s.forwarded, 1);
});

test('inbound: private @lid senders, echoes, other events and other instances are handled safely', async () => {
  const h = inboundHarness();
  let s = await handleEvolutionWebhook(h.deps, evt('103899771998284@lid', 'YES abcdef', 'L1'));
  assert.equal(s.unresolved, 1); assert.equal(h.decisions.length, 0); assert.equal(h.told.length, 0); // cannot act on someone we cannot identify
  s = await handleEvolutionWebhook(h.deps, evt('103899771998284@lid', 'hello', 'L2', { key: { remoteJid: '1038@lid', remoteJidAlt: '265888123456@s.whatsapp.net', fromMe: false, id: 'L2' } }));
  assert.equal(s.forwarded, 1);
  s = await handleEvolutionWebhook(h.deps, { ...evt('265888123456@s.whatsapp.net', 'x', 'E1'), data: { key: { remoteJid: '265888123456@s.whatsapp.net', fromMe: true, id: 'E1' }, message: { conversation: 'our own message' } } });
  assert.equal(s.ignored, 1);
  assert.equal((await handleEvolutionWebhook(h.deps, { event: 'CONNECTION_UPDATE', data: {} })).ignored, 1);
  assert.equal((await handleEvolutionWebhook(h.deps, { ...evt('265888123456@s.whatsapp.net', 'hi', 'O1'), instance: 'someone else' })).ignored, 1);
  assert.equal((await handleEvolutionWebhook(h.deps, { event: 'MESSAGES_UPSERT', instance: 'tambala main', data: [{ key: { remoteJid: '265888123456@s.whatsapp.net', fromMe: false, id: 'A1' }, message: { extendedTextMessage: { text: 'array and upper-case event' } } }] })).stored, 1);
  assert.equal(messageText({ imageMessage: { caption: 'photo caption' } }), 'photo caption');
  assert.equal(senderNumber({ key: { remoteJid: 'x@lid' }, senderPn: '265888123456@s.whatsapp.net' }), '265888123456');
});


test('inbound: ordinary Founder messages are delivered to the CEO as structured instructions', async () => {
  const envelopes: any[] = [];
  const h = inboundHarness({
    handleFounderInstruction: async (envelope) => {
      envelopes.push(envelope);
      return 'CEO received your instruction and reviewed the department route.';
    },
  });
  const s = await handleEvolutionWebhook(h.deps, evt(`${FOUNDER}@s.whatsapp.net`, 'URGENT: prepare a sales pipeline report', 'F5'));
  assert.equal(s.stored, 1);
  assert.equal(s.routedToOrganization, 1);
  assert.equal(s.founderCommands, 0);
  assert.equal(envelopes.length, 1);
  assert.equal(envelopes[0].channel, 'whatsapp');
  assert.equal(envelopes[0].recipient.role_id, 'ceo');
  assert.equal(envelopes[0].message_type, 'founder_instruction');
  assert.equal(envelopes[0].priority, 'high');
  assert.match(envelopes[0].content.text, /sales pipeline report/);
  assert.match(h.replies[0], /CEO received/);
  const founderStop = await handleEvolutionWebhook(h.deps, evt(`${FOUNDER}@s.whatsapp.net`, 'STOP', 'F6'));
  assert.equal(founderStop.optOuts, 0);
  assert.equal(founderStop.routedToOrganization, 1);
});

test('inbound: contact cards extract one unambiguous number and preserve the contact name', () => {
  const one = { contactMessage: { displayName: 'Jane Phiri', vcard: 'BEGIN:VCARD\nVERSION:3.0\nFN:Jane Phiri\nTEL;TYPE=CELL;waid=265999123456:+265999123456\nEND:VCARD' } };
  assert.deepEqual(extractSharedContacts(one), [{ name: 'Jane Phiri', number: '265999123456' }]);
  assert.match(messageText(one), /Jane Phiri/);
  assert.match(messageText(one), /\+265999123456/);
  const ambiguous = { contactMessage: { displayName: 'Jane', vcard: 'BEGIN:VCARD\nFN:Jane\nTEL;TYPE=CELL:+265999123456\nTEL;TYPE=WORK:+26518881234\nEND:VCARD' } };
  assert.deepEqual(extractSharedContacts(ambiguous), []);
  const cards = { contactsArrayMessage: { contacts: [
    { displayName: 'Jane', vcard: 'BEGIN:VCARD\nFN:Jane\nTEL;TYPE=CELL:+265999123456\nEND:VCARD' },
  ] } };
  assert.deepEqual(extractSharedContacts(cards), [{ name: 'Jane', number: '265999123456' }]);
});

test('inbound: media without captions is retained as a readable inbound message', () => {
  assert.equal(messageText({ imageMessage: {} }), '[Incoming image attachment]');
  assert.equal(messageText({ videoMessage: { fileName: 'brief.mp4' } }), '[Incoming video attachment: brief.mp4]');
  assert.equal(messageText({ audioMessage: { ptt: true } }), '[Incoming audio message]');
  assert.equal(messageText({ ephemeralMessage: { message: { documentMessage: { fileName: 'quote.pdf' } } } }), '[Incoming document attachment: quote.pdf]');
});


test('inbound: only the verified Founder can pause and resume the organization by WhatsApp', async () => {
  let paused = false;
  const h = inboundHarness({
    runtimeControl: {
      get: async () => ({ paused, reason: paused ? 'Founder test pause' : null }),
      set: async (next, reason) => { paused = next; if (next) assert.equal(reason, 'maintenance window'); },
    },
  });
  await handleEvolutionWebhook(h.deps, evt(`${FOUNDER}@s.whatsapp.net`, 'PAUSE ALL maintenance window', 'P1'));
  assert.equal(paused, true);
  assert.match(h.replies.at(-1)!, /PAUSED/);
  await handleEvolutionWebhook(h.deps, evt(`${FOUNDER}@s.whatsapp.net`, 'PAUSE STATUS', 'P2'));
  assert.match(h.replies.at(-1)!, /PAUSED/);
  await handleEvolutionWebhook(h.deps, evt(`${FOUNDER}@s.whatsapp.net`, 'RESUME ALL', 'P3'));
  assert.equal(paused, false);
  assert.match(h.replies.at(-1)!, /RESUMED/);

  const stranger = inboundHarness({
    runtimeControl: {
      get: async () => ({ paused, reason: null }),
      set: async (next) => { paused = next; },
    },
  });
  const result = await handleEvolutionWebhook(stranger.deps, evt('265888000999@s.whatsapp.net', 'PAUSE ALL', 'P4'));
  assert.equal(paused, false);
  assert.equal(result.forwarded, 1);
  assert.equal(stranger.replies.length, 0);
});


test('outbox: global pause blocks new queues and stops already queued delivery', async () => {
  const previousPause = process.env.TAMBALA_PAUSE_ALL;
  const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.TAMBALA_PAUSE_ALL = 'true';
  try {
    const h = outboxHarness();
    await assert.rejects(
      queueMessage(h.deps, { roleId: 'ceo', agent: 'orchestrator', to: FOUNDER, text: 'Should not queue while paused', purpose: 'notify_founder' }),
      /paused/i,
    );
    assert.deepEqual(await processOutbox(h.deps), []);
    assert.equal(h.sent.length, 0);
  } finally {
    if (previousPause === undefined) delete process.env.TAMBALA_PAUSE_ALL;
    else process.env.TAMBALA_PAUSE_ALL = previousPause;
    if (previousKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
  }
});


test('Evolution provider history lookup filters by the exact WhatsApp JID and paginates', async () => {
  const oldUrl = process.env.EVOLUTION_API_URL;
  const oldKey = process.env.EVOLUTION_API_KEY;
  const oldInstance = process.env.EVOLUTION_INSTANCE;
  const mock = await mockEvolution((req, body) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/chat/findMessages/test-instance');
    const payload = JSON.parse(body);
    assert.equal(payload.where.key.remoteJid, '265888123456@s.whatsapp.net');
    assert.equal(typeof payload.page, 'number');
    return { status: 200, json: { messages: { total: 1, records: [{ key: { id: 'provider-1', fromMe: true, remoteJid: '265888123456@s.whatsapp.net' }, message: { conversation: 'Hello' }, messageTimestamp: 1794816000 }] } } };
  });
  process.env.EVOLUTION_API_URL = mock.url;
  process.env.EVOLUTION_API_KEY = 'test-key';
  process.env.EVOLUTION_INSTANCE = 'test-instance';
  try {
    const result = await findMessages('265888123456');
    assert.equal(result.complete, true);
    assert.equal(result.records.length, 1);
    assert.equal((result.records[0].key as Record<string, unknown>).id, 'provider-1');
    assert.equal(mock.seen.length, 1);
  } finally {
    mock.close();
    if (oldUrl === undefined) delete process.env.EVOLUTION_API_URL; else process.env.EVOLUTION_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.EVOLUTION_API_KEY; else process.env.EVOLUTION_API_KEY = oldKey;
    if (oldInstance === undefined) delete process.env.EVOLUTION_INSTANCE; else process.env.EVOLUTION_INSTANCE = oldInstance;
  }
});

test('Evolution provider history lookup treats an unknown response shape as incomplete', async () => {
  const oldUrl = process.env.EVOLUTION_API_URL;
  const oldKey = process.env.EVOLUTION_API_KEY;
  const oldInstance = process.env.EVOLUTION_INSTANCE;
  const mock = await mockEvolution(() => ({ status: 200, json: {} }));
  process.env.EVOLUTION_API_URL = mock.url;
  process.env.EVOLUTION_API_KEY = 'test-key';
  process.env.EVOLUTION_INSTANCE = 'test-instance';
  try {
    const result = await findMessages('265888123456');
    assert.equal(result.complete, false);
    assert.equal(result.records.length, 0);
  } finally {
    mock.close();
    if (oldUrl === undefined) delete process.env.EVOLUTION_API_URL; else process.env.EVOLUTION_API_URL = oldUrl;
    if (oldKey === undefined) delete process.env.EVOLUTION_API_KEY; else process.env.EVOLUTION_API_KEY = oldKey;
    if (oldInstance === undefined) delete process.env.EVOLUTION_INSTANCE; else process.env.EVOLUTION_INSTANCE = oldInstance;
  }
});


test('outbox: failed approval creation never leaves an unlinked pending customer message', async () => {
  for (const create of [
    async () => { throw new Error('approval table unavailable'); },
    async () => null,
  ]) {
    const h = outboxHarness({ approvals: { create } });
    const result = await queueMessage(h.deps, {
      ...sales,
      to: '0888 123 456',
      text: 'Hello, this is a test customer message.',
      purpose: 'followup',
      contactLabel: 'Test Lodge',
    });
    assert.equal(result.status, 'failed');
    assert.match(result.reason ?? '', /approval request could not be created/i);
    const row = await h.store.byId(result.id);
    assert.equal(row?.status, 'failed');
    assert.equal(row?.approval_id, null);
    assert.equal(h.store.rows.some((item) => item.number === FOUNDER), false);
    const outcomes = await processOutbox(h.deps);
    assert.equal(outcomes.some((item) => item.id === result.id && item.status === 'sent'), false);
    assert.equal(h.sent.some((item) => item.number === '265888123456'), false);
  }
});
