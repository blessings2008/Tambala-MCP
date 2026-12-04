import { randomUUID } from 'node:crypto';
import { supabaseInsert, supabaseSelect, supabaseUpdate } from '../lib/supabase.js';

export type MeetingStatus = 'scheduled' | 'awaiting_confirmation' | 'completed' | 'missed' | 'rescheduled' | 'cancelled';
export type MeetingType = 'call' | 'video_call' | 'in_person' | 'other';
export type MeetingOutcome = 'completed' | 'missed' | 'rescheduled' | 'cancelled';

export type OrganizationMeeting = {
  id: string;
  title: string;
  meeting_type: MeetingType;
  customer_name: string;
  customer_phone: string | null;
  lead_id: string | null;
  assigned_role_id: string | null;
  created_by_role_id: string | null;
  scheduled_at: string;
  timezone: string;
  status: MeetingStatus;
  outcome_notes: string | null;
  confirmation_evidence: unknown[];
  confirmed_by_role_id: string | null;
  confirmed_at: string | null;
  rescheduled_to: string | null;
  source: 'manual' | 'whatsapp' | 'calendar' | 'import';
  source_reference: string | null;
  created_at: string;
  updated_at: string;
};

export function meetingStatusAfterDueCheck(status: MeetingStatus, scheduledAt: string, now: Date = new Date()): MeetingStatus {\n  return status === 'scheduled' && Date.parse(scheduledAt) <= now.getTime() ? 'awaiting_confirmation' : status;\n}\n\nexport function validateMeetingOutcome(input: { status: MeetingStatus; scheduledAt: string; outcome: MeetingOutcome; notes: string; rescheduledTo?: string }, now: Date = new Date()): void {\n  if (input.status !== 'awaiting_confirmation') throw new Error('Meeting must be awaiting confirmation before an outcome can be recorded.');\n  if (Date.parse(input.scheduledAt) > now.getTime()) throw new Error('The scheduled time has not passed.');\n  if (input.notes.trim().length < 10) throw new Error('Add at least 10 characters of outcome notes.');\n  if (input.outcome === 'rescheduled') {\n    const next = input.rescheduledTo ? Date.parse(input.rescheduledTo) : NaN;\n    if (!Number.isFinite(next) || next <= now.getTime()) throw new Error('A rescheduled meeting requires a valid future date/time.');\n  }\n}\n\nfunction requireFutureOrValidIso(value: string, label: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`${label} must be a valid ISO-8601 date/time.`);
  return date.toISOString();
}

async function recordEvent(input: {
  meetingId: string;
  eventType: string;
  fromStatus?: MeetingStatus | null;
  toStatus: MeetingStatus;
  actorRoleId?: string | null;
  details?: Record<string, unknown>;
}): Promise<void> {
  await supabaseInsert('organization_meeting_events', {
    meeting_id: input.meetingId,
    event_type: input.eventType,
    from_status: input.fromStatus ?? null,
    to_status: input.toStatus,
    actor_role_id: input.actorRoleId ?? null,
    details: input.details ?? {},
  });
}

export async function createOrganizationMeeting(input: {
  title: string;
  meetingType?: MeetingType;
  customerName: string;
  customerPhone?: string | null;
  leadId?: string | null;
  assignedRoleId?: string | null;
  createdByRoleId: string;
  scheduledAt: string;
  timezone?: string;
  source?: OrganizationMeeting['source'];
  sourceReference?: string | null;
}): Promise<OrganizationMeeting> {
  const scheduledAt = requireFutureOrValidIso(input.scheduledAt, 'scheduledAt');
  const row = await supabaseInsert<OrganizationMeeting>('organization_meetings', {
    id: randomUUID(),
    title: input.title.trim(),
    meeting_type: input.meetingType ?? 'call',
    customer_name: input.customerName.trim(),
    customer_phone: input.customerPhone?.trim() || null,
    lead_id: input.leadId ?? null,
    assigned_role_id: input.assignedRoleId ?? null,
    created_by_role_id: input.createdByRoleId,
    scheduled_at: scheduledAt,
    timezone: input.timezone ?? 'Africa/Blantyre',
    status: 'scheduled',
    source: input.source ?? 'manual',
    source_reference: input.sourceReference ?? null,
  });
  await recordEvent({
    meetingId: row.id, eventType: 'created', toStatus: 'scheduled',
    actorRoleId: input.createdByRoleId,
    details: { scheduledAt, timezone: row.timezone, source: row.source },
  });
  return row;
}

