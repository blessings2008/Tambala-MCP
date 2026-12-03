import { jidToNumber, maskNumber, normalizePhone, normalizePhoneFromLabel } from './phone.js';
import { OPT_OUT_PATTERN } from './policy.js';
import type { MessageRow, MessageStore } from './message-store.js';

export interface InboundDeps {
  store: MessageStore;
  now: () => Date;
  founderNumber: () => string | null;
  instance: () => string | null;
  /** Direct reply on the wire (opt-out confirmations, help text). Never used for sales messages. */
  reply: (number: string, text: string) => Promise<void>;
  /** Message the Founder through the normal, signed, rate-limited path. */
  tellFounder: (text: string) => Promise<void>;
  contactLookup: (number: string) => Promise<string | null>;
  recordSharedContact?: (input: { senderNumber: string; senderLabel: string | null; contact: SharedWhatsAppContact; message: MessageRow }) => Promise<string | null>;
  approvals: {
    pending: () => Promise<{ id: string; summary: string }[]>;
    decide: (idPrefix: string, decision: 'approved' | 'rejected', note: string) => Promise<{ ok: boolean; message: string }>;
  };
  /** Route ordinary messages from the verified Founder number into the CEO workflow. */
  handleFounderInstruction?: (envelope: FounderMessageEnvelope) => Promise<string>;
  demoteTrustForNumber?: (number: string, reason: string) => Promise<void>;
  recordQuotationAcceptance?: (outbound: MessageRow, inbound: MessageRow, customerText: string) => Promise<boolean>;
  /** Keep CRM stage and next-contact date aligned with meaningful customer replies. */
  reconcileCustomerReply?: (input: { number: string; intent: CustomerReplyIntent; text: string; receivedAt: string; acceptanceRecorded: boolean }) => Promise<void>;
  /** Create or update a Customer Relations ticket for actionable messages from known clients. */
  routeCustomerServiceMessage?: (input: { number: string; text: string; message: MessageRow }) => Promise<string | null>;
  /** Generate and queue a contextual reply for a verified CRM contact. */
  autoRespond?: (input: { number: string; text: string; label: string | null; intent: CustomerReplyIntent; message: MessageRow; serviceTicket: string | null }) => Promise<void>;
  runtimeControl?: {
    get: () => Promise<{ paused: boolean; reason: string | null }>;
    set: (paused: boolean, reason: string | null) => Promise<void>;
  };
}

export interface FounderMessageEnvelope {
  message_id: string;
  channel: 'whatsapp';
  direction: 'inbound';
  sender: { name: string | null; phone: string };
  recipient: { role_id: 'ceo'; title: 'Chief Executive Officer' };
  message_type: 'founder_instruction';
  priority: 'normal' | 'high';
  content: { text: string; attachments: string[] };
  routing: { assigned_by: 'inbound_gateway'; department: null; capability_id: null };
  status: 'received';
  received_at: string;
}

export interface InboundSummary { stored: number; duplicates: number; optOuts: number; founderCommands: number; routedToOrganization: number; forwarded: number; unresolved: number; ignored: number }

export interface SharedWhatsAppContact {
  name: string | null;
  number: string;
}

export function extractSharedContacts(message: Record<string, unknown> | undefined): SharedWhatsAppContact[] {
  if (!message) return [];
  let current = message;
  for (let depth = 0; depth < 4; depth += 1) {
    const wrapper = ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'documentWithCaptionMessage']
      .map((key) => current[key] as { message?: Record<string, unknown> } | undefined)
      .find((item) => item?.message);
    if (!wrapper?.message) break;
    current = wrapper.message;
  }
  const cards: Array<{ displayName?: unknown; vcard?: unknown }> = [];
  const single = current.contactMessage as { displayName?: unknown; vcard?: unknown } | undefined;
  if (single && typeof single === 'object') cards.push(single);
  const multiple = current.contactsArrayMessage as { contacts?: unknown } | undefined;
  if (Array.isArray(multiple?.contacts)) {
    for (const item of multiple.contacts) {
      if (item && typeof item === 'object') cards.push(item as { displayName?: unknown; vcard?: unknown });
    }
  }
  const result: SharedWhatsAppContact[] = [];
  for (const card of cards) {
    const vcard = typeof card.vcard === 'string' ? card.vcard : '';
    const fn = vcard.match(/^FN(?:;[^:]*)?:(.+)$/im)?.[1]?.trim();
    const name = (typeof card.displayName === 'string' && card.displayName.trim()) || fn || null;
    const candidates = new Set<string>();
    const rawCandidates = new Set<string>();
    const waids = [...vcard.matchAll(/waid=(\\+?\\d{8,15})/gi)].map((match) => match[1]);
    for (const value of waids) {
      const normalized = normalizePhone(value);
      if (normalized) {
        candidates.add(normalized);
        rawCandidates.add(normalized);
      }
    }
    const telLines = [...vcard.matchAll(/^TEL(?:;[^:]*)?:(.+)$/gim)].map((match) => match[1].trim());
    for (const value of telLines) {
      const normalized = normalizePhoneFromLabel(value);
      const rawDigits = value.replace(/\\D/g, '');
      if (normalized) candidates.add(normalized);
      if (normalized || rawDigits) rawCandidates.add(normalized ?? rawDigits);
    }
    // Do not pick the one valid mobile out of a card that also contains another
    // number (for example, a landline). Multiple published numbers are ambiguous.
    if (candidates.size === 1 && rawCandidates.size === 1) result.push({ name, number: [...candidates][0] });
  }
  return result;
}

