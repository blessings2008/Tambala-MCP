import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDiscoveryRecommendation, fetchAllPages, hasDiscoveryQueueHandoff, isFalseMissingDeliverableReview, isResearchDailyQuotaExhausted, routeDiscoveryRecommendation, discoveryCrmPromotionAuthority, isSingleMalawiMobile, isValidFirstContactDraft } from '../src/organization/workforce/discovery-queue-utils.ts';

test('pauses Research after a recent OpenRouter free daily quota failure only', () => {
  const now = new Date('2026-11-25T12:00:00.000Z');
  assert.equal(isResearchDailyQuotaExhausted([{
    to_agent: 'research', status: 'failed',
    error: 'HTTP 429: free-models-per-day quota exceeded',
    created_at: '2026-11-20T11:30:00.000Z', completed_at: '2026-11-25T11:30:00.000Z',
  }], now), true);
  assert.equal(isResearchDailyQuotaExhausted([{
    to_agent: 'research', status: 'failed',
    error: 'HTTP 429: free-models-per-day quota exceeded',
    created_at: '2026-11-24T10:00:00.000Z',
  }], now), false);
  assert.equal(isResearchDailyQuotaExhausted([{
    to_agent: 'research', status: 'failed',
    error: 'HTTP 429: free-models-per-day quota exceeded',
    created_at: '2026-11-26T11:30:00.000Z',
  }], now), false);
  assert.equal(isResearchDailyQuotaExhausted([{
    to_agent: 'outreach', status: 'failed',
    error: 'HTTP 429: free-models-per-day quota exceeded',
    created_at: '2026-11-25T11:30:00.000Z',
  }], now), false);
  assert.equal(isResearchDailyQuotaExhausted([{
    to_agent: 'research', status: 'completed',
    error: 'HTTP 429: free-models-per-day quota exceeded',
    created_at: '2026-11-25T11:30:00.000Z',
  }], now), false);
});

test('recognises false missing-deliverable escalations only when an employee result exists', () => {
  const errors = [
    'DECISION: FOUNDER_INPUT_REQUIRED — No employee deliverable was provided. Please supply the submitted report.',
    'DECISION: FOUNDER_INPUT_REQUIRED — The employee’s completed deliverable has not been provided.',
    'DECISION: FOUNDER_INPUT_REQUIRED — The employee’s output for this record was not included.',
    'DECISION: FOUNDER_INPUT_REQUIRED — The employee’s completed review has not been provided.',
    'DECISION: FOUNDER_INPUT_REQUIRED — Please provide the employee’s submitted deliverable for queue record 123.',
    'DECISION: FOUNDER_INPUT_REQUIRED — Please supply the employee’s completed report for review.',
  ];
  for (const error of errors) assert.equal(isFalseMissingDeliverableReview(error, 'Stored employee report'), true);
  assert.equal(isFalseMissingDeliverableReview(errors[0], null), false);
  assert.equal(isFalseMissingDeliverableReview('DECISION: FOUNDER_INPUT_REQUIRED — Please supply an official contact number.', 'Stored employee report'), false);
});

test('extracts only explicit discovery recommendations for the exact organisation', () => {
  assert.equal(extractDiscoveryRecommendation('Organisation: Alpha Malawi. Recommendation: QUALIFY', 'Alpha Malawi'), 'QUALIFY');
  assert.equal(extractDiscoveryRecommendation('Organisation: Alpha Malawi. **Recommendation:** INVESTIGATE', 'Alpha Malawi'), 'INVESTIGATE');
  assert.equal(extractDiscoveryRecommendation('Organisation: Alpha Malawi. Recommendation: REJECT', 'Alpha Malawi'), 'REJECT');
  assert.equal(extractDiscoveryRecommendation('Organisation: Alpha Malawi. **Decision:** INVESTIGATE', 'Alpha Malawi'), 'INVESTIGATE');
  assert.equal(extractDiscoveryRecommendation('Organisation: Alpha Malawi.\nQUALIFY\n', 'Alpha Malawi'), 'QUALIFY');
  assert.equal(extractDiscoveryRecommendation('Organisation: Alpha Malawi. Recommendation: QUALIFIED', 'Alpha Malawi'), 'QUALIFY');
  assert.equal(extractDiscoveryRecommendation('Organisation: Beta Malawi. Recommendation: QUALIFY', 'Alpha Malawi'), null);
  assert.equal(extractDiscoveryRecommendation('Organisation: Alpha Malawi. Recommendation pending.', 'Alpha Malawi'), null);
});

test('CEO authority is limited to validated QUALIFY CRM promotions', () => {
  const qualify = routeDiscoveryRecommendation('QUALIFY', 'verified', 2, '+265999000000');
  const investigate = routeDiscoveryRecommendation('INVESTIGATE', 'verified', 2, '+265999000000');
  assert.equal(discoveryCrmPromotionAuthority(qualify, true), 'ceo');
  assert.equal(discoveryCrmPromotionAuthority(qualify, false), null);
  assert.equal(discoveryCrmPromotionAuthority(investigate, true), null);
  assert.equal(discoveryCrmPromotionAuthority(null, true), null);
});

test('accepts only one correctly formatted Malawian mobile contact', () => {
  assert.equal(isSingleMalawiMobile('+265 999 000 000'), true);
  assert.equal(isSingleMalawiMobile('0999 000 000'), true);
  assert.equal(isSingleMalawiMobile('+265 1 759 552'), false);
  assert.equal(isSingleMalawiMobile('+44 7770 080514'), false);
  assert.equal(isSingleMalawiMobile('+265 999 960 985 / +265 999 960 770'), false);
  assert.equal(isSingleMalawiMobile('+265 990 672 924; toll-free 4301'), false);
  assert.equal(isSingleMalawiMobile(null), false);
});

