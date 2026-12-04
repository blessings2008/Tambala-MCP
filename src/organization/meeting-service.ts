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

export function meetingStatusAfterDueCheck(status: MeetingStatus, scheduledAt: string, now: Date = new Date()): MeetingStatus {
  return status === 'scheduled' && Date.parse(scheduledAt) <= now.getTime() ? 'awaiting_confirmation' : status;
}

export function validateMeetingOutcome(input: { status: MeetingStatus; scheduledAt: string; outcome: MeetingOutcome; notes: string; rescheduledTo?: string }, now: Date = new Date()): void {
  if (input.status !== 'awaiting_confirmation') throw new Error('Meeting must be awaiting confirmation before an outcome can be recorded.');
  if (Date.parse(input.scheduledAt) > now.getTime()) throw new Error('The scheduled time has not passed.');
  if (input.notes.trim().length < 10) throw new Error('Add at least 10 characters of outcome notes.');
  if (input.outcome === 'rescheduled') {
    const next = input.rescheduledTo ? Date.parse(input.rescheduledTo) : NaN;
    if (!Number.isFinite(next) || next <= now.getTime()) throw new Error('A rescheduled meeting requires a valid future date/time.');
  }
}
  const now = input.now ?? new Date();
  validateMeetingOutcome({
    status: current.status,
    scheduledAt: current.scheduled_at,
    outcome: input.outcome,
    notes: input.notes,
    rescheduledTo: input.rescheduledTo,
  }, now);
  const notes = input.notes.trim();
  const rescheduledTo = input.outcome === 'rescheduled'
    ? requireFutureOrValidIso(input.rescheduledTo ?? '', 'rescheduledTo')
    : null;

