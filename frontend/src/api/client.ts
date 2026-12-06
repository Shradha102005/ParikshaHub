export const APPLICATION_API_URL =
  import.meta.env.VITE_APPLICATION_SERVICE_URL ?? 'http://localhost:3001';
export const EXAMINATION_API_URL =
  import.meta.env.VITE_EXAMINATION_SERVICE_URL ?? 'http://localhost:3002';
export const EVALUATION_API_URL =
  import.meta.env.VITE_EVALUATION_SERVICE_URL ?? 'http://localhost:3003';

export type Role = 'CANDIDATE';
export type RecruitmentStatus = 'DRAFT' | 'OPEN' | 'CLOSED';
export type ApplicationStatus = 'DRAFT' | 'SUBMITTED';
export type AllocationStatus = 'PENDING' | 'ALLOCATED' | 'UNALLOCATED';
export type ExaminationLifecycleStatus =
  | 'NOT_STARTED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'REALLOCATION_REQUIRED';
export type PaymentStatus =
  | 'CREATED'
  | 'PENDING'
  | 'SUCCESS'
  | 'FAILED'
  | 'RECONCILIATION_REQUIRED'
  | 'WAIVED';
export type DocumentType =
  | 'PHOTOGRAPH'
  | 'IDENTITY_PROOF'
  | 'CATEGORY_CERTIFICATE'
  | 'DISABILITY_CERTIFICATE';