interface RawMessage { key?: { remoteJid?: unknown; remoteJidAlt?: unknown; fromMe?: unknown; id?: unknown; participant?: unknown }; pushName?: unknown; message?: Record<string, unknown>; senderPn?: unknown }

/** Extract WhatsApp's quoted-message stanza ID when the sender explicitly replied to a message. */
export function quotedProviderMessageId(message: Record<string, unknown> | undefined): string | null {
  if (!message) return null;
  let current = message;
  for (let depth = 0; depth < 4; depth += 1) {
    const contextContainers = [current.extendedTextMessage, current.imageMessage, current.videoMessage, current.documentMessage, current.audioMessage, current.buttonsResponseMessage, current.listResponseMessage, current.templateButtonReplyMessage];
    for (const value of contextContainers) {
      if (!value || typeof value !== 'object') continue;
      const context = (value as Record<string, unknown>).contextInfo;
      if (!context || typeof context !== 'object') continue;
      const stanzaId = (context as Record<string, unknown>).stanzaId;
      if (typeof stanzaId === 'string' && stanzaId.trim()) return stanzaId.trim();
    }
    const wrapper = ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'documentWithCaptionMessage'].map((key) => current[key] as { message?: Record<string, unknown> } | undefined).find((item) => item?.message);
    if (!wrapper?.message) break;
    current = wrapper.message;
  }
  return null;
}

export function messageText(message: Record<string, unknown> | undefined, depth = 0): string {
  if (!message || depth > 3) return '';
  // Evolution can wrap messages in ephemeral/view-once containers.
  for (const wrapper of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'documentWithCaptionMessage']) {
    const wrapped = message[wrapper] as { message?: Record<string, unknown> } | undefined;
    if (wrapped?.message) return messageText(wrapped.message, depth + 1);
  }
  const ext = message.extendedTextMessage as { text?: unknown } | undefined;
  const candidates: unknown[] = [message.conversation, ext?.text];
  for (const kind of ['imageMessage', 'videoMessage', 'documentMessage'] as const) {
    const media = message[kind] as { caption?: unknown; fileName?: unknown } | undefined;
    if (!media) continue;
    const caption = typeof media.caption === 'string' ? media.caption.trim() : '';
    const fileName = typeof media.fileName === 'string' ? media.fileName.trim().slice(0, 120) : '';
    candidates.push(caption || '[Incoming ' + kind.replace('Message', '') + ' attachment' + (fileName ? ': ' + fileName : '') + ']');
  }
  if (message.audioMessage) candidates.push('[Incoming audio message]');
  if (message.stickerMessage) candidates.push('[Incoming sticker]');
  if (message.locationMessage || message.liveLocationMessage) candidates.push('[Incoming location share]');
  if (message.contactMessage || message.contactsArrayMessage) {
    const contacts = extractSharedContacts(message);
    candidates.push(contacts.length
      ? contacts.map((contact) => `[Shared contact: ${contact.name ?? 'Name not supplied'} | +${contact.number}]`).join('; ')
      : '[Incoming contact card: no single unambiguous phone number could be extracted]');
  }
  const pick = candidates.find((v) => typeof v === 'string' && v.trim());
  return typeof pick === 'string' ? pick.trim().slice(0, 2000) : '';
}

