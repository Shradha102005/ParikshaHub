export interface ClaimJobResponse {
  alreadyCompleted: boolean;
  exhausted: boolean;
  error?: string;
  job?: {
    id: string;
    batchId: string;
    examId: string;
    applicationId: string;
    candidateId: string;
    userId: string | null;
    attempts: number;
    maxAttempts: number;
    redelivered: boolean;
  };
  admitCardSpec?: {
    admitCardNumber: string;
    bucket: string;
    objectKey: string;
    fileName: string;
    qrCodePayload: string;
  };
  allocation?: {
    referenceNumber: string | null;
    disabilityStatus: boolean;
    requiresScribe: boolean;
    centreId: string;
    centreCode: string;
    centreName: string;
    districtName: string | null;
    fullAddress: string;
    examDate: string | null;
    shift: string | null;
  };
}

export interface CandidateAdmitCardData {
  applicationId: string;
  candidateId: string;
  userId: string;
  examId: string;
  examTitle: string;
  referenceNumber: string | null;
  candidateName: string;
  dateOfBirth: string | null;
  gender: string | null;
  category: string | null;
  disabilityStatus: boolean;
  requiresScribe: boolean;
  submittedAt: string | null;
  photograph: {
    documentId: string;
    fileName: string;
    mimeType: string;
    fileSize: number;
  } | null;
}

export interface ExaminationWorkerApi {
  claimJob(jobId: string, workerId: string, redelivered: boolean): Promise<ClaimJobResponse>;
  completeJob(
    jobId: string,
    payload: {
      workerId: string;
      admitCardNumber: string;
      bucket: string;
      objectKey: string;
      fileName: string;
      fileSize: number;
      checksumSha256: string;
      qrCodePayload: string;
      centreId: string;
      centreCode: string;
      centreName: string;
      districtName?: string | null;
      fullAddress: string;
      examDate?: string | null;
      shift?: string | null;
    },
  ): Promise<Record<string, unknown>>;
  failJob(
    jobId: string,
    payload: { error: string; retryable: boolean; workerId: string },
  ): Promise<Record<string, unknown>>;
  recoverIncompleteJobs(): Promise<{ incompleteJobsFound: number; enqueuedCount: number }>;
}

export interface ApplicationWorkerApi {
  getCandidateData(applicationId: string): Promise<CandidateAdmitCardData>;
  fetchPhotograph(applicationId: string): Promise<Buffer | null>;
}

export class HttpExaminationWorkerClient implements ExaminationWorkerApi {
  private readonly baseUrl: string;
  private readonly adminSecret: string;

  constructor(options: { baseUrl: string; adminSecret: string }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.adminSecret = options.adminSecret;
  }

  private async requestJson<T>(urlPath: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${urlPath}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-secret': this.adminSecret,
      },
      body: JSON.stringify(body ?? {}),
    });
    const text = await res.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      throw new Error(
        `Examination API HTTP ${res.status} on ${urlPath}: ${String(parsed.message ?? text)}`,
      );
    }
    return parsed as T;
  }

  public claimJob(
    jobId: string,
    workerId: string,
    redelivered: boolean,
  ): Promise<ClaimJobResponse> {
    return this.requestJson<ClaimJobResponse>(`/internal/admit-cards/jobs/${jobId}/claim`, {
      workerId,
      redelivered,
    });
  }

  public completeJob(
    jobId: string,
    payload: {
      workerId: string;
      admitCardNumber: string;
      bucket: string;
      objectKey: string;
      fileName: string;
      fileSize: number;
      checksumSha256: string;
      qrCodePayload: string;
      centreId: string;
      centreCode: string;
      centreName: string;
      districtName?: string | null;
      fullAddress: string;
      examDate?: string | null;
      shift?: string | null;
    },
  ): Promise<Record<string, unknown>> {
    return this.requestJson(`/internal/admit-cards/jobs/${jobId}/complete`, payload);
  }

  public failJob(
    jobId: string,
    payload: { error: string; retryable: boolean; workerId: string },
  ): Promise<Record<string, unknown>> {
    return this.requestJson(`/internal/admit-cards/jobs/${jobId}/fail`, payload);
  }

  public recoverIncompleteJobs(): Promise<{
    incompleteJobsFound: number;
    enqueuedCount: number;
  }> {
    return this.requestJson('/internal/admit-cards/recover', {});
  }
}

export class HttpApplicationWorkerClient implements ApplicationWorkerApi {
  private readonly baseUrl: string;
  private readonly adminSecret: string;

  constructor(options: { baseUrl: string; adminSecret: string }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.adminSecret = options.adminSecret;
  }

  public async getCandidateData(applicationId: string): Promise<CandidateAdmitCardData> {
    const res = await fetch(
      `${this.baseUrl}/internal/applications/${applicationId}/admit-card-data`,
      {
        method: 'GET',
        headers: { 'x-admin-secret': this.adminSecret },
      },
    );
    const text = await res.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      throw new Error(
        `Application API HTTP ${res.status} on admit-card-data: ${String(parsed.message ?? text)}`,
      );
    }
    return parsed as unknown as CandidateAdmitCardData;
  }

  public async fetchPhotograph(applicationId: string): Promise<Buffer | null> {
    const res = await fetch(
      `${this.baseUrl}/internal/applications/${applicationId}/photograph`,
      {
        method: 'GET',
        headers: { 'x-admin-secret': this.adminSecret },
      },
    );
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new Error(`Application API HTTP ${res.status} fetching candidate photograph`);
    }
    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }
}