export interface UserAccount {
  id: string;
  email: string;
  mobile: string | null;
  role: Role;
  isActive: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface StateOption {
  id: string;
  country: string;
  name: string;
  code: string;
  isActive: boolean;
}

export interface DistrictOption {
  id: string;
  stateId: string;
  name: string;
  code: string;
  isActive: boolean;
}

export interface CandidateProfile {
  id: string;
  userId: string;
  fullName: string | null;
  dateOfBirth: string | null;
  gender: string | null;
  address: string | null;
  category: string | null;
  stateId: string | null;
  districtId: string | null;
  state?: Pick<StateOption, 'id' | 'country' | 'name' | 'code'> | null;
  district?: Pick<DistrictOption, 'id' | 'stateId' | 'name' | 'code'> | null;
  createdAt: string;
  updatedAt: string;
}

export interface Recruitment {
  id: string;
  title: string;
  description: string;
  totalVacancies: number;
  applicationStartDate: string;
  applicationEndDate: string;
  examinationFee: number;
  status: RecruitmentStatus;
}

export interface DistrictPreference {
  id?: string;
  districtId: string | null;
  district: string;
  preferenceRank: number;
}

export interface ApplicationDocument {
  id: string;
  applicationId: string;
  documentType: DocumentType;
  objectKey: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  uploadedAt: string;
}

export interface ApplicationRecord {
  id: string;
  referenceNumber: string | null;
  candidateId: string;
  recruitmentId: string;
  status: ApplicationStatus;
  disabilityStatus: boolean;
  requiresScribe: boolean;
  submittedAt: string | null;
  createdAt: string;
  updatedAt: string;
  recruitment: Recruitment;
  districtPreferences: DistrictPreference[];
  documents: ApplicationDocument[];
  candidate: CandidateProfile;
}

export interface PaymentRecord {
  id: string;
  applicationId: string;
  candidateId: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  provider: string;
  gatewayOrderId: string;
  gatewayPaymentId: string | null;
  razorpayOrderId: string | null;
  razorpayPaymentId: string | null;
  razorpaySignatureVerified: boolean;
  idempotencyKey: string;
  reconciliationNote: string | null;
  createdAt: string;
  updatedAt: string;
  paidAt: string | null;
  application?: {
    id: string;
    referenceNumber: string | null;
    status: ApplicationStatus;
    recruitment: { id: string; title: string; examinationFee: number };
  };
}

export interface RazorpayCheckoutConfig {
  provider: 'RAZORPAY';
  keyId: string;
  orderId: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  referenceNumber: string | null;
}

export interface FeeWaiverRecord {
  id: string;
  applicationId: string;
  candidateId: string;
  eligibilityStatus: string;
  reason: string;
  approvedAt: string | null;
  createdAt: string;
}

export interface ApplicationPaymentSummary {
  applicationId: string;
  applicationReference: string | null;
  applicationStatus: ApplicationStatus;
  feeAmount: number;
  currency: string;
  waived: boolean;
  feeWaiver: FeeWaiverRecord | null;
  payment: PaymentRecord | null;
  checkout: RazorpayCheckoutConfig | null;
}

export interface AccessibilityFacilities {
  wheelchairAccess: boolean;
  groundFloorAvailable: boolean;
  scribeRoomSupport: boolean;
  accessibleWashroom: boolean;
  notes?: string;
}

export interface AllocationCentreView {
  id: string;
  centreName: string;
  centreCode: string;
  districtId: string;
  districtName: string | null;
  fullAddress: string;
  accessibilityFacilities: AccessibilityFacilities;
}

export interface ExaminationCentreSummary extends AllocationCentreView {
  stateId: string;
  totalSeatCapacity: number;
  allocatedSeats: number;
  availableCapacity: number;
  isActive: boolean;
  isTestData?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CandidateAllocationRecord {
  applicationId: string;
  candidateId: string;
  examId: string;
  referenceNumber: string | null;
  submittedAt: string;
  status: AllocationStatus;
  lifecycleStatus?: ExaminationLifecycleStatus;
  reallocationRequired?: boolean;
  paymentStatus?: string;
  paymentSettled?: boolean;
  centre: AllocationCentreView | null;
  previousCentre?: AllocationCentreView | null;
  preferredDistrictId: string | null;
  preferenceRankUsed: number | null;
  examDate: string | null;
  shift: string | null;
  sessionKey: string;
  accessibilityRequired: boolean;
  disabilityStatus: boolean;
  requiresScribe: boolean;
  accessibilitySatisfied: boolean;
  reason: string | null;
  allocatedAt: string | null;
  reallocatedAt?: string | null;
}

export type AdmitCardCandidateStatus =
  | 'NOT_GENERATED'
  | 'PENDING'
  | 'PROCESSING'
  | 'READY'
  | 'INVALIDATED'
  | 'FAILED';

export interface AdmitCardMetadata {
  id: string;
  admitCardNumber: string;
  applicationId: string;
  candidateId: string;
  examId: string;
  jobId: string;
  batchId: string;
  bucket?: string;
  objectKey?: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  checksumSha256: string;
  qrCodePayload: string;
  centreId: string;
  centreCode: string;
  centreName: string;
  districtName: string | null;
  fullAddress: string;
  examDate: string | null;
  shift: string | null;
  isValid?: boolean;
  generatedAt: string;
}

export interface CandidateAdmitCardResponse {
  applicationId: string;
  examId: string;
  status: AdmitCardCandidateStatus;
  invalidationReason?: string | null;
  admitCard: AdmitCardMetadata | null;
  job: {
    id: string;
    batchId: string;
    status: string;
    attempts: number;
    lastError: string | null;
  } | null;
}

export interface AdminRecruitmentSummary extends Recruitment {
  isTestData: boolean;
  stats: {
    totalApplications: number;
    draftCount: number;
    submittedCount: number;
    paymentSettledCount: number;
    feeWaivedCount: number;
  };
}

export interface AdmitCardBatchDto {
  id: string;
  examId: string;
  status: 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'COMPLETED_WITH_FAILURES' | 'FAILED';
  totalJobs: number;
  completedJobs: number;
  failedJobs: number;
  pendingJobs: number;
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface AdmitCardJobDto {
  id: string;
  applicationId: string;
  candidateId: string;
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  startedAt: string | null;
  completedAt: string | null;
  admitCardNumber: string | null;
}

export interface AdmitCardFailureDto {
  jobId: string;
  batchId: string;
  examId: string;
  applicationId: string;
  candidateId: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  updatedAt: string;
}

export interface ApiValidationIssue {
  path: string;
  message: string;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: ApiValidationIssue[];

  constructor(
    status: number,
    code: string,
    message: string,
    details?: ApiValidationIssue[],
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const TOKEN_STORAGE_KEY = 'parikshahub_access_token';

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_STORAGE_KEY);
}

export function setStoredToken(token: string | null): void {
  if (token) {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } else {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  }
}

async function requestServiceJson<T>(
  baseUrl: string,
  path: string,
  options: RequestInit = {},
  token?: string | null,
): Promise<T> {
  const headers = new Headers(options.headers);
  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const effectiveToken = token !== undefined ? token : getStoredToken();
  if (effectiveToken) {
    headers.set('Authorization', `Bearer ${effectiveToken}`);
  }

  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers,
  });