/** Newer WhatsApp builds hide the phone behind an @lid id. Use the real number when Evolution supplies it. */
export function senderNumber(m: RawMessage): string | null {
  return jidToNumber(m.key?.remoteJid) ?? jidToNumber(m.key?.remoteJidAlt) ?? jidToNumber(m.senderPn) ?? normalizePhone(typeof m.senderPn === 'string' ? m.senderPn.replace(/@.*$/, '') : '');
}

const COMMAND_YES = /^\s*(yes|approve|ok)\s+([0-9a-f]{6})\s*$/i;
const COMMAND_NO = /^\s*(no|reject)\s+([0-9a-f]{6})\s*(.*)$/is;

export type CustomerReplyIntent = 'accepted' | 'interested' | 'not_interested' | 'deferred' | 'question' | 'other';

/** Deterministic triage for customer replies; informs the Founder but never sends an unapproved sales response. */
export function classifyCustomerReply(value: string): CustomerReplyIntent {
  const text = value.trim().toLowerCase();
  if (/\b(?:we|i)\s+(?:formally\s+)?accept(?:\s+the)?\s+(?:quote|quotation|proposal)\b|\baccept(?:ed)?\s+(?:the\s+)?(?:quote|quotation|proposal)\b|\bgo ahead with (?:the )?(?:quote|quotation|proposal|project)\b|\bproceed with (?:the )?(?:quote|quotation|proposal|project)\b|\bwe agree to the quotation\b/.test(text)) return 'accepted';
  if (/^(?:dear client|thank you for contacting|this is .{0,80}(?:hotel|business line))\b|please let us know how we can help|we are excited to hear from you|automated (?:reply|response)|out of office|we have received your message/.test(text)) return 'other';
  if (/\b(not interested|no thanks|not for us|we are not interested|don't need|dont need)\b/.test(text)) return 'not_interested';
  if (/\b(would like to explore your support|looking at strengthening (?:our )?brands|exploring a possible working relationship|we are interested in|seeking support in|request (?:a )?(?:proposal|quotation))\b/.test(text)) return 'interested';
  if (/\b(early next year|next quarter|confirm\s+next week|will confirm\s+next week|when (?:we|i) need|when need be|not in a position to make (?:any )?commitments|already have (?:someone|a team)|we already have (?:the )?website and (?:other )?digital plat\s*forms)\b/.test(text)) return 'deferred';
  if (/\b(interested|sounds good|good idea|initial would be good|have a meeting|hv a meeting|send (?:me )?(?:the )?(?:quote|quotation|details|proposal)|let's talk|lets talk|call me|contact me|discuss(?: further)?|try to meet|let's meet|lets meet|will advise (?:the )?date|talk to him|talk to her|talk to them|we can meet)\b/.test(text)) return 'interested';
  if (/[?]/.test(text) || /^\s*(what|how|when|where|who|why|which|can|could|would|do|does|is|are|please explain)\b/.test(text)) return 'question';
  return 'other';
}

export async function handleEvolutionWebhook(deps: InboundDeps, payload: unknown): Promise<InboundSummary> {
  const summary: InboundSummary = { stored: 0, duplicates: 0, optOuts: 0, founderCommands: 0, routedToOrganization: 0, forwarded: 0, unresolved: 0, ignored: 0 };
  const body = payload as { event?: unknown; instance?: unknown; data?: unknown };
  const event = typeof body?.event === 'string' ? body.event.toLowerCase().replace(/_/g, '.') : '';
  if (event !== 'messages.upsert') { summary.ignored += 1; return summary; }
  const expected = deps.instance();
  if (expected && typeof body.instance === 'string' && body.instance !== expected) { summary.ignored += 1; return summary; }

  const items = (Array.isArray(body.data) ? body.data : [body.data]).filter(Boolean) as RawMessage[];
  const founder = deps.founderNumber();
  for (const m of items.slice(0, 20)) {
    if (m.key?.fromMe === true || m.key?.fromMe === 'true') { summary.ignored += 1; continue; } // our own outgoing echo
    const text = messageText(m.message);
    const providerId = typeof m.key?.id === 'string' ? m.key.id : null;
    if (!text) { summary.ignored += 1; continue; }
    if (providerId && (await deps.store.inboundByProviderId(providerId))) { summary.duplicates += 1; continue; }
    const number = senderNumber(m);
    const label = number ? await deps.contactLookup(number).catch(() => null) : null;
    const pushName = typeof m.pushName === 'string' ? m.pushName.slice(0, 60) : null;

    const receivedMessage = await deps.store.add({
      direction: 'in', number, audience: null, purpose: 'inbound', from_role_id: null, text, document_id: null, approval_id: null,
      status: 'received', reason: number ? null : 'WhatsApp did not reveal this sender’s phone number.', provider_message_id: providerId, attempts: 0,
      task_id: null, signature: null, contact_label: label ?? pushName, created_at: deps.now().toISOString(), sent_at: null,
    });
    summary.stored += 1;
    const sharedContacts = extractSharedContacts(m.message);
    if (sharedContacts.length) {
      if (number) {
        for (const contact of sharedContacts) {
          const outcome = await deps.recordSharedContact?.({ senderNumber: number, senderLabel: label ?? pushName, contact, message: receivedMessage }).catch(() => null);
          await deps.tellFounder(`Shared contact from ${label ?? pushName ?? maskNumber(number)}: ${contact.name ?? 'Name not supplied'} (+${contact.number}). ${outcome ?? 'The contact was extracted but could not be safely linked to a CRM record.'}`).catch(() => undefined);
        }
      } else {
        await deps.tellFounder('A WhatsApp contact card arrived, but the sender number could not be identified. The contact was not linked to a CRM record.').catch(() => undefined);
      }
      summary.forwarded += 1;
      continue;
    }
    if (!number) { summary.unresolved += 1; continue; }

    if (number !== founder && /\b(complaint|complain|spam|report you|report this number|unprofessional|harassment)\b/i.test(text)) {
      await deps.demoteTrustForNumber?.(number, 'Customer complaint or spam report').catch(() => undefined);
      await deps.tellFounder(`${label ?? maskNumber(number)} sent a complaint or spam-related message. Employee standing approvals linked to the latest outbound contact have been demoted.`).catch(() => undefined);
    }

    if (number !== founder && OPT_OUT_PATTERN.test(text)) {
      await deps.demoteTrustForNumber?.(number, 'Customer STOP/opt-out request').catch(() => undefined);
      await deps.store.addBlock(number, 'Customer replied STOP');
      await deps.reply(number, 'You have been unsubscribed and will not receive more messages from Tambala Technologies. Sorry to see you go.').catch(() => undefined);
      await deps.tellFounder(`${label ?? maskNumber(number)} replied STOP and has been added to the do-not-contact list.`).catch(() => undefined);
      summary.optOuts += 1; continue;
    }

    if (founder && number === founder) {
      const yes = text.match(COMMAND_YES); const no = text.match(COMMAND_NO);
      if (yes) { const r = await deps.approvals.decide(yes[2].toLowerCase(), 'approved', 'Approved by WhatsApp'); await deps.reply(number, r.message).catch(() => undefined); summary.founderCommands += 1; continue; }
      if (no) { const r = await deps.approvals.decide(no[2].toLowerCase(), 'rejected', no[3].trim() || 'Rejected by WhatsApp'); await deps.reply(number, r.message).catch(() => undefined); summary.founderCommands += 1; continue; }
      if (/^\s*(pending|list|status)\s*$/i.test(text)) {
        const list = await deps.approvals.pending();
        await deps.reply(number, list.length ? `${list.length} waiting:\n${list.slice(0, 8).map((a) => `${a.id.slice(0, 6)} · ${a.summary.slice(0, 70)}`).join('\n')}\n\nReply YES <code> or NO <code> <reason>.` : 'Nothing is waiting for you.').catch(() => undefined);
        summary.founderCommands += 1; continue;
      }
      if (deps.runtimeControl && /^\s*pause\s+all(?:\s+(.+))?\s*$/i.test(text)) {
        const match = text.match(/^\s*pause\s+all(?:\s+(.+))?\s*$/i)!;
        await deps.runtimeControl.set(true, match[1]?.trim() || 'Paused by Founder via WhatsApp');
        await deps.reply(number, 'Tambala organization is now PAUSED. AI requests, duty execution and WhatsApp outbox delivery are blocked until you send RESUME ALL.').catch(() => undefined);
        summary.founderCommands += 1; continue;
      }
      if (deps.runtimeControl && /^\s*resume\s+all\s*$/i.test(text)) {
        await deps.runtimeControl.set(false, null);
        await deps.reply(number, 'Tambala organization has been RESUMED. Normal duties and approved message delivery may continue.').catch(() => undefined);
        summary.founderCommands += 1; continue;
      }
      if (deps.runtimeControl && /^\s*pause\s+status\s*$/i.test(text)) {
        const state = await deps.runtimeControl.get();
        await deps.reply(number, state.paused ? `Tambala is PAUSED. Reason: ${state.reason ?? 'Founder pause'}.` : 'Tambala is RUNNING.').catch(() => undefined);
        summary.founderCommands += 1; continue;
      }
      if (deps.handleFounderInstruction) {
        const receivedAt = deps.now().toISOString();
        const envelope: FounderMessageEnvelope = {
          message_id: providerId ?? ('wa-' + receivedAt.replace(/[^0-9]/g, '').slice(0, 14)),
          channel: 'whatsapp',
          direction: 'inbound',
          sender: { name: pushName ?? 'Founder / Bless', phone: number },
          recipient: { role_id: 'ceo', title: 'Chief Executive Officer' },
          message_type: 'founder_instruction',
          priority: /\b(urgent|urgently|asap|immediately|critical)\b/i.test(text) ? 'high' : 'normal',
          content: { text, attachments: text.startsWith('[Incoming ') ? [text] : [] },
          routing: { assigned_by: 'inbound_gateway', department: null, capability_id: null },
          status: 'received',
          received_at: receivedAt,
        };
        const response = await deps.handleFounderInstruction(envelope);
        await deps.reply(number, response).catch(() => undefined);
        summary.routedToOrganization += 1;
        continue;
      }
      await deps.reply(number, 'Commands: YES <code> to approve, NO <code> <reason> to reject, PENDING to list what is waiting.').catch(() => undefined);
      summary.founderCommands += 1; continue;
    }

    const intent = classifyCustomerReply(text);
    const received = receivedMessage;
    const quotedProviderId = quotedProviderMessageId(m.message);
    const since = new Date(deps.now().getTime() - 90 * 86_400_000).toISOString();
    let attributedTo: MessageRow | null = quotedProviderId
      ? await deps.store.outboundByProviderId(quotedProviderId).catch(() => null)
      : null;
    if (attributedTo && attributedTo.number?.replace(/\D/g, '') !== number.replace(/\D/g, '')) attributedTo = null;
    // Exact quoted-message context wins; only fall back when it is absent or unknown.
    if (!attributedTo && intent === 'accepted') attributedTo = await deps.store.latestSentTo(number, since, true);
    if (!attributedTo) attributedTo = await deps.store.latestSentTo(number, since);
    if (received?.direction === 'in' && received.number === number) {
      await deps.store.update(received.id, { reply_to_message_id: attributedTo?.id ?? null, reply_intent: intent });
    }
    const serviceTicket = await deps.routeCustomerServiceMessage?.({ number, text, message: received })
      .catch((error) => {
        console.error('Customer service routing failed:', error instanceof Error ? error.message : error);
        return null;
      }) ?? null;
    let acceptanceRecorded = false;
    if (intent === 'accepted' && attributedTo?.document_id && deps.recordQuotationAcceptance) {
      acceptanceRecorded = await deps.recordQuotationAcceptance(attributedTo, received, text).catch(() => false);
    }
    await deps.reconcileCustomerReply?.({ number, intent, text, receivedAt: received.created_at, acceptanceRecorded })
      .catch((error) => console.error('Customer reply CRM reconciliation failed:', error instanceof Error ? error.message : error));
    await deps.autoRespond?.({ number, text, label: label ?? pushName, intent, message: received, serviceTicket })
      .catch((error) => console.error('Automatic customer reply failed:', error instanceof Error ? error.message : error));
    const attribution = attributedTo
      ? ` Linked to outbound message ${attributedTo.id} (employee ${attributedTo.from_role_id ?? 'unavailable'}).`
      : ' No matching sent customer message was found in the last 90 days.';
    const acceptance = intent === 'accepted'
      ? (acceptanceRecorded ? ' Explicit quotation acceptance recorded.' : ' Acceptance wording received, but no matching sent quotation could be verified; no quote was marked accepted.')
      : '';
    await deps.tellFounder(`Reply from ${label ?? pushName ?? maskNumber(number)} [${intent.replace('_', ' ')}]:\n"${text.slice(0, 400)}"${attribution}${acceptance}${serviceTicket ? ' ' + serviceTicket : ''}`).catch(() => undefined);
    summary.forwarded += 1;
  }
  return summary;
}