test('requires a concise personalised first-contact draft before qualification', () => {
  assert.equal(isValidFirstContactDraft('I noticed your lodge offers kayaking and boat trips. We build guest enquiry websites. Would a short chat be useful?'), true);
  assert.equal(isValidFirstContactDraft('A generic introduction without a question or organisation detail.'), false);
  assert.equal(isValidFirstContactDraft('A short draft?'), false);
  assert.equal(isValidFirstContactDraft('I noticed your business. Would [insert name] be open to a conversation?'), false);
  assert.equal(isValidFirstContactDraft('word '.repeat(61) + '?'), false);
  assert.equal(isValidFirstContactDraft(null), false);
});

test('routes Research recommendations without promoting incomplete WhatsApp prospects', () => {
  assert.deepEqual(routeDiscoveryRecommendation('REJECT', 'verified', 1, '+265999000000'), {
    outcome: 'REJECT', processingStatus: 'rejected', requiresFounderApproval: false,
    reason: 'Research rejected this prospect based on the supplied evidence.',
  });
  assert.equal(routeDiscoveryRecommendation('INVESTIGATE', 'verified', 1, '+265999000000')?.processingStatus, 'reviewing');
  const noPhone = routeDiscoveryRecommendation('QUALIFY', 'verified', 1, null);
  assert.equal(noPhone?.outcome, 'INVESTIGATE');
  assert.equal(noPhone?.processingStatus, 'reviewing');
  assert.equal(noPhone?.requiresFounderApproval, false);
  assert.match(noPhone?.reason ?? '', /Malawian public mobile/i);
  assert.equal(routeDiscoveryRecommendation('QUALIFY', 'verified', 1, '+265999000000')?.requiresFounderApproval, false);
  assert.equal(routeDiscoveryRecommendation('QUALIFY', 'verified', 1, '+265123')?.outcome, 'INVESTIGATE');
  assert.equal(routeDiscoveryRecommendation('QUALIFY', 'verified', 1, '+44 7770 080514')?.outcome, 'INVESTIGATE');
  assert.equal(routeDiscoveryRecommendation('QUALIFY', 'verified', 1, '+265 999 960 985 / +265 999 960 770')?.outcome, 'INVESTIGATE');
  assert.equal(routeDiscoveryRecommendation('QUALIFY', 'verified', 1, '+265 1 759 552')?.outcome, 'INVESTIGATE');
  assert.equal(routeDiscoveryRecommendation(null, 'verified', 1, '+265999000000'), null);
});

test('recognises a record already handed to Research by either workflow', () => {
  const marker = 'Please review. Queue record ID: queue-123.';
  assert.equal(hasDiscoveryQueueHandoff('queue-123', [{ request: marker }]), true);
  assert.equal(hasDiscoveryQueueHandoff('queue-456', [{ request: marker }]), false);
});

test('fetches every page, including a final empty page when total is an exact multiple', async () => {
  const source = Array.from({ length: 1000 }, (_, index) => index);
  const offsets: number[] = [];
  const result = await fetchAllPages(async (offset, limit) => {
    offsets.push(offset);
    return source.slice(offset, offset + limit);
  }, 500);
  assert.equal(result.length, 1000);
  assert.deepEqual(offsets, [0, 500, 1000]);
});

test('preserves rows across a partial final page', async () => {
  const source = Array.from({ length: 1207 }, (_, index) => index);
  const result = await fetchAllPages(async (offset, limit) => source.slice(offset, offset + limit), 500);
  assert.equal(result.length, 1207);
  assert.equal(result[1206], 1206);
});


test('allows an old failed handoff to be retried after its cooldown', () => {
  const marker = 'Review this record. Queue record ID: queue-789.';
  const rows = [
    { request: marker, status: 'failed', created_at: '2026-11-17T08:00:00.000Z', completed_at: '2026-11-18T08:00:00.000Z' },
  ];
  assert.equal(hasDiscoveryQueueHandoff('queue-789', rows, '2026-11-19T08:00:00.000Z'), false);
});

test('does not retry a recent failure during its cooldown', () => {
  const marker = 'Review this record. Queue record ID: queue-789.';
  const rows = [
    { request: marker, status: 'failed', created_at: '2026-11-18T08:00:00.000Z', completed_at: '2026-11-20T08:00:00.000Z' },
  ];
  assert.equal(hasDiscoveryQueueHandoff('queue-789', rows, '2026-11-19T08:00:00.000Z'), true);
});

test('active and completed handoffs remain idempotent', () => {
  const marker = 'Review this record. Queue record ID: queue-789.';
  for (const status of ['queued', 'running', 'awaiting_founder', 'completed']) {
    assert.equal(hasDiscoveryQueueHandoff('queue-789', [{ request: marker, status }], '2026-11-19T08:00:00.000Z'), true);
  }
});


test('failed handoff cooldown is measured from its final failed attempt, not initial creation', () => {
  const marker = 'Review this record. Queue record ID: queue-790.';
  const rows = [
    { request: marker, status: 'failed', created_at: '2026-11-17T08:00:00.000Z', completed_at: '2026-11-20T08:00:00.000Z' },
  ];
  assert.equal(hasDiscoveryQueueHandoff('queue-790', rows, '2026-11-19T08:00:00.000Z'), true);
  assert.equal(hasDiscoveryQueueHandoff('queue-790', rows, '2026-11-21T08:00:00.000Z'), false);
});