  const text = await response.text();
  const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};

  if (!response.ok) {
    throw new ApiError(
      response.status,
      typeof data.error === 'string' ? data.error : 'API_ERROR',
      typeof data.message === 'string' ? data.message : `Request failed (${response.status})`,
      Array.isArray(data.details) ? (data.details as ApiValidationIssue[]) : undefined,
    );
  }

  return data as T;
}

function requestJson<T>(
  path: string,
  options: RequestInit = {},
  token?: string | null,
): Promise<T> {
  return requestServiceJson<T>(APPLICATION_API_URL, path, options, token);
}

function requestExamJson<T>(
  path: string,
  options: RequestInit = {},
  token?: string | null,
): Promise<T> {
  return requestServiceJson<T>(EXAMINATION_API_URL, path, options, token);
}

async function downloadAuthenticatedFile(url: string, fileName: string): Promise<void> {
  const token = getStoredToken();
  const response = await fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (!response.ok) {
    throw new ApiError(response.status, 'DOWNLOAD_FAILED', 'Failed to download file');
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
}

export const api = {
  register(body: {
    email: string;
    mobile?: string;
    password: string;
    fullName?: string;
  }) {
    return requestJson<{ user: UserAccount; profile: CandidateProfile }>(
      '/auth/register',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      null,
    );
  },

  login(body: { email: string; password: string }) {
    return requestJson<{
      accessToken: string;
      tokenType: string;
      expiresIn: string;
      user: UserAccount;
    }>(
      '/auth/login',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      null,
    );
  },

  getMe(token?: string | null) {
    return requestJson<{ user: UserAccount; profile: CandidateProfile | null }>(
      '/auth/me',
      { method: 'GET' },
      token,
    );
  },

  getCandidateProfile() {
    return requestJson<{ account: UserAccount; profile: CandidateProfile }>('/candidates/me');
  },

  updateCandidateProfile(body: {
    fullName: string;
    dateOfBirth: string;
    gender?: string | null;
    address?: string | null;
    category?: string | null;
    stateId?: string | null;
    districtId?: string | null;
  }) {
    return requestJson<{ account: UserAccount; profile: CandidateProfile }>('/candidates/me', {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  listStates() {
    return requestJson<{ states: StateOption[] }>('/locations/states', { method: 'GET' }, null);
  },

  listStateDistricts(stateId: string) {
    return requestJson<{ state: StateOption; districts: DistrictOption[] }>(
      `/locations/states/${stateId}/districts`,
      { method: 'GET' },
      null,
    );
  },

  listDistricts(stateId?: string) {
    const qs = stateId ? `?stateId=${encodeURIComponent(stateId)}` : '';
    return requestJson<{ districts: DistrictOption[] }>(
      `/locations/districts${qs}`,
      { method: 'GET' },
      null,
    );
  },

  listRecruitments() {
    return requestJson<{ recruitments: Recruitment[] }>('/recruitments', { method: 'GET' }, null);
  },

  getRecruitment(id: string) {
    return requestJson<{ recruitment: Recruitment }>(`/recruitments/${id}`, { method: 'GET' }, null);
  },

  listApplications() {
    return requestJson<{ applications: ApplicationRecord[] }>('/applications');
  },

  getApplication(id: string) {
    return requestJson<{ application: ApplicationRecord }>(`/applications/${id}`);
  },

  createApplication(body: {
    recruitmentId: string;
    disabilityStatus?: boolean;
    requiresScribe?: boolean;
    districtPreferences?: Array<{ districtId: string; preferenceRank: number }>;
  }) {
    return requestJson<{ application: ApplicationRecord }>('/applications', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  updateApplication(
    id: string,
    body: {
      disabilityStatus?: boolean;
      requiresScribe?: boolean;
      districtPreferences?: Array<{ districtId: string; preferenceRank: number }>;
    },
  ) {
    return requestJson<{ application: ApplicationRecord }>(`/applications/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  submitApplication(id: string) {
    return requestJson<{ application: ApplicationRecord }>(`/applications/${id}/submit`, {
      method: 'POST',
    });
  },

  uploadDocument(applicationId: string, documentType: DocumentType, file: File) {
    const formData = new FormData();
    formData.append('documentType', documentType);
    formData.append('file', file);
    return requestJson<{ document: ApplicationDocument }>(
      `/applications/${applicationId}/documents`,
      {
        method: 'POST',
        body: formData,
      },
    );
  },

  downloadDocument(documentId: string, fileName: string): Promise<void> {
    return downloadAuthenticatedFile(
      `${APPLICATION_API_URL}/documents/${documentId}/download`,
      fileName,
    );
  },

  initiatePayment(applicationId: string, idempotencyKey: string) {
    return requestJson<{
      payment: PaymentRecord;
      checkout: RazorpayCheckoutConfig | null;
      idempotentReplay: boolean;
    }>(
      `/applications/${applicationId}/payments`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({}),
      },
    );
  },

  verifyRazorpayPayment(
    applicationId: string,
    body: {
      razorpayOrderId: string;
      razorpayPaymentId: string;
      razorpaySignature: string;
    },
  ) {
    return requestJson<{
      payment: PaymentRecord;
      alreadySettled: boolean;
      checkout: RazorpayCheckoutConfig | null;
    }>(`/applications/${applicationId}/payments/verify`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  getApplicationPayment(applicationId: string, refresh = false) {
    const qs = refresh ? '?refresh=true' : '';
    return requestJson<ApplicationPaymentSummary>(
      `/applications/${applicationId}/payment${qs}`,
    );
  },

  listPayments() {
    return requestJson<{ payments: PaymentRecord[] }>('/payments');
  },

  simulatePaymentAction(
    paymentId: string,
    action: 'success' | 'failure' | 'timeout' | 'duplicate-callback',
  ) {
    return requestJson<Record<string, unknown>>(
      `/simulator/payments/${paymentId}/${action}`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
      null,
    );
  },

  adminListRecruitments(adminSecret: string, includeTest = false) {
    const qs = includeTest ? '?includeTest=true' : '';
    return requestJson<{ recruitments: AdminRecruitmentSummary[] }>(
      `/internal/recruitments${qs}`,
      { method: 'GET', headers: { 'x-admin-secret': adminSecret } },
      null,
    );
  },

  adminCreateRecruitment(
    body: {
      title: string;
      description?: string;
      totalVacancies?: number;
      examinationFee?: number;
      status?: 'DRAFT' | 'OPEN' | 'CLOSED';
    },
    adminSecret: string,
  ) {
    return requestJson<{ recruitment: Recruitment }>(
      '/internal/recruitments',
      {
        method: 'POST',
        headers: { 'x-admin-secret': adminSecret },
        body: JSON.stringify({ ...body, isTestData: false }),
      },
      null,
    );
  },

  adminUpdateRecruitmentStatus(
    id: string,
    status: 'DRAFT' | 'OPEN' | 'CLOSED',
    adminSecret: string,
  ) {
    return requestJson<{ recruitment: Recruitment }>(
      `/internal/recruitments/${id}`,
      {
        method: 'PATCH',
        headers: { 'x-admin-secret': adminSecret },
        body: JSON.stringify({ status }),
      },
      null,
    );
  },
};

export const examApi = {
  listMyAllocations() {
    return requestExamJson<{ allocations: CandidateAllocationRecord[] }>('/allocations/me');
  },

  getApplicationAllocation(applicationId: string) {
    return requestExamJson<{ allocation: CandidateAllocationRecord }>(
      `/allocations/application/${applicationId}`,
    );
  },

  listMyAdmitCards() {
    return requestExamJson<{ admitCards: CandidateAdmitCardResponse[] }>('/admit-cards/me');
  },

  getAdmitCardStatus(applicationId: string) {
    return requestExamJson<CandidateAdmitCardResponse>(
      `/admit-cards/application/${applicationId}`,
    );
  },

  downloadAdmitCard(applicationId: string, fileName: string): Promise<void> {
    return downloadAuthenticatedFile(
      `${EXAMINATION_API_URL}/admit-cards/application/${applicationId}/download`,
      fileName,
    );
  },

  adminGetAllocationSummary(examId: string, adminSecret: string) {
    return requestExamJson<{
      examId: string;
      lifecycleStatus: ExaminationLifecycleStatus;
      examDate?: string | null;
      shift?: string | null;
      totalEligible: number;
      allocatedCount: number;
      unallocatedCount: number;
      reallocationRequiredCount?: number;
      pendingCount: number;
    }>(
      `/allocations/summary?examId=${encodeURIComponent(examId)}`,
      { method: 'GET', headers: { 'x-admin-secret': adminSecret } },
      null,
    );
  },

  adminUpsertExamSchedule(
    examId: string,
    body: { examDate: string | null; shift: string | null },
    adminSecret: string,
  ) {
    return requestExamJson<{
      schedule: { examId: string; examDate: string | null; shift: string | null };
    }>(
      `/examinations/${encodeURIComponent(examId)}/schedule`,
      {
        method: 'PUT',
        headers: { 'x-admin-secret': adminSecret },
        body: JSON.stringify(body),
      },
      null,
    );
  },

  adminListCentres(adminSecret: string) {
    return requestExamJson<{ centres: ExaminationCentreSummary[] }>(
      '/centres',
      { method: 'GET', headers: { 'x-admin-secret': adminSecret } },
      null,
    );
  },

  adminCreateCentre(
    body: {
      centreName: string;
      centreCode: string;
      districtId: string;
      fullAddress: string;
      totalSeatCapacity: number;
      accessibilityFacilities?: Partial<AccessibilityFacilities>;
    },
    adminSecret: string,
  ) {
    return requestExamJson<{ centre: ExaminationCentreSummary }>(
      '/centres',
      {
        method: 'POST',
        headers: { 'x-admin-secret': adminSecret },
        body: JSON.stringify({ ...body, isTestData: false }),
      },
      null,
    );
  },

  adminRunAllocation(examId: string, adminSecret: string) {
    return requestExamJson<{
      examId: string;
      lifecycleStatus: ExaminationLifecycleStatus;
      totalEligible: number;
      allocatedCount: number;
      newlyAllocatedCount: number;
      unallocatedCount: number;
    }>(
      '/allocations/run',
      {
        method: 'POST',
        headers: { 'x-admin-secret': adminSecret },
        body: JSON.stringify({ examId, syncFromApplicationService: true }),
      },
      null,
    );
  },

  adminTriggerAdmitCards(examId: string, adminSecret: string) {
    return requestExamJson<{
      batch: AdmitCardBatchDto;
      jobsCreated: number;
      idempotentReplay: boolean;
    }>(
      '/admit-cards/generate',
      {
        method: 'POST',
        headers: { 'x-admin-secret': adminSecret },
        body: JSON.stringify({ examId }),
      },
      null,
    );
  },

  adminListAdmitCardBatches(examId: string, adminSecret: string) {
    return requestExamJson<{ examId: string; batches: AdmitCardBatchDto[] }>(
      `/admit-cards/batches?examId=${encodeURIComponent(examId)}`,
      { method: 'GET', headers: { 'x-admin-secret': adminSecret } },
      null,
    );
  },

  adminGetBatchDetail(batchId: string, adminSecret: string) {
    return requestExamJson<{ batch: AdmitCardBatchDto; jobs: AdmitCardJobDto[] }>(
      `/admit-cards/batches/${batchId}`,
      { method: 'GET', headers: { 'x-admin-secret': adminSecret } },
      null,
    );
  },

  adminRecoverBatch(batchId: string, adminSecret: string) {
    return requestExamJson<{ incompleteJobsFound: number; enqueuedCount: number }>(
      `/admit-cards/batches/${batchId}/recover`,
      { method: 'POST', headers: { 'x-admin-secret': adminSecret }, body: JSON.stringify({}) },
      null,
    );
  },

  adminListFailures(examId: string, adminSecret: string) {
    return requestExamJson<{ failures: AdmitCardFailureDto[] }>(
      `/admit-cards/failures?examId=${encodeURIComponent(examId)}`,
      { method: 'GET', headers: { 'x-admin-secret': adminSecret } },
      null,
    );
  },
};
