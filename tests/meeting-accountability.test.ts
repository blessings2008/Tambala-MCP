import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  meetingStatusAfterDueCheck,
  validateMeetingOutcome,
  type MeetingStatus,
} from '../src/organization/meeting-service.js';

const now = new Date('2026-12-04T10:30:00+02:00');
const scheduled = '2026-12-04T10:30:00+02:00';

test('a future meeting remains scheduled', () => {
  assert.equal(
    meetingStatusAfterDueCheck('scheduled', '2026-12-04T11:00:00+02:00', now),
    'scheduled',
  );
});

test('a due meeting moves only to awaiting_confirmation, never completed', () => {
  const next = meetingStatusAfterDueCheck('scheduled', scheduled, now);
  assert.equal(next, 'awaiting_confirmation');
  assert.notEqual(next, 'completed');
});

test('checking an already completed or cancelled meeting never changes its status', () => {
  assert.equal(meetingStatusAfterDueCheck('completed', scheduled, now), 'completed');
  assert.equal(meetingStatusAfterDueCheck('cancelled', scheduled, now), 'cancelled');
});

test('completion cannot be confirmed before the scheduled time', () => {
  assert.throws(() => validateMeetingOutcome({
    status: 'awaiting_confirmation',
    scheduledAt: '2026-12-04T11:00:00+02:00',
    outcome: 'completed',
    notes: 'The customer and our team completed the discussion.',
  }, now), /scheduled time has not passed/);
});

test('a meeting must be awaiting confirmation before any outcome is recorded', () => {
  assert.throws(() => validateMeetingOutcome({
    status: 'scheduled',
    scheduledAt: scheduled,
    outcome: 'completed',
    notes: 'The customer and our team completed the discussion.',
  }, now), /awaiting confirmation/);
});

test('completion requires meaningful notes', () => {
  assert.throws(() => validateMeetingOutcome({
    status: 'awaiting_confirmation',
    scheduledAt: scheduled,
    outcome: 'completed',
    notes: 'Done',
  }, now), /10 characters/);
});

test('a properly confirmed completion is accepted', () => {
  assert.doesNotThrow(() => validateMeetingOutcome({
    status: 'awaiting_confirmation',
    scheduledAt: scheduled,
    outcome: 'completed',
    notes: 'Discussed requirements and agreed on the next steps.',
  }, now));
});

test('rescheduling requires a future date and time', () => {
  const base = {
    status: 'awaiting_confirmation' as MeetingStatus,
    scheduledAt: scheduled,
    outcome: 'rescheduled' as const,
    notes: 'The client requested another time for the discussion.',
  };
  assert.throws(() => validateMeetingOutcome({ ...base }, now), /future date\/time/);
  assert.throws(() => validateMeetingOutcome({ ...base, rescheduledTo: scheduled }, now), /future date\/time/);
  assert.doesNotThrow(() => validateMeetingOutcome({
    ...base,
    rescheduledTo: '2026-12-05T10:30:00+02:00',
  }, now));
});

test('meeting event history is append-only at the database layer', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(new URL('../supabase/migrations/20261204_organization_meeting_accountability.sql', import.meta.url), 'utf8');
  for (const token of [
    'prevent_organization_meeting_event_mutation',
    'before update or delete on public.organization_meeting_events',
    'before truncate on public.organization_meeting_events',
    'Organization meeting events are append-only.',
  ]) assert.ok(sql.includes(token), token);
});
