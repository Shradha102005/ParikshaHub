import { describe, expect, it } from 'vitest';
import {
  EVENT_ROUTING_KEYS,
  EVENT_TYPES,
  EventValidationError,
  createEventEnvelope,
  formatEventRoutingKey,
  validateApplicationSubmittedV1Payload,
  validateEventEnvelope,
} from '@parikshahub/contracts';

describe('Shared event envelope validation', () => {
  it('creates and validates a standard event envelope', () => {
    const envelope = createEventEnvelope({
      eventType: EVENT_TYPES.APPLICATION_SUBMITTED,
      eventVersion: 'v1',
      correlationId: 'corr-123',
      payload: {
        applicationId: 'app-1',
        candidateId: 'cand-1',
        examId: 'exam-2026',
        submittedAt: '2026-12-05T10:00:00.000Z',
      },
    });

    expect(envelope.eventId).toBeTruthy();
    expect(envelope.eventType).toBe('ApplicationSubmitted');
    expect(envelope.eventVersion).toBe('v1');
    expect(envelope.correlationId).toBe('corr-123');
    expect(Date.parse(envelope.timestamp)).not.toBeNaN();
    expect(formatEventRoutingKey(envelope.eventType, envelope.eventVersion)).toBe(
      EVENT_ROUTING_KEYS.APPLICATION_SUBMITTED_V1,
    );
  });

  it('rejects an envelope missing required fields', () => {
    expect(() =>
      validateEventEnvelope({
        eventId: '',
        eventType: 'ApplicationSubmitted',
        eventVersion: 'v1',
        timestamp: 'not-a-timestamp',
        correlationId: '',
        payload: null,
      }),
    ).toThrow(EventValidationError);
  });

  it('rejects non-object envelopes', () => {
    expect(() => validateEventEnvelope('invalid')).toThrow(EventValidationError);
    expect(() => validateEventEnvelope([])).toThrow(EventValidationError);
  });

  it('validates ApplicationSubmitted.v1 payload fields', () => {
    const valid = validateApplicationSubmittedV1Payload({
      applicationId: 'app-100',
      candidateId: 'cand-200',
      examId: 'exam-2026',
      submittedAt: '2026-12-05T10:00:00.000Z',
    });
    expect(valid.applicationId).toBe('app-100');

    expect(() =>
      validateApplicationSubmittedV1Payload({
        applicationId: 'app-100',
        candidateId: '',
        examId: 'exam-2026',
        submittedAt: 'invalid-date',
      }),
    ).toThrow(EventValidationError);
  });
});
