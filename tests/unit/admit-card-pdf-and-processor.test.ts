import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '@parikshahub/config';
import {
  EVENT_TYPES,
  createEventEnvelope,
  type AdmitCardGenerationRequestedV1Payload,
} from '@parikshahub/contracts';
import { generateAdmitCardPdf } from '../../workers/admit-card-worker/src/pdf-generator.js';
import { processAdmitCardGenerationJob } from '../../workers/admit-card-worker/src/processor.js';
import QRCode from 'qrcode';

function extractPdfReadableText(pdfBuffer: Buffer): string {
  const raw = pdfBuffer.toString('latin1');
  const hexParts: string[] = [];
  for (const match of raw.matchAll(/<([0-9a-fA-F]+)>/g)) {
    const hex = match[1];
    if (hex.length % 2 === 0) {
      hexParts.push(Buffer.from(hex, 'hex').toString('utf8'));
    }
  }
  return `${raw}\n${hexParts.join('')}`;
}

describe('Admit Card PDF Generation & Worker Processor (unit)', () => {
  const logger = createLogger('admit-card-unit-test', 'error');

  it('generates a valid PDF containing candidate details, centre, schedule, embedded photograph, and QR identifier', async () => {
    // Generate a real valid PNG image buffer to simulate a candidate photograph
    const samplePhotoPng = await QRCode.toBuffer('CANDIDATE-PHOTO-SAMPLE', {
      type: 'png',
      width: 48,
      margin: 0,
    });

    const qrPayload = JSON.stringify({
      admitCardNumber: 'AC-PH-2026-000999',
      applicationId: '11111111-1111-4111-8111-111111111111',
      examId: '22222222-2222-4222-8222-222222222222',
      candidateId: '33333333-3333-4333-8333-333333333333',
    });

    const { pdfBuffer, checksumSha256 } = await generateAdmitCardPdf({
      admitCardNumber: 'AC-PH-2026-000999',
      examTitle: 'Telangana Combined Services Examination 2026',
      examId: '22222222-2222-4222-8222-222222222222',
      applicationId: '11111111-1111-4111-8111-111111111111',
      referenceNumber: 'PH-2026-000999',
      candidateName: 'Ananya Reddy',
      dateOfBirth: '1999-04-12',
      category: 'General',
      disabilityStatus: true,
      requiresScribe: false,
      centreCode: 'TS-HYD-01',
      centreName: 'Osmania Examination Block A',
      districtName: 'Hyderabad',
      fullAddress: 'Amberpet Main Road, Hyderabad, Telangana',
      examDate: '2026-09-12',
      shift: 'Morning (09:30 AM - 12:30 PM)',
      qrCodePayload: qrPayload,
      photographBuffer: samplePhotoPng,
    });

    expect(checksumSha256).toMatch(/^[0-9a-f]{64}$/);
    const rawPdf = pdfBuffer.toString('latin1');
    const pdfText = extractPdfReadableText(pdfBuffer);
    expect(rawPdf.startsWith('%PDF-')).toBe(true);
    expect(pdfText).toContain('AC-PH-2026-000999');
    expect(pdfText).toContain('Ananya Reddy');
    expect(pdfText).toContain('PH-2026-000999');
    expect(pdfText).toContain('Osmania Examination Block A');
    expect(pdfText).toContain('TS-HYD-01');
    expect(pdfText).toContain('Amberpet Main Road, Hyderabad, Telangana');
    expect(pdfText).toContain('2026-09-12');
    expect(pdfText).toContain('Morning (09:30 AM - 12:30 PM)');
    expect(pdfText).toContain('Candidate Photograph');
    expect(pdfText).toContain('"admitCardNumber":"AC-PH-2026-000999"');

    // Should contain both candidate photograph image XObject and QR code image XObject
    // (RGBA PNGs include an SMask image XObject per image, producing >= 2 entries)
    const imageMatches = rawPdf.match(/\/Subtype \/Image/g) ?? [];
    expect(imageMatches.length).toBeGreaterThanOrEqual(2);
  });

  it('skips duplicate job delivery without regenerating or uploading a second PDF', async () => {
    const claimJob = vi.fn(async () => ({
      alreadyCompleted: true,
      exhausted: false,
    }));
    const completeJob = vi.fn();
    const failJob = vi.fn();
    const getCandidateData = vi.fn();
    const fetchPhotograph = vi.fn();
    const uploadPdf = vi.fn();

    const envelope = createEventEnvelope<AdmitCardGenerationRequestedV1Payload>({
      eventType: EVENT_TYPES.ADMIT_CARD_GENERATION_REQUESTED,
      eventVersion: 'v1',
      payload: {
        jobId: '44444444-4444-4444-8444-444444444444',
        batchId: '55555555-5555-4555-8555-555555555555',
        examId: '22222222-2222-4222-8222-222222222222',
        applicationId: '11111111-1111-4111-8111-111111111111',
        candidateId: '33333333-3333-4333-8333-333333333333',
        requestedAt: new Date().toISOString(),
      },
    });

    await processAdmitCardGenerationJob(
      envelope,
      { routingKey: 'AdmitCardGenerationRequested.v1', retryCount: 1, redelivered: true },
      {
        workerId: 'worker-unit-test',
        examClient: {
          claimJob,
          completeJob,
          failJob,
          recoverIncompleteJobs: vi.fn(),
        },
        appClient: { getCandidateData, fetchPhotograph },
        storage: { ensureBucket: vi.fn(), uploadPdf },
        logger,
        maxRetries: 4,
      },
    );

    expect(claimJob).toHaveBeenCalledTimes(1);
    expect(getCandidateData).not.toHaveBeenCalled();
    expect(uploadPdf).not.toHaveBeenCalled();
    expect(completeJob).not.toHaveBeenCalled();
    expect(failJob).not.toHaveBeenCalled();
  });

  it('reports job failures cleanly to examination-service on generation error', async () => {
    const claimJob = vi.fn(async () => ({
      alreadyCompleted: false,
      exhausted: false,
      job: {
        id: '44444444-4444-4444-8444-444444444444',
        batchId: '55555555-5555-4555-8555-555555555555',
        examId: '22222222-2222-4222-8222-222222222222',
        applicationId: '11111111-1111-4111-8111-111111111111',
        candidateId: '33333333-3333-4333-8333-333333333333',
        userId: null,
        attempts: 1,
        maxAttempts: 5,
        redelivered: false,
      },
      admitCardSpec: {
        admitCardNumber: 'AC-PH-2026-000999',
        bucket: 'candidate-documents',
        objectKey: 'admit-cards/exam/app.pdf',
        fileName: 'AC-PH-2026-000999.pdf',
        qrCodePayload: '{"admitCardNumber":"AC-PH-2026-000999"}',
      },
      allocation: {
        referenceNumber: 'PH-2026-000999',
        disabilityStatus: false,
        requiresScribe: false,
        centreId: '66666666-6666-4666-8666-666666666666',
        centreCode: 'TS-HYD-01',
        centreName: 'Osmania Centre',
        districtName: 'Hyderabad',
        fullAddress: 'Hyderabad, Telangana',
        examDate: '2026-09-12',
        shift: 'Morning',
      },
    }));
    const failJob = vi.fn(async () => ({ status: 'PENDING', willRetry: true }));

    const envelope = createEventEnvelope<AdmitCardGenerationRequestedV1Payload>({
      eventType: EVENT_TYPES.ADMIT_CARD_GENERATION_REQUESTED,
      eventVersion: 'v1',
      payload: {
        jobId: '44444444-4444-4444-8444-444444444444',
        batchId: '55555555-5555-4555-8555-555555555555',
        examId: '22222222-2222-4222-8222-222222222222',
        applicationId: '11111111-1111-4111-8111-111111111111',
        candidateId: '33333333-3333-4333-8333-333333333333',
        requestedAt: new Date().toISOString(),
      },
    });

    await expect(
      processAdmitCardGenerationJob(
        envelope,
        { routingKey: 'AdmitCardGenerationRequested.v1', retryCount: 0, redelivered: false },
        {
          workerId: 'worker-unit-fail',
          examClient: {
            claimJob,
            completeJob: vi.fn(),
            failJob,
            recoverIncompleteJobs: vi.fn(),
          },
          appClient: {
            getCandidateData: vi.fn(async () => {
              throw new Error('Upstream candidate data unavailable');
            }),
            fetchPhotograph: vi.fn(),
          },
          storage: { ensureBucket: vi.fn(), uploadPdf: vi.fn() },
          logger,
          maxRetries: 4,
        },
      ),
    ).rejects.toThrow('Upstream candidate data unavailable');

    expect(failJob).toHaveBeenCalledWith(
      '44444444-4444-4444-8444-444444444444',
      expect.objectContaining({
        error: 'Upstream candidate data unavailable',
        retryable: true,
        workerId: 'worker-unit-fail',
      }),
    );
  });
});
