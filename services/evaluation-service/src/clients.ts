import type { StructuredLogger } from '@parikshahub/config';
import { UpstreamUnavailableError } from './errors.js';

export interface CandidateAllocationContext {
  found: boolean;
  applicationId?: string;
  candidateId?: string;
  userId?: string | null;
  examId?: string;
  referenceNumber?: string | null;
  isTestData?: boolean;
  allocationStatus?: string;
  centreId?: string | null;
  centreCode?: string | null;
  centreName?: string | null;
  examDate?: string | null;
  shift?: string | null;
  sessionKey?: string;
}

export interface ExaminationLookupClient {
  lookupCandidateAllocation(params: {
    applicationId?: string;
    referenceNumber?: string;
    examId?: string;
  }): Promise<CandidateAllocationContext>;
}

export class HttpExaminationLookupClient implements ExaminationLookupClient {
  private readonly baseUrl: string;
  private readonly adminSecret: string;
  private readonly logger: StructuredLogger;

  constructor(options: {
    baseUrl: string;
    adminSecret: string;
    logger: StructuredLogger;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.adminSecret = options.adminSecret;
    this.logger = options.logger;
  }

  public async lookupCandidateAllocation(params: {
    applicationId?: string;
    referenceNumber?: string;
    examId?: string;
  }): Promise<CandidateAllocationContext> {
    const query = new URLSearchParams();
    if (params.applicationId) query.set('applicationId', params.applicationId);
    if (params.referenceNumber) query.set('referenceNumber', params.referenceNumber);
    if (params.examId) query.set('examId', params.examId);

    let response: globalThis.Response;
    try {
      response = await fetch(`${this.baseUrl}/allocations/internal/lookup?${query.toString()}`, {
        method: 'GET',
        headers: {
          'x-admin-secret': this.adminSecret,
        },
      });
    } catch (err) {
      this.logger.error('Failed to reach examination-service /allocations/internal/lookup', {
        baseUrl: this.baseUrl,
        params,
        error: err,
      });
      throw new UpstreamUnavailableError(
        'Unable to verify candidate examination allocation with examination-service',
      );
    }

    if (!response.ok) {
      throw new UpstreamUnavailableError(
        `examination-service /allocations/internal/lookup returned HTTP ${response.status}`,
      );
    }

    return (await response.json()) as CandidateAllocationContext;
  }
}

export interface ApplicationJobPostSummary {
  jobPostId: string;
  postCode: string;
  postName: string;
  departmentName: string;
  preferenceOrder: number;
}

export interface ApplicationSummaryForEvaluation {
  applicationId: string;
  candidateId: string;
  examId: string;
  referenceNumber?: string | null;
  selectedJobPosts: ApplicationJobPostSummary[];
}

export interface ApplicationSummaryLookupClient {
  getApplicationSummary(applicationId: string): Promise<ApplicationSummaryForEvaluation | null>;
}

export class HttpApplicationSummaryLookupClient implements ApplicationSummaryLookupClient {
  private readonly baseUrl: string;
  private readonly adminSecret: string;
  private readonly logger: StructuredLogger;

  constructor(options: {
    baseUrl: string;
    adminSecret: string;
    logger: StructuredLogger;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.adminSecret = options.adminSecret;
    this.logger = options.logger;
  }

  public async getApplicationSummary(
    applicationId: string,
  ): Promise<ApplicationSummaryForEvaluation | null> {
    try {
      const response = await fetch(
        `${this.baseUrl}/internal/applications/${encodeURIComponent(applicationId)}/summary`,
        {
          method: 'GET',
          headers: { 'x-admin-secret': this.adminSecret },
        },
      );
      if (!response.ok) return null;
      return (await response.json()) as ApplicationSummaryForEvaluation;
    } catch (err) {
      this.logger.warn('Failed to query application-service summary (non-fatal)', {
        applicationId,
        error: err instanceof Error ? err.message : 'unknown',
      });
      return null;
    }
  }
}