export async function listOrganizationMeetings(input: {
  status?: MeetingStatus;
  limit?: number;
  from?: string;
  to?: string;
} = {}): Promise<OrganizationMeeting[]> {
  const limit = Math.max(1, Math.min(100, input.limit ?? 30));
  const filters = ['select=*', 'order=scheduled_at.asc', `limit=${limit}`];
  if (input.status) filters.push(`status=eq.${encodeURIComponent(input.status)}`);
  if (input.from) filters.push(`scheduled_at=gte.${encodeURIComponent(requireFutureOrValidIso(input.from, 'from'))}`);
  if (input.to) filters.push(`scheduled_at=lte.${encodeURIComponent(requireFutureOrValidIso(input.to, 'to'))}`);
  return supabaseSelect<OrganizationMeeting>('organization_meetings', filters.join('&'));
}

export async function getOrganizationMeeting(id: string): Promise<OrganizationMeeting | null> {
  const rows = await supabaseSelect<OrganizationMeeting>(
    'organization_meetings',
    `select=*&id=eq.${encodeURIComponent(id)}&limit=1`,
  );
  return rows[0] ?? null;
}

/** Due meetings move only to awaiting_confirmation. This function never marks attendance. */
export async function markMeetingAwaitingConfirmation(
  meeting: OrganizationMeeting,
  now: Date = new Date(),
): Promise<OrganizationMeeting | null> {
  if (meetingStatusAfterDueCheck(meeting.status, meeting.scheduled_at, now) !== 'awaiting_confirmation') return null;
  const updated = await supabaseUpdate<OrganizationMeeting>(
    'organization_meetings',
    { status: 'awaiting_confirmation', updated_at: now.toISOString() },
    `id=eq.${encodeURIComponent(meeting.id)}&status=eq.scheduled&scheduled_at=lte.${encodeURIComponent(now.toISOString())}`,
  );
  await recordEvent({
    meetingId: updated.id, eventType: 'marked_due', fromStatus: 'scheduled',
    toStatus: 'awaiting_confirmation',
    details: { scheduledAt: updated.scheduled_at, note: 'Due time passed; attendance still requires human confirmation.' },
  });
  return updated;
}

export async function markDueOrganizationMeetings(now: Date = new Date()): Promise<{
  checked: number; movedToAwaitingConfirmation: number; meetingIds: string[];
}> {
  const due = await supabaseSelect<OrganizationMeeting>(
    'organization_meetings',
    `select=*&status=eq.scheduled&scheduled_at=lte.${encodeURIComponent(now.toISOString())}&order=scheduled_at.asc&limit=100`,
  );
  const meetingIds: string[] = [];
  for (const meeting of due) {
    try {
      const updated = await markMeetingAwaitingConfirmation(meeting, now);
      if (updated) meetingIds.push(updated.id);
    } catch (error) {
      // Another worker may have claimed it first. Do not hide unexpected database errors.
      if (!(error instanceof Error) || !/returned no record/.test(error.message)) throw error;
    }
  }
  return { checked: due.length, movedToAwaitingConfirmation: meetingIds.length, meetingIds };
}

export async function confirmOrganizationMeetingOutcome(input: {
  meetingId: string;
  outcome: MeetingOutcome;
  confirmedByRoleId: string;
  notes: string;
  rescheduledTo?: string;
  evidence?: Array<{ type: string; reference: string; note?: string }>;
  now?: Date;
}): Promise<OrganizationMeeting> {
  const current = await getOrganizationMeeting(input.meetingId);
  if (!current) throw new Error('Meeting was not found.');
  if (current.status !== 'awaiting_confirmation') {
    throw new Error(`Meeting must be awaiting confirmation before an outcome can be recorded (current status: ${current.status}).`);
  }
  const now = input.now ?? new Date();
  if (Date.parse(current.scheduled_at) > now.getTime()) {
    throw new Error('The scheduled time has not passed; the meeting cannot yet be confirmed as completed or missed.');
  }
  const notes = input.notes.trim();
  if (notes.length < 10) throw new Error('Add at least 10 characters of outcome notes so the record contains useful confirmation.');
  const rescheduledTo = input.outcome === 'rescheduled'
    ? requireFutureOrValidIso(input.rescheduledTo ?? '', 'rescheduledTo')
    : null;
  if (rescheduledTo && Date.parse(rescheduledTo) <= now.getTime()) {
    throw new Error('The new meeting time must be in the future.');
  }
  const updated = await supabaseUpdate<OrganizationMeeting>(
    'organization_meetings',
    {
      status: input.outcome,
      outcome_notes: notes,
      confirmation_evidence: input.evidence ?? [],
      confirmed_by_role_id: input.confirmedByRoleId,
      confirmed_at: now.toISOString(),
      rescheduled_to: rescheduledTo,
      updated_at: now.toISOString(),
    },
    `id=eq.${encodeURIComponent(input.meetingId)}&status=eq.awaiting_confirmation`,
  );
  await recordEvent({
    meetingId: updated.id, eventType: input.outcome, fromStatus: 'awaiting_confirmation',
    toStatus: input.outcome, actorRoleId: input.confirmedByRoleId,
    details: { notes, evidence: input.evidence ?? [], rescheduledTo },
  });
  return updated;
}
