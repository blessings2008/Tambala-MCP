import * as z from 'zod/v4';
import type { McpServer } from '@modelcontextprotocol/server';
import { resolveOrganizationIdentity } from '../organization/identity-service.js';
import {
  confirmOrganizationMeetingOutcome,
  createOrganizationMeeting,
  listOrganizationMeetings,
  markDueOrganizationMeetings,
  type MeetingOutcome,
  type MeetingStatus,
} from '../organization/meeting-service.js';

const text = (value: unknown, isError = false) => ({
  ...(isError ? { isError: true } : {}),
  content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
});

async function actorRoleId(): Promise<string> {
  const identity = await resolveOrganizationIdentity();
  if (!identity.authenticated || identity.principalType !== 'oauth' || !identity.role) {
    throw new Error('An authenticated OAuth connection with an active Tambala role is required to change meeting records.');
  }
  return identity.role.id;
}

export function registerMeetingTools(server: McpServer): void {
  server.registerTool('create_organization_meeting', {
    description: 'Record a mutually agreed client meeting or call in Tambala’s meeting register. This records the appointment only; it does not send a message or create an external calendar event. Use the customer’s accepted date and time, not a merely proposed slot.',
    inputSchema: {
      title: z.string().min(3).max(160),
      meetingType: z.enum(['call', 'video_call', 'in_person', 'other']).default('call'),
      customerName: z.string().min(2).max(160),
      customerPhone: z.string().max(40).optional(),
      leadId: z.string().max(120).optional(),
      assignedRoleId: z.string().max(120).optional(),
      scheduledAt: z.string().datetime({ offset: true }).describe('Agreed appointment time as an ISO-8601 timestamp with timezone offset.'),
      timezone: z.string().min(3).max(80).default('Africa/Blantyre'),
      source: z.enum(['manual', 'whatsapp', 'calendar', 'import']).default('manual'),
      sourceReference: z.string().max(300).optional(),
    },
  }, async (input) => {
    try {
      const actor = await actorRoleId();
      if (Date.parse(input.scheduledAt) <= Date.now()) {
        return text({ error: 'A new meeting must be scheduled for a future time.' }, true);
      }
      const meeting = await createOrganizationMeeting({
        ...input,
        createdByRoleId: actor,
      });
      return text({
        meeting,
        note: 'Recorded as scheduled. This is not proof that the meeting occurred and is not an external calendar booking.',
      });
    } catch (error) {
      return text({ error: error instanceof Error ? error.message : 'Could not create meeting.' }, true);
    }
  });

  server.registerTool('list_organization_meetings', {
    description: 'Read the meeting register, including scheduled appointments, meetings awaiting confirmation, and verified outcomes. Read-only.',
    inputSchema: {
      status: z.enum(['scheduled','awaiting_confirmation','completed','missed','rescheduled','cancelled']).optional(),
      limit: z.number().int().min(1).max(100).default(30),
      from: z.string().datetime({ offset: true }).optional(),
      to: z.string().datetime({ offset: true }).optional(),
    },
  }, async ({ status, limit, from, to }) => {
    try {
      await actorRoleId();
      const meetings = await listOrganizationMeetings({
        status: status as MeetingStatus | undefined, limit, from, to,
      });
      return text({ count: meetings.length, meetings });
    } catch (error) {
      return text({ error: error instanceof Error ? error.message : 'Could not list meetings.' }, true);
    }
  });

  server.registerTool('mark_due_organization_meetings', {
    description: 'Move appointments whose scheduled time has passed from scheduled to awaiting_confirmation. It never marks a meeting completed, missed or attended.',
    inputSchema: {},
  }, async () => {
    try {
      await actorRoleId();
      return text(await markDueOrganizationMeetings());
    } catch (error) {
      return text({ error: error instanceof Error ? error.message : 'Could not update due meetings.' }, true);
    }
  });

  server.registerTool('confirm_organization_meeting_outcome', {
    description: 'Record a human-confirmed meeting outcome. Only meetings already awaiting confirmation can be completed, marked missed, rescheduled or cancelled. Completed requires meaningful notes; the authenticated actor and timestamp are recorded. Never infer completion from the scheduled time or WhatsApp agreement.',
    inputSchema: {
      meetingId: z.string().uuid(),
      outcome: z.enum(['completed','missed','rescheduled','cancelled']),
      notes: z.string().min(10).max(2000),
      rescheduledTo: z.string().datetime({ offset: true }).optional(),
      evidence: z.array(z.object({
        type: z.enum(['employee_confirmation','customer_message','call_log','meeting_notes','other']),
        reference: z.string().min(2).max(300),
        note: z.string().max(500).optional(),
      })).max(10).default([]),
    },
  }, async ({ meetingId, outcome, notes, rescheduledTo, evidence }) => {
    try {
      const actor = await actorRoleId();
      const meeting = await confirmOrganizationMeetingOutcome({
        meetingId, outcome: outcome as MeetingOutcome, notes, rescheduledTo,
        evidence, confirmedByRoleId: actor,
      });
      return text({
        meeting,
        note: outcome === 'completed'
          ? 'Completion recorded with an authenticated confirmer and outcome notes.'
          : `Outcome recorded as ${outcome}; this is not represented as completed.`,
      });
    } catch (error) {
      return text({ error: error instanceof Error ? error.message : 'Could not confirm meeting outcome.' }, true);
    }
  });
}
