import { describe, expect, it } from 'vitest';

const ENDPOINTS = [
  { name: 'application-service', url: 'http://localhost:3001/health' },
  { name: 'examination-service', url: 'http://localhost:3002/health' },
  { name: 'evaluation-service', url: 'http://localhost:3003/health' },
  { name: 'admit-card-worker', url: 'http://localhost:3011/health' },
  { name: 'scoring-worker', url: 'http://localhost:3012/health' },
];

describe('Live Docker stack health and event flow (integration)', () => {
  it('returns healthy status from all backend services and workers', async () => {
    for (const target of ENDPOINTS) {
      const response = await fetch(target.url);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { service: string; status: string };
      expect(body.service).toBe(target.name);
      expect(body.status).toBe('ok');
    }
  });

  it('publishes ApplicationSubmitted.v1 via Application Service HTTP trigger', async () => {
    const response = await fetch('http://localhost:3001/events/application-submitted', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        applicationId: 'verify-app-001',
        candidateId: 'verify-cand-001',
        examId: 'verify-exam-2026',
      }),
    });

    expect(response.status).toBe(202);
    const body = (await response.json()) as {
      status: string;
      eventId: string;
      correlationId: string;
      routingKey: string;
    };
    expect(body.status).toBe('published');
    expect(body.routingKey).toBe('ApplicationSubmitted.v1');
    expect(body.eventId).toBeTruthy();
    expect(body.correlationId).toBeTruthy();
  });
});
