import type { AnswerKeyQuestionRule, EvaluatedScoreResult } from './scoring.js';

export interface ClaimedScoringJobResponse {
  alreadyCompleted: boolean;
  exhausted: boolean;
  error?: string;
  evaluationId?: string;
  job?: {
    id: string;
    batchId: string;
    jobKind: 'INITIAL' | 'RESCORING';
    examId: string;
    shiftCode: string;
    answerSheetId: string;
    applicationId: string;
    candidateId: string;
    answerKeyRevisionId: string;
    answerKeyVersion: number;
  };
  answerSheet?: {
    id: string;
    bucket: string;
    objectKey: string;
    fileSha256: string;
    responses: Record<string, string>;
  };
  answerKeyPaper?: {
    id: string;
    totalQuestions: number;
    questions: AnswerKeyQuestionRule[];
  };
}

export interface EvaluationWorkerApi {
  claimJob(jobId: string, workerId: string, redelivered: boolean): Promise<ClaimedScoringJobResponse>;
  completeJob(
    jobId: string,
    payload: EvaluatedScoreResult & { workerId: string },
  ): Promise<void>;
  failJob(jobId: string, error: string, retryable: boolean, workerId: string): Promise<void>;
  recoverIncompleteJobs(): Promise<{ incompleteJobsFound: number; enqueuedCount: number }>;
}

export class HttpEvaluationWorkerClient implements EvaluationWorkerApi {
  private readonly baseUrl: string;
  private readonly adminSecret: string;

  constructor(options: { baseUrl: string; adminSecret: string }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.adminSecret = options.adminSecret;
  }

  private async postJson<T>(urlPath: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${urlPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-secret': this.adminSecret,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      const msg = typeof parsed.message === 'string' ? parsed.message : `HTTP ${res.status}`;
      throw new Error(`Evaluation API ${urlPath} failed (${res.status}): ${msg}`);
    }
    return parsed as T;
  }

  public async claimJob(
    jobId: string,
    workerId: string,
    redelivered: boolean,
  ): Promise<ClaimedScoringJobResponse> {
    return this.postJson<ClaimedScoringJobResponse>(
      `/internal/scoring/jobs/${encodeURIComponent(jobId)}/claim`,
      { workerId, redelivered },
    );
  }

  public async completeJob(
    jobId: string,
    payload: EvaluatedScoreResult & { workerId: string },
  ): Promise<void> {
    await this.postJson(
      `/internal/scoring/jobs/${encodeURIComponent(jobId)}/complete`,
      payload,
    );
  }

  public async failJob(
    jobId: string,
    error: string,
    retryable: boolean,
    workerId: string,
  ): Promise<void> {
    await this.postJson(`/internal/scoring/jobs/${encodeURIComponent(jobId)}/fail`, {
      error,
      retryable,
      workerId,
    });
  }

  public async recoverIncompleteJobs(): Promise<{
    incompleteJobsFound: number;
    enqueuedCount: number;
  }> {
    return this.postJson<{ incompleteJobsFound: number; enqueuedCount: number }>(
      '/internal/scoring/recover',
      {},
    );
  }
}
