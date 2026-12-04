import { normalizePhone } from './phone.js';
import { EvolutionError } from './evolution.js';
import { FOUNDER_DAILY_LIMIT, decide, sendWindowOpen, type Purpose } from './policy.js';
import type { MessageRow, MessageStore } from './message-store.js';
import { localTime } from '../organization/workforce/schedule.js';
import { assertRuntimeActive, isRuntimePaused } from '../organization/runtime-control.js';

export class OutboxError extends Error {}

export interface OutboxDeps {
  store: MessageStore;
  now: () => Date;
  founderNumber: () => string | null;
  transport: {
    configured: () => boolean;
    sendText: (number: string, text: string) => Promise<{ id: string | null }>;
    sendDocument: (number: string, base64: string, fileName: string, caption: string) => Promise<{ id: string | null }>;
  };
  loadDocument: (id: string) => Promise<{ base64: string; fileName: string } | null>;
  markDocumentSent?: (id: string, sentAt: string) => Promise<void>;
  sign: (input: { roleId: string; kind: 'message'; subjectId: string; content: string }) => Promise<{ block: string; fingerprint: string | null }>;
  approvals: { create: (input: { actionType: string; summary: string; requestedByRoleId: string; riskLevel: 'low' | 'medium'; taskId: string | null; content: string; subjectType: string; subjectId: string }) => Promise<string | null> };
  senderLabel: (roleId: string) => string;
  /** Pause between customer sends, to look like a person rather than a script. Zero in tests. */
  pauseMs?: number;
  /** Minimum gap between customer sends, including across separate worker runs. */
  cooldownMs?: number;
  /** CRM/WhatsApp verification required for every first-contact outreach message. */
  verifyOutreachLead?: (number: string) => Promise<string | null>;
  /** Follow-ups are limited to existing CRM clients or leads previously contacted at this exact number. */
  verifyFollowupContact?: (number: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

export interface QueueInput {
  to: string; text: string; purpose: Purpose; roleId: string; agent: string;
  documentId?: string | null; taskId?: string | null; contactLabel?: string | null;
  /** Founder-originated messages are tagged for audit; every customer message requires persisted Founder approval. */
  founderApproved?: boolean;
  /** Server-only provenance from the qualified-prospect handoff; CRM and WhatsApp verification still run before approval is requested. */
  qualifiedProspectFirstContact?: boolean;
}
export interface QueueResult { id: string; status: MessageRow['status']; reason?: string; approvalId?: string | null }

/** Remove internal employee identities and workflow annotations from customer-facing copy. */
export function sanitizeCustomerMessage(value: string): string {
  const internalLine = /^\s*(?:by\s+(?:the\s+)?(?:ceo|chief executive officer|head of|director of)\b.*|(?:prepared|generated|drafted|sent)\s+by\b.*|(?:agent|role|employee|department|internal analysis|routing note|internal note|internal only|internal use only)\s*:\s*.*|(?:ceo|chief executive officer|head of [^|—–-]+|director of [^|—–-]+)\s*[|—–-]\s*TT[-\s]?\d{3}.*|(?:—|–|-{1,2})?\s*TT[-\s]?\d{3}\b.*)$/i;
  return value.split(/\r?\n/)
    .filter((line) => !internalLine.test(line) && !/^\s*reply\s+stop\s+to\s+opt\s+out[.!]*\s*$/i.test(line))
    .map((line) => line.replace(/\bTT[-\s]?\d{3}\b/gi, '').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const dayStartIso = (now: Date): string => {
  const lt = localTime(now);
  return new Date(`${lt.date}T00:00:00+02:00`).toISOString(); // Africa/Blantyre is a fixed UTC+2
};

export async function queueMessage(deps: OutboxDeps, input: QueueInput): Promise<QueueResult> {
  await assertRuntimeActive();
  const to = normalizePhone(input.to);
  if (!to) throw new OutboxError(`"${input.to}" is not a valid phone number. Use international format, e.g. +265888123456.`);
  const now = deps.now();
  const outreachCopy = input.purpose === 'outreach';
  if (outreachCopy && /\[(?:name|company|business(?: name)?|contact(?: name)?|recipient)\]|\{\{\s*(?:name|company|business(?:_name)?|contact(?:_name)?)\s*\}\}|(?:^|[\s,])(?:hi|hello)\s+name\b/i.test(input.text)) {
    throw new OutboxError('First-contact message contains an unresolved placeholder. No customer message was queued.');
  }
  if (outreachCopy && /\b(?:we|our team)\s+(?:have|has|had)\s+(?:helped|worked with|served|built|delivered|supported|generated|increased|grown|achieved)\b|\bwe['’]ve\s+(?:helped|worked with|served|built|delivered|supported|generated|increased|grown|achieved)\b/i.test(input.text)) {
    throw new OutboxError('First-contact message contains an unverified past-work or results claim. Remove it unless approved portfolio evidence supports it.');
  }
  let verifiedContactLabel = input.contactLabel?.trim() || null;
  const founder = deps.founderNumber();
  const blocked = await deps.store.blockedNumbers();
  const base = decide({ to, purpose: input.purpose, agent: input.agent, text: input.text, hasDocument: Boolean(input.documentId) }, { founderNumber: founder, blocked });
  if (outreachCopy) {
    // Every first-contact message must match a real CRM lead and a WhatsApp-registered number.
    // The server-only flag additionally proves that the request came from the qualified-prospect workflow.
    if (input.qualifiedProspectFirstContact &&
      (input.agent !== 'outreach' || input.roleId !== 'director-sales-business-development' || !input.taskId)) {
      throw new OutboxError('Autonomous first-contact verification is restricted to the qualified Outreach workflow.');
    }
    if (base.verdict !== 'block') {
      if (!deps.verifyOutreachLead) throw new OutboxError('The CRM/WhatsApp verification service is unavailable; no customer message was queued.');
      const verified = await deps.verifyOutreachLead(to);
      if (!verified) throw new OutboxError('First-contact outreach requires a matching CRM lead with a verified WhatsApp number.');
      verifiedContactLabel = verified;
    }
  }
  if (input.purpose === 'followup' && base.audience === 'client') {
    if (!deps.verifyFollowupContact || !(await deps.verifyFollowupContact(to))) {
      throw new OutboxError('Follow-up requires an existing CRM client or a lead with a provider-confirmed prior message to this exact number.');
    }
  }
  const customerCopy = base.audience === 'client' ? sanitizeCustomerMessage(input.text.trim()) : input.text.trim();
  if (base.audience === 'client' && customerCopy.length < 2) throw new OutboxError('The customer message contains no usable business content after internal notes were removed.');
  const text = customerCopy;

  const row = await deps.store.add({
    direction: 'out', number: to, audience: base.audience, purpose: input.purpose, from_role_id: input.roleId, text,
    document_id: input.documentId ?? null, approval_id: null, status: 'queued', reason: null, provider_message_id: null,
    attempts: 0, task_id: input.taskId ?? null, signature: null, contact_label: verifiedContactLabel, created_at: now.toISOString(), sent_at: null,
  });

  if (base.verdict === 'block') { await deps.store.update(row.id, { status: 'blocked', reason: base.reason }); return { id: row.id, status: 'blocked', reason: base.reason }; }
  if (base.audience === 'client') {
    if (await countSame(deps.store, row.id, to, text, new Date(now.getTime() - 24 * 3_600_000).toISOString())) {
      await deps.store.update(row.id, { status: 'blocked', reason: 'The same message was already prepared or sent to this number in the last 24 hours.' });
      return { id: row.id, status: 'blocked', reason: 'duplicate' };
    }
  }

  const stamp = await deps.sign({ roleId: input.roleId, kind: 'message', subjectId: row.id, content: `to ${to}${input.documentId ? ` +document ${input.documentId}` : ''}\n${text}` });
  const patch: Partial<MessageRow> = { signature: stamp.fingerprint };

  if (base.audience === 'founder') {
    // Messages to the Founder carry who sent them and their signature, so he knows exactly who is talking.
    patch.text = `[${deps.senderLabel(input.roleId)}]\n${text}\n\n${stamp.block}`;
    await deps.store.update(row.id, patch);
    return { id: row.id, status: 'queued' };
  }

  if (input.founderApproved && input.roleId === 'founder') {
    await deps.store.update(row.id, { ...patch, status: 'queued', approval_id: null, reason: null });
    return { id: row.id, status: 'queued' };
  }

  let approvalId: string | null = null;
  try {
    approvalId = await deps.approvals.create({
      actionType: 'send_whatsapp_message',
      summary: `Customer WhatsApp message to ${verifiedContactLabel || to}`,
      requestedByRoleId: input.roleId,
      riskLevel: 'low',
      taskId: input.taskId ?? null,
      content: text,
      subjectType: 'outbox_message',
      subjectId: row.id,
    });
    if (!approvalId) throw new Error('Approval service did not return an approval ID.');
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Founder approval could not be created.';
    await deps.store.update(row.id, { ...patch, status: 'failed', reason: `Founder approval request could not be created: ${reason}` });
    return { id: row.id, status: 'failed', reason: `Founder approval request could not be created: ${reason}` };
  }

  await deps.store.update(row.id, { ...patch, status: 'pending_approval', approval_id: approvalId, reason: null });
  const approvalCode = approvalId.replace(/-/g, '').slice(0, 6).toLowerCase();
  const founderNumber = deps.founderNumber();
  if (founderNumber) {
    const noticeText = `Founder approval required for a customer WhatsApp message to ${verifiedContactLabel || to}. Reply YES ${approvalCode} to approve or NO ${approvalCode} to reject.\n\n${text}`;
    const notice = await deps.store.add({
      direction: 'out', number: founderNumber, audience: 'founder', purpose: 'notify_founder',
      from_role_id: input.roleId, text: noticeText, document_id: null, approval_id: approvalId,
      status: 'queued', reason: null, provider_message_id: null, attempts: 0,
      task_id: input.taskId ?? null, signature: stamp.fingerprint, contact_label: verifiedContactLabel,
      created_at: now.toISOString(), sent_at: null,
    });
    await deps.store.update(notice.id, {
      text: `[${deps.senderLabel(input.roleId)}]\n${noticeText}\n\n${stamp.block}`,
    });
  }
  return { id: row.id, status: 'pending_approval', approvalId };
}

/** Looks for an earlier identical message, ignoring the row we just added. */
async function countSame(store: MessageStore, selfId: string, to: string, text: string, sinceIso: string): Promise<boolean> {
  const rows = await store.recent(200);
  return rows.some((r) => r.id !== selfId && r.direction === 'out' && r.number === to && r.text === text && r.created_at >= sinceIso && ['pending_approval', 'queued', 'sent'].includes(r.status));
}

export async function onApprovalDecided(deps: OutboxDeps, messageId: string, decision: 'approved' | 'rejected', note: string | null): Promise<void> {
  const row = await deps.store.byId(messageId);
  if (!row || row.status !== 'pending_approval') return;
  if (decision === 'approved') await deps.store.update(messageId, { status: 'queued', reason: null });
  else await deps.store.update(messageId, { status: 'rejected', reason: note || 'Rejected by the Founder.' });
}

export interface SendOutcome { id: string; status: 'sent' | 'failed' | 'waiting' | 'blocked'; reason?: string }

/** Send what is queued, respecting the sending window, daily caps, opt-outs and retries. */
export async function processOutbox(deps: OutboxDeps, max = 10): Promise<SendOutcome[]> {
  if (await isRuntimePaused()) return [];
  const out: SendOutcome[] = [];
  const now = deps.now();
  const since = dayStartIso(now);
  const blocked = await deps.store.blockedNumbers();
  const counts = { founder: await deps.store.sentSince(since, 'founder') };
  let sentClient = 0;
  let clientAttempted = 0;

  for (const row of await deps.store.queued(max)) {
    const wait = async (reason: string) => { await deps.store.update(row.id, { status: 'queued', claimed_at: null, reason }); out.push({ id: row.id, status: 'waiting', reason }); };
    if (!row.number) { await deps.store.update(row.id, { status: 'failed', claimed_at: null, reason: 'No destination number is available.' }); out.push({ id: row.id, status: 'failed', reason: 'No destination number is available.' }); continue; }
    if (!deps.transport.configured()) { await wait('WhatsApp is not configured yet.'); continue; }
    if (row.audience === 'client') {
      // Legacy or manually inserted queue rows must never bypass the persisted Founder approval.
      if (row.from_role_id !== 'founder' && !row.approval_id) {
        await wait('Founder approval record is missing; customer delivery is held for review.');
        continue;
      }
      if (blocked.has(row.number)) { await deps.store.update(row.id, { status: 'blocked', claimed_at: null, reason: 'This number opted out before the message was sent.' }); out.push({ id: row.id, status: 'blocked' }); continue; }
      if (!sendWindowOpen(now)) { await wait('Outside the sending window (Mon-Sat 07:30-19:30). It will go out when the window opens.'); continue; }
      const cooldownMs = Math.max(0, deps.cooldownMs ?? deps.pauseMs ?? 0);
      if (cooldownMs > 0) {
        const latest = (await deps.store.recent(200)).find((message) => message.direction === 'out' && message.audience === 'client' && message.status === 'sent' && message.sent_at);
        const sentAt = latest?.sent_at ? new Date(latest.sent_at).getTime() : 0;
        const remaining = sentAt ? cooldownMs - (now.getTime() - sentAt) : 0;
        if (remaining > 0) { await wait(`Customer-send cooldown active. Try again in about ${Math.ceil(remaining / 1000)} seconds.`); continue; }
      }
      if (clientAttempted >= 1) { await wait('One customer message per outbox pass; the rest will be picked up by the next scheduler cycle.'); continue; }
    } else if (counts.founder >= FOUNDER_DAILY_LIMIT()) { await wait('Daily limit of messages to the Founder reached.'); continue; }

    try {
      if (row.audience === 'client') clientAttempted += 1;
      if (row.audience === 'client' && sentClient > 0 && deps.pauseMs) await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(deps.pauseMs);
      let result: { id: string | null };
      if (row.document_id) {
        const doc = await deps.loadDocument(row.document_id);
        if (!doc) throw new EvolutionError('The attached document could not be found.', false);
        result = await deps.transport.sendDocument(row.number, doc.base64, doc.fileName, row.text);
      } else result = await deps.transport.sendText(row.number, row.text);
      const sentAt = deps.now().toISOString();
      await deps.store.update(row.id, { status: 'sent', claimed_at: null, provider_message_id: result.id, sent_at: sentAt, attempts: row.attempts + 1, reason: null });
      let documentWarning: string | undefined;
      if (row.document_id && deps.markDocumentSent) {
        try { await deps.markDocumentSent(row.document_id, sentAt); }
        catch (error) { documentWarning = 'Message was sent, but the document status could not be updated: ' + (error instanceof Error ? error.message : 'unknown error'); }
      }
      if (row.audience === 'client') sentClient += 1; else counts.founder += 1;
      out.push({ id: row.id, status: 'sent', ...(documentWarning ? { reason: documentWarning } : {}) });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Send failed.';
      const retryable = error instanceof EvolutionError ? error.retryable : false;
      const attempts = row.attempts + 1;
      const final = !retryable || attempts >= 3;
      await deps.store.update(row.id, { attempts, status: final ? 'failed' : 'queued', claimed_at: null, reason: message.slice(0, 300) });
      out.push({ id: row.id, status: final ? 'failed' : 'waiting', reason: message });
    }
  }
  return out;
}
