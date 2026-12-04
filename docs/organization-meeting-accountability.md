# Organization meeting accountability

## Lifecycle

- `scheduled`: a mutually agreed appointment is recorded.
- `awaiting_confirmation`: the scheduled time has passed; attendance is unknown.
- `completed`: an authenticated Tambala role explicitly confirms the meeting and records meaningful outcome notes.
- `missed`: an authenticated role confirms that it did not happen.
- `rescheduled`: an authenticated role records the new agreed time.
- `cancelled`: an authenticated role confirms cancellation.

A due-time check is allowed to move a meeting only from `scheduled` to `awaiting_confirmation`. It must never infer attendance from elapsed time, a sent reminder, or a WhatsApp agreement.

## Evidence and authority

Every outcome is attributed to the authenticated OAuth-bound organization role. Completion stores the confirmer, confirmation timestamp, outcome notes, and any supplied evidence references. The event table records each lifecycle transition.

The meeting register is internal to the Tambala MCP service. The current implementation does not create an external calendar event and does not send WhatsApp messages. Customer messaging remains on the existing approved WhatsApp outbox path.

## Verification status

The lifecycle tests cover due-time transitions, completion confirmation requirements, and rescheduling validation.

## Operational tools

- `create_organization_meeting`
- `list_organization_meetings`
- `mark_due_organization_meetings`
- `confirm_organization_meeting_outcome`
