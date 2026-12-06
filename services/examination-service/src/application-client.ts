import type { StructuredLogger } from '@parikshahub/config';
import { UpstreamUnavailableError } from './errors.js';

export interface MasterDistrictInfo {
  id: string;
  stateId: string;
  name: string;
  code: string;
  isActive: boolean;
  state: {
    id: string;
    country: string;
    name: string;
    code: string;
  };
}

export interface SubmittedDistrictPreference {
  districtId: string;
  districtName?: string;
  preferenceRank: number;
}

export interface SubmittedApplicationSnapshot {
  applicationId: string;
  candidateId: string;
  userId?: string;
  examId: string;
  referenceNumber?: string | null;
  submittedAt: string;
  disabilityStatus: boolean;
  requiresScribe: boolean;
  isTestData?: boolean;
  paymentStatus?: string;
  paymentSettled?: boolean;
  districtPreferences: SubmittedDistrictPreference[];
}

export interface RecruitmentSummaryForScheduler {
  id: string;
  title: string;
  status: string;
  isTestData: boolean;
  applicationStartDate: string;
  applicationEndDate: string;
}

export interface ApplicationSummaryContact {
  applicationId: string;
  candidateId: string;
  userId?: string | null;
  examId: string;
  referenceNumber?: string | null;
  fullName?: string | null;
  email?: string | null;
  mobile?: string | null;
}

export interface ApplicationServiceClient {
  listActiveDistricts(): Promise<MasterDistrictInfo[]>;
  listSubmittedApplications(examId?: string): Promise<SubmittedApplicationSnapshot[]>;
  getSubmittedApplication(applicationId: string): Promise<SubmittedApplicationSnapshot | null>;
  listRecruitments?(includeTest?: boolean): Promise<RecruitmentSummaryForScheduler[]>;
  getApplicationSummary?(applicationId: string): Promise<ApplicationSummaryContact | null>;
  dispatchNotification?(input: {
    channel: 'SMS' | 'WHATSAPP';
    idempotencyKey: string;
    recipient: string;
    candidateId?: string;
    applicationId?: string;
    eventType: string;
    messageBody: string;
  }): Promise<{ delivered: boolean; duplicateSkipped?: boolean }>;
}

export class HttpApplicationServiceClient implements ApplicationServiceClient {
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

  public async listActiveDistricts(): Promise<MasterDistrictInfo[]> {
    let response: globalThis.Response;
    try {
      response = await fetch(`${this.baseUrl}/locations/districts`, {
        method: 'GET',
      });
    } catch (err) {
      this.logger.error('Failed to reach application-service /locations/districts', {
        baseUrl: this.baseUrl,
        error: err,
      });
      throw new UpstreamUnavailableError(
        'Unable to validate district master data with application-service',
      );
    }

    if (!response.ok) {
      throw new UpstreamUnavailableError(
        `application-service /locations/districts returned HTTP ${response.status}`,
      );
    }

    const body = (await response.json()) as { districts?: MasterDistrictInfo[] };
    return Array.isArray(body.districts) ? body.districts : [];
  }

  public async listSubmittedApplications(
    examId?: string,
  ): Promise<SubmittedApplicationSnapshot[]> {
    const qs = examId ? `?examId=${encodeURIComponent(examId)}` : '';
    let response: globalThis.Response;
    try {
      response = await fetch(`${this.baseUrl}/internal/applications/submitted${qs}`, {
        method: 'GET',
        headers: {
          'x-admin-secret': this.adminSecret,
        },
      });
    } catch (err) {
      this.logger.warn('Failed to reach application-service /internal/applications/submitted', {
        baseUrl: this.baseUrl,
        examId,
        error: err,
      });
      throw new UpstreamUnavailableError(
        'Unable to sync submitted applications from application-service',
      );
    }

    if (!response.ok) {
      throw new UpstreamUnavailableError(
        `application-service /internal/applications/submitted returned HTTP ${response.status}`,
      );
    }

    const body = (await response.json()) as { applications?: SubmittedApplicationSnapshot[] };
    return Array.isArray(body.applications) ? body.applications : [];
  }

  public async getSubmittedApplication(
    applicationId: string,
  ): Promise<SubmittedApplicationSnapshot | null> {
    let response: globalThis.Response;
    try {
      response = await fetch(
        `${this.baseUrl}/internal/applications/submitted?applicationId=${encodeURIComponent(applicationId)}`,
        {
          method: 'GET',
          headers: {
            'x-admin-secret': this.adminSecret,
          },
        },
      );
    } catch (err) {
      this.logger.warn('Failed to query application-service for submitted application', {
        applicationId,
        error: err,
      });
      return null;
    }

    if (!response.ok) {
      return null;
    }

    const body = (await response.json()) as { applications?: SubmittedApplicationSnapshot[] };
    return Array.isArray(body.applications) && body.applications.length > 0
      ? body.applications[0]
      : null;
  }

  public async listRecruitments(
    includeTest = false,
  ): Promise<RecruitmentSummaryForScheduler[]> {
    const qs = includeTest ? '?includeTest=true' : '';
    const response = await fetch(`${this.baseUrl}/internal/recruitments${qs}`, {
      method: 'GET',
      headers: { 'x-admin-secret': this.adminSecret },
    });
    if (!response.ok) {
      throw new UpstreamUnavailableError(
        `application-service /internal/recruitments returned HTTP ${response.status}`,
      );
    }
    const body = (await response.json()) as { recruitments?: RecruitmentSummaryForScheduler[] };
    return Array.isArray(body.recruitments) ? body.recruitments : [];
  }

  public async getApplicationSummary(
    applicationId: string,
  ): Promise<ApplicationSummaryContact | null> {
    const response = await fetch(
      `${this.baseUrl}/internal/applications/${encodeURIComponent(applicationId)}/summary`,
      {
        method: 'GET',
        headers: { 'x-admin-secret': this.adminSecret },
      },
    );
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new UpstreamUnavailableError(
        `application-service /internal/applications/${applicationId}/summary returned HTTP ${response.status}`,
      );
    }
    return (await response.json()) as ApplicationSummaryContact;
  }

  public async dispatchNotification(input: {
    channel: 'SMS' | 'WHATSAPP';
    idempotencyKey: string;
    recipient: string;
    candidateId?: string;
    applicationId?: string;
    eventType: string;
    messageBody: string;
  }): Promise<{ delivered: boolean; duplicateSkipped?: boolean }> {
    const response = await fetch(`${this.baseUrl}/simulators/notifications/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-secret': this.adminSecret,
      },
      body: JSON.stringify(input),
    });
    const body = (await response.json().catch(() => ({}))) as {
      delivered?: boolean;
      duplicateSkipped?: boolean;
    };
    return {
      delivered: Boolean(body.delivered),
      duplicateSkipped: Boolean(body.duplicateSkipped),
    };
  }
}
