import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ApiError,
  api,
  evalApi,
  examApi,
  type AccessibilityFacilities,
  type AdmitCardCandidateStatus,
  type AllocationStatus,
  type ApplicationPaymentSummary,
  type ApplicationRecord,
  type CandidateAdmitCardResponse,
  type CandidateAllocationRecord,
  type CandidateEvaluationResultResponse,
  type PaymentStatus,
  type RazorpayCheckoutConfig,
} from '../api/client.ts';
import { loadRazorpayCheckoutScript } from '../api/razorpay.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { useAuth } from '../context/AuthContext.tsx';

function admitCardBadgeClass(status: AdmitCardCandidateStatus): string {
  switch (status) {
    case 'READY':
      return 'badge-paid';
    case 'FAILED':
    case 'INVALIDATED':
      return 'badge-failed';
    case 'PENDING':
    case 'PROCESSING':
      return 'badge-pending';
    default:
      return 'badge-draft';
  }
}

function allocationBadgeClass(status: AllocationStatus): string {
  switch (status) {
    case 'ALLOCATED':
      return 'badge-paid';
    case 'UNALLOCATED':
      return 'badge-failed';
    default:
      return 'badge-pending';
  }
}

function allocationStatusLabel(status: AllocationStatus): string {
  switch (status) {
    case 'ALLOCATED':
      return 'Allocated';
    case 'UNALLOCATED':
      return 'Unallocated';
    default:
      return 'Pending';
  }
}

function formatFacilitiesSummary(facilities: AccessibilityFacilities): string {
  const tags: string[] = [];
  if (facilities.wheelchairAccess) tags.push('Wheelchair Access');
  if (facilities.groundFloorAvailable) tags.push('Ground Floor Available');
  if (facilities.scribeRoomSupport) tags.push('Scribe Room Support');
  if (facilities.accessibleWashroom) tags.push('Accessible Washroom');
  return tags.length > 0 ? tags.join(', ') : 'Standard facilities (no specialized PwBD/scribe aids listed)';
}

function paymentBadgeClass(status: PaymentStatus): string {
  switch (status) {
    case 'SUCCESS':
      return 'badge-paid';
    case 'WAIVED':
      return 'badge-waived';
    case 'FAILED':
      return 'badge-failed';
    case 'RECONCILIATION_REQUIRED':
      return 'badge-reconcile';
    default:
      return 'badge-pending';
  }
}

function formatInrFromPaise(paise: number): string {
  return `₹${(paise / 100).toFixed(0)}`;
}

function createIdempotencyKey(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? `pay_${crypto.randomUUID()}`
    : `pay_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function ApplicationDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { user, profile } = useAuth();
  const [application, setApplication] = useState<ApplicationRecord | null>(null);
  const [paymentSummary, setPaymentSummary] = useState<ApplicationPaymentSummary | null>(null);
  const [allocation, setAllocation] = useState<CandidateAllocationRecord | null>(null);
  const [admitCardState, setAdmitCardState] = useState<CandidateAdmitCardResponse | null>(null);
  const [photoUpdateFile, setPhotoUpdateFile] = useState<File | null>(null);
  const [updatingPhoto, setUpdatingPhoto] = useState(false);
  const [photoUpdateNotice, setPhotoUpdateNotice] = useState<string | null>(null);
  const [evalResultState, setEvalResultState] = useState<CandidateEvaluationResultResponse | null>(
    null,
  );
  const [refreshingAllocation, setRefreshingAllocation] = useState(false);
  const [refreshingAdmitCard, setRefreshingAdmitCard] = useState(false);
  const [downloadingAdmitCard, setDownloadingAdmitCard] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => createIdempotencyKey());
  const [loading, setLoading] = useState(true);
  const [paying, setPaying] = useState(false);
  const [refreshingPayment, setRefreshingPayment] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [paymentMessage, setPaymentMessage] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const loadAdmitCard = useCallback(async (app: ApplicationRecord) => {
    if (app.status !== 'SUBMITTED') {
      setAdmitCardState(null);
      return;
    }
    try {
      const cardRes = await examApi.getAdmitCardStatus(app.id);
      setAdmitCardState(cardRes);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setAdmitCardState(null);
      }
    }
  }, []);

  const loadAllocation = useCallback(async (app: ApplicationRecord) => {
    if (app.status !== 'SUBMITTED') {
      setAllocation(null);
      setAdmitCardState(null);
      return;
    }
    try {
      const allocRes = await examApi.getApplicationAllocation(app.id);
      setAllocation(allocRes.allocation);
      if (allocRes.allocation.status === 'ALLOCATED') {
        await loadAdmitCard(app);
      } else {
        setAdmitCardState(null);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setAllocation({
          applicationId: app.id,
          candidateId: app.candidateId,
          examId: app.recruitmentId,
          referenceNumber: app.referenceNumber,
          submittedAt: app.submittedAt ?? app.updatedAt,
          status: 'PENDING',
          centre: null,
          preferredDistrictId: null,
          preferenceRankUsed: null,
          examDate: null,
          shift: null,
          sessionKey: 'DEFAULT',
          accessibilityRequired: app.disabilityStatus || app.requiresScribe,
          disabilityStatus: app.disabilityStatus,
          requiresScribe: app.requiresScribe,
          accessibilitySatisfied: true,
          reason: 'Allocation has not been executed yet',
          allocatedAt: null,
        });
      }
    }
  }, [loadAdmitCard]);

  const loadData = useCallback(async () => {
    if (!id) return;
    try {
      const [appRes, payRes] = await Promise.all([
        api.getApplication(id),
        api.getApplicationPayment(id, false),
      ]);
      setApplication(appRes.application);
      setPaymentSummary(payRes);
      await loadAllocation(appRes.application);
      if (appRes.application.status === 'SUBMITTED') {
        const evalRes = await evalApi
          .getCandidateResult(appRes.application.id)
          .catch(() => null);
        setEvalResultState(evalRes);
      } else {
        setEvalResultState(null);
      }
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [id, loadAllocation]);

  const handleRefreshAllocation = async () => {
    if (!application) return;
    setError(null);
    setRefreshingAllocation(true);
    try {
      await loadAllocation(application);
    } catch (err) {
      setError(err);
    } finally {
      setRefreshingAllocation(false);
    }
  };

  const handleRefreshAdmitCard = async () => {
    if (!application) return;
    setError(null);
    setRefreshingAdmitCard(true);
    try {
      await loadAdmitCard(application);
    } catch (err) {
      setError(err);
    } finally {
      setRefreshingAdmitCard(false);
    }
  };

  const handleDownloadAdmitCard = async () => {
    if (!application || !admitCardState?.admitCard) return;
    setError(null);
    setDownloadingAdmitCard(true);
    try {
      await examApi.downloadAdmitCard(application.id, admitCardState.admitCard.fileName);
    } catch (err) {
      setError(err);
    } finally {
      setDownloadingAdmitCard(false);
    }
  };

  const handlePhotoUpdate = async () => {
    if (!application || !photoUpdateFile) return;
    setError(null);
    setPhotoUpdateNotice(null);
    setUpdatingPhoto(true);
    try {
      const res = await api.updateApplicationPhoto(application.id, photoUpdateFile);
      setPhotoUpdateFile(null);
      setPhotoUpdateNotice(
        res.photoUpdateEventQueued
          ? 'Photograph updated. Any issued admit card has been invalidated and a replacement card is queued.'
          : 'Photograph updated.',
      );
      await loadData();
    } catch (err) {
      setError(err);
    } finally {
      setUpdatingPhoto(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleDownload = async (docId: string, fileName: string) => {
    setError(null);
    try {
      await api.downloadDocument(docId, fileName);
    } catch (err) {
      setError(err);
    }
  };

  const openRazorpayModal = async (checkout: RazorpayCheckoutConfig) => {
    if (!id) return;
    await loadRazorpayCheckoutScript();
    if (!window.Razorpay) {
      throw new Error('Razorpay Checkout SDK is unavailable');
    }

    const rzp = new window.Razorpay({
      key: checkout.keyId,
      amount: checkout.amount,
      currency: checkout.currency,
      name: checkout.name,
      description: checkout.description,
      order_id: checkout.orderId,
      prefill: {
        name: profile?.fullName ?? undefined,
        email: user?.email ?? undefined,
        contact: user?.mobile ?? undefined,
      },
      theme: {
        color: '#2563eb',
      },
      handler: async (rzpResponse) => {
        setError(null);
        setPaying(true);
        setPaymentMessage('Verifying Razorpay signature on server...');
        try {
          await api.verifyRazorpayPayment(id, {
            razorpayOrderId: rzpResponse.razorpay_order_id,
            razorpayPaymentId: rzpResponse.razorpay_payment_id,
            razorpaySignature: rzpResponse.razorpay_signature,
          });
          const refreshed = await api.getApplicationPayment(id, false);
          setPaymentSummary(refreshed);
          setPaymentMessage('Payment verified and confirmed by server.');
        } catch (verifyErr) {
          setError(verifyErr);
          const refreshed = await api.getApplicationPayment(id, false).catch(() => null);
          if (refreshed) setPaymentSummary(refreshed);
        } finally {
          setPaying(false);
        }
      },
      modal: {
        ondismiss: () => {
          setPaying(false);
          setPaymentMessage(
            'Razorpay checkout closed. Your order remains pending — resume checkout or click Refresh Payment Status.',
          );
        },
      },
    });

    rzp.on('payment.failed', () => {
      setPaymentMessage(
        'Razorpay reported a payment attempt failure. Click Refresh Payment Status to sync.',
      );
      setPaying(false);
    });

    rzp.open();
  };

  const handlePay = async () => {
    if (!id) return;
    setError(null);
    setPaymentMessage(null);
    setPaying(true);
    try {
      const res = await api.initiatePayment(id, idempotencyKey);
      const refreshed = await api.getApplicationPayment(id, false);
      setPaymentSummary(refreshed);

      const checkout = res.checkout ?? refreshed.checkout;
      if (checkout && checkout.provider === 'RAZORPAY') {
        await openRazorpayModal(checkout);
        return;
      }

      setPaymentMessage(
        res.idempotentReplay
          ? 'Returned existing payment attempt safely.'
          : 'Payment initiated. Waiting for gateway confirmation.',
      );
    } catch (err) {
      setError(err);
    } finally {
      setPaying(false);
    }
  };

  const handleResumeRazorpay = async () => {
    if (!paymentSummary?.checkout) return;
    setError(null);
    setPaymentMessage(null);
    setPaying(true);
    try {
      await openRazorpayModal(paymentSummary.checkout);
    } catch (err) {
      setError(err);
      setPaying(false);
    }
  };

  const handleRefreshPayment = async () => {
    if (!id) return;
    setError(null);
    setPaymentMessage(null);
    setRefreshingPayment(true);
    try {
      const refreshed = await api.getApplicationPayment(id, true);
      setPaymentSummary(refreshed);
      if (refreshed.payment?.status === 'FAILED') {
        setIdempotencyKey(createIdempotencyKey());
      }
      setPaymentMessage('Payment status refreshed from backend.');
    } catch (err) {
      setError(err);
    } finally {
      setRefreshingPayment(false);
    }
  };

  const handleSimulator = async (
    action: 'success' | 'failure' | 'timeout' | 'duplicate-callback',
  ) => {
    if (!id || !paymentSummary?.payment) return;
    setError(null);
    setPaymentMessage(null);
    setSimulating(true);
    try {
      await api.simulatePaymentAction(paymentSummary.payment.id, action);
      const refreshed = await api.getApplicationPayment(id, false);
      setPaymentSummary(refreshed);
      if (refreshed.payment?.status === 'FAILED') {
        setIdempotencyKey(createIdempotencyKey());
      }
      setPaymentMessage(`Simulator executed "${action}".`);
    } catch (err) {
      setError(err);
    } finally {
      setSimulating(false);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <p>Loading application details...</p>
      </div>
    );
  }

  const payment = paymentSummary?.payment ?? null;
  const canPay =
    application?.status === 'SUBMITTED' &&
    !paymentSummary?.waived &&
    (!payment || payment.status === 'FAILED');

  return (
    <div>
      <div className="card">
        <h1>Application Status & Details</h1>
        <ErrorBanner error={error} />

        {application && (
          <>
            <table className="kv-table">
              <tbody>
                <tr>
                  <th>Application ID</th>
                  <td>
                    <code>{application.id}</code>
                  </td>
                </tr>
                <tr>
                  <th>Recruitment</th>
                  <td>{application.recruitment.title}</td>
                </tr>
                <tr>
                  <th>Status</th>
                  <td>
                    <span
                      className={`badge ${
                        application.status === 'SUBMITTED' ? 'badge-submitted' : 'badge-draft'
                      }`}
                    >
                      {application.status}
                    </span>
                  </td>
                </tr>
                <tr>
                  <th>Reference Number</th>
                  <td>
                    {application.referenceNumber ? (
                      <code>{application.referenceNumber}</code>
                    ) : (
                      'Assigned upon final submission'
                    )}
                  </td>
                </tr>
                <tr>
                  <th>Submitted At</th>
                  <td>
                    {application.submittedAt
                      ? new Date(application.submittedAt).toLocaleString()
                      : 'Not submitted yet'}
                  </td>
                </tr>
                <tr>
                  <th>Disability / Scribe</th>
                  <td>
                    Disability: {application.disabilityStatus ? 'Yes' : 'No'} | Scribe:{' '}
                    {application.requiresScribe ? 'Yes' : 'No'}
                  </td>
                </tr>
              </tbody>
            </table>

            <h3>District Preferences</h3>
            {application.districtPreferences.length === 0 ? (
              <p className="muted">No district preferences saved yet.</p>
            ) : (
              <ol>
                {application.districtPreferences.map((pref) => (
                  <li key={pref.preferenceRank}>
                    Rank {pref.preferenceRank}: {pref.district}
                  </li>
                ))}
              </ol>
            )}

            {application.selectedJobPosts && application.selectedJobPosts.length > 0 && (
              <>
                <h3>Selected Job Posts</h3>
                <ol>
                  {application.selectedJobPosts.map((sp) => (
                    <li key={sp.id}>
                      <strong>{sp.jobPost.postCode}</strong> — {sp.jobPost.postName} (
                      {sp.jobPost.departmentName})
                    </li>
                  ))}
                </ol>
              </>
            )}

            <h3>Documents</h3>
            {application.documents.length === 0 ? (
              <p className="muted">No documents uploaded yet.</p>
            ) : (
              <ul>
                {application.documents.map((doc) => (
                  <li key={doc.id} style={{ marginBottom: '0.4rem' }}>
                    <strong>{doc.documentType}</strong>: {doc.fileName} (
                    {Math.round(doc.fileSize / 1024)} KB){' '}
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => void handleDownload(doc.id, doc.fileName)}
                    >
                      Download
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <div className="btn-row" style={{ marginTop: '1rem' }}>
              {application.status === 'DRAFT' && (
                <>
                  <Link to={`/applications/${application.id}/edit`} className="btn">
                    Continue Editing Draft
                  </Link>
                  <Link
                    to={`/applications/${application.id}/documents`}
                    className="btn btn-secondary"
                  >
                    Upload Documents
                  </Link>
                  <Link
                    to={`/applications/${application.id}/review`}
                    className="btn btn-secondary"
                  >
                    Review & Submit
                  </Link>
                </>
              )}
              <Link to="/dashboard" className="btn btn-secondary">
                Back to Dashboard
              </Link>
            </div>

            {application.status === 'SUBMITTED' && (
              <div
                style={{
                  marginTop: '1rem',
                  paddingTop: '0.85rem',
                  borderTop: '1px solid #e2e8f0',
                }}
              >
                <h4 style={{ marginTop: 0 }}>Update Photograph (Triggers Admit Card Replacement)</h4>
                {photoUpdateNotice && (
                  <div className="alert alert-info" style={{ marginBottom: '0.75rem' }}>
                    {photoUpdateNotice}
                  </div>
                )}
                <div className="btn-row" style={{ alignItems: 'center' }}>
                  <input
                    type="file"
                    accept="image/jpeg,image/png"
                    onChange={(e) => setPhotoUpdateFile(e.target.files?.[0] ?? null)}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={!photoUpdateFile || updatingPhoto}
                    onClick={() => void handlePhotoUpdate()}
                  >
                    {updatingPhoto ? 'Updating Photo...' : 'Upload New Photo'}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {application?.status === 'SUBMITTED' && allocation && (
        <div className="card">
          <h2>Examination Centre Allocation</h2>

          <table className="kv-table" style={{ marginBottom: '1rem' }}>
            <tbody>
              <tr>
                <th>Allocation Status</th>
                <td>
                  <span className={`badge ${allocationBadgeClass(allocation.status)}`}>
                    {allocationStatusLabel(allocation.status)}
                  </span>
                </td>
              </tr>

              {(allocation.examDate || allocation.shift) && (
                <tr>
                  <th>Examination Day & Shift</th>
                  <td>
                    {[allocation.examDate, allocation.shift].filter(Boolean).join(' — ')}
                  </td>
                </tr>
              )}

              {allocation.status === 'ALLOCATED' && allocation.centre && (
                <>
                  <tr>
                    <th>Assigned Centre</th>
                    <td>
                      <strong>{allocation.centre.centreName}</strong> (
                      <code>{allocation.centre.centreCode}</code>)
                    </td>
                  </tr>
                  <tr>
                    <th>District</th>
                    <td>
                      {allocation.centre.districtName ?? allocation.centre.districtId}
                      {allocation.preferenceRankUsed
                        ? ` (Preference Rank #${allocation.preferenceRankUsed})`
                        : ''}
                    </td>
                  </tr>
                  <tr>
                    <th>Complete Address</th>
                    <td>{allocation.centre.fullAddress}</td>
                  </tr>
                  <tr>
                    <th>Allocated At</th>
                    <td>
                      {allocation.allocatedAt
                        ? new Date(allocation.allocatedAt).toLocaleString()
                        : 'Confirmed'}
                    </td>
                  </tr>
                  <tr>
                    <th>Accessibility Provision</th>
                    <td>
                      {allocation.accessibilityRequired ? (
                        <>
                          <strong>Required & Verified</strong> —{' '}
                          {formatFacilitiesSummary(allocation.centre.accessibilityFacilities)}
                          {allocation.centre.accessibilityFacilities.notes
                            ? ` (${allocation.centre.accessibilityFacilities.notes})`
                            : ''}
                        </>
                      ) : (
                        <>
                          Standard seating (Centre facilities:{' '}
                          {formatFacilitiesSummary(allocation.centre.accessibilityFacilities)})
                        </>
                      )}
                    </td>
                  </tr>
                </>
              )}

              {allocation.status !== 'ALLOCATED' && (
                <>
                  <tr>
                    <th>Accessibility Requirement</th>
                    <td>
                      {allocation.accessibilityRequired
                        ? `Requested (PwBD: ${allocation.disabilityStatus ? 'Yes' : 'No'}, Scribe: ${
                            allocation.requiresScribe ? 'Yes' : 'No'
                          })`
                        : 'None requested'}
                    </td>
                  </tr>
                  {allocation.reason && (
                    <tr>
                      <th>Details</th>
                      <td>{allocation.reason}</td>
                    </tr>
                  )}
                </>
              )}
            </tbody>
          </table>

          {allocation.status === 'PENDING' && (
            <div className="alert alert-info">
              {allocation.reallocationRequired
                ? 'Your previously assigned examination centre was cancelled. Your allocation is Pending while an admin-controlled reallocation batch assigns a replacement centre.'
                : allocation.lifecycleStatus === 'NOT_STARTED'
                  ? 'Examination centre allocation has not started yet. Your submitted application is queued for an admin-controlled batch.'
                  : allocation.reason ??
                    'Your submitted application is awaiting an admin-controlled examination centre allocation batch.'}
            </div>
          )}

          {allocation.status === 'ALLOCATED' && allocation.reallocatedAt && (
            <div className="alert alert-info">
              Your centre assignment was updated by an admin reallocation batch
              {allocation.previousCentre
                ? ` (replaced cancelled centre ${allocation.previousCentre.centreCode})`
                : ''}
              .
            </div>
          )}

          {allocation.status === 'UNALLOCATED' && (
            <div className="alert alert-error">
              Allocation was attempted, but no suitable seat was available:{' '}
              {allocation.reason ?? 'No suitable centre available.'}
            </div>
          )}

          <div className="btn-row">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={refreshingAllocation}
              onClick={() => void handleRefreshAllocation()}
            >
              {refreshingAllocation ? 'Refreshing...' : 'Refresh Allocation Status'}
            </button>
          </div>
        </div>
      )}

      {application?.status === 'SUBMITTED' &&
        (allocation?.status === 'ALLOCATED' || admitCardState?.status === 'INVALIDATED') &&
        admitCardState && (
        <div className="card">
          <h2>Admit Card</h2>

          <table className="kv-table" style={{ marginBottom: '1rem' }}>
            <tbody>
              <tr>
                <th>Generation Status</th>
                <td>
                  <span className={`badge ${admitCardBadgeClass(admitCardState.status)}`}>
                    {admitCardState.status}
                  </span>
                </td>
              </tr>
              {admitCardState.admitCard && (
                <>
                  <tr>
                    <th>Admit Card Number</th>
                    <td>
                      <code>{admitCardState.admitCard.admitCardNumber}</code>
                    </td>
                  </tr>
                  <tr>
                    <th>Generated At</th>
                    <td>{new Date(admitCardState.admitCard.generatedAt).toLocaleString()}</td>
                  </tr>
                  <tr>
                    <th>QR Verification ID</th>
                    <td>
                      <code>{admitCardState.admitCard.qrCodePayload}</code>
                    </td>
                  </tr>
                </>
              )}
              {admitCardState.job?.lastError && (
                <tr>
                  <th>Last Error</th>
                  <td>{admitCardState.job.lastError}</td>
                </tr>
              )}
            </tbody>
          </table>

          {admitCardState.status === 'NOT_GENERATED' && (
            <div className="alert alert-info">
              Admit card generation has not started for this examination yet.
            </div>
          )}

          {(admitCardState.status === 'PENDING' || admitCardState.status === 'PROCESSING') && (
            <div className="alert alert-info">
              Your admit card PDF is currently queued/generating in the background. Click Refresh
              Admit Card Status shortly.
            </div>
          )}

          {admitCardState.status === 'INVALIDATED' && (
            <div className="alert alert-error">
              {admitCardState.invalidationReason ??
                'Your examination centre allocation or schedule changed; this admit card is no longer valid for download.'}
            </div>
          )}

          <div className="btn-row">
            {admitCardState.status === 'READY' && admitCardState.admitCard && (
              <button
                type="button"
                className="btn"
                disabled={downloadingAdmitCard}
                onClick={() => void handleDownloadAdmitCard()}
              >
                {downloadingAdmitCard ? 'Downloading PDF...' : 'Download Admit Card (PDF)'}
              </button>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              disabled={refreshingAdmitCard}
              onClick={() => void handleRefreshAdmitCard()}
            >
              {refreshingAdmitCard ? 'Refreshing...' : 'Refresh Admit Card Status'}
            </button>
          </div>
        </div>
      )}

      {application?.status === 'SUBMITTED' && evalResultState && (
        <div className="card">
          <h2>Evaluation & Examination Result</h2>
          <table className="kv-table" style={{ marginBottom: '1rem' }}>
            <tbody>
              <tr>
                <th>Shift</th>
                <td>{evalResultState.shiftCode}</td>
              </tr>
              <tr>
                <th>Evaluation Status</th>
                <td>
                  <span
                    className={`badge ${
                      evalResultState.published ? 'badge-paid' : 'badge-pending'
                    }`}
                  >
                    {evalResultState.processingStatus}
                  </span>
                </td>
              </tr>
              <tr>
                <th>Publication Status</th>
                <td>
                  {evalResultState.publicationStatus}
                  {evalResultState.resultVersion ? ` (Result v${evalResultState.resultVersion})` : ''}
                  {!evalResultState.published && evalResultState.scheduledPublishAt
                    ? ` — Scheduled for ${new Date(evalResultState.scheduledPublishAt).toLocaleString()}`
                    : ''}
                </td>
              </tr>
              {evalResultState.published && evalResultState.result && (
                <>
                  <tr>
                    <th>Raw Marks</th>
                    <td>
                      <strong>{evalResultState.result.rawMarks}</strong>
                      {evalResultState.result.maxMarks !== null
                        ? ` / ${evalResultState.result.maxMarks}`
                        : ''}
                      {evalResultState.result.previousRawMarks !== null &&
                      evalResultState.result.previousRawMarks !== evalResultState.result.rawMarks
                        ? ` (Previous: ${evalResultState.result.previousRawMarks})`
                        : ''}
                    </td>
                  </tr>
                  <tr>
                    <th>Normalised Marks</th>
                    <td>
                      <strong>{evalResultState.result.normalisedMarks}</strong>
                      {evalResultState.result.previousNormalisedMarks !== null &&
                      evalResultState.result.previousNormalisedMarks !==
                        evalResultState.result.normalisedMarks
                        ? ` (Previous: ${evalResultState.result.previousNormalisedMarks})`
                        : ''}
                    </td>
                  </tr>
                  <tr>
                    <th>Answer Key & Normalisation Version</th>
                    <td>
                      Answer Key v{evalResultState.result.answerKeyVersion} | Normalisation v
                      {evalResultState.result.normalisationVersion}
                    </td>
                  </tr>
                  <tr>
                    <th>Question Summary</th>
                    <td>
                      Correct: {evalResultState.result.correctCount ?? '—'} | Wrong:{' '}
                      {evalResultState.result.wrongCount ?? '—'} | Blank:{' '}
                      {evalResultState.result.blankCount ?? '—'} | Dropped (+1):{' '}
                      {evalResultState.result.droppedAwardedCount ?? 0}
                    </td>
                  </tr>
                  {evalResultState.result.marksChanged && (
                    <tr>
                      <th>Mark Revision Reason</th>
                      <td>{evalResultState.result.revisionDeltaReason}</td>
                    </tr>
                  )}
                </>
              )}
            </tbody>
          </table>

          {!evalResultState.published && (
            <div className="alert alert-info">
              Final marks will become visible once results are officially published after key
              verification and normalisation.
            </div>
          )}

          {evalResultState.published && evalResultState.history.length > 0 && (
            <div>
              <h3>Evaluation & Revision Audit Trail</h3>
              <table className="kv-table">
                <thead>
                  <tr>
                    <th>Event</th>
                    <th>Key Ver.</th>
                    <th>Previous</th>
                    <th>Updated</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {evalResultState.history.map((h, idx) => (
                    <tr key={`${h.action}-${idx}`}>
                      <td>{h.action}</td>
                      <td>{h.answerKeyVersion ?? '—'}</td>
                      <td>{h.previousRawMarks ?? '—'}</td>
                      <td>{h.newRawMarks ?? '—'}</td>
                      <td>{h.reason ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {paymentSummary && (
        <div className="card">
          <h2>Examination Fee & Payment</h2>

          {paymentMessage && (
            <div className="alert alert-info" role="status">
              {paymentMessage}
            </div>
          )}

          <p>
            Examination Fee: <strong>{formatInrFromPaise(paymentSummary.feeAmount)}</strong>{' '}
            ({paymentSummary.currency})
          </p>

          {paymentSummary.waived && paymentSummary.feeWaiver && (
            <div className="alert alert-success">
              <strong>Fee Waived ({formatInrFromPaise(0)} payable):</strong>{' '}
              {paymentSummary.feeWaiver.reason}
            </div>
          )}

          {application?.status === 'DRAFT' && !paymentSummary.waived && (
            <div className="alert alert-info">
              Submit your application first before paying the examination fee.
            </div>
          )}

          {payment && (
            <table className="kv-table" style={{ marginBottom: '1rem' }}>
              <tbody>
                <tr>
                  <th>Payment Status</th>
                  <td>
                    <span className={`badge ${paymentBadgeClass(payment.status)}`}>
                      {payment.status}
                    </span>
                  </td>
                </tr>
                <tr>
                  <th>Provider</th>
                  <td>{payment.provider}</td>
                </tr>
                <tr>
                  <th>Internal Payment ID</th>
                  <td>
                    <code>{payment.id}</code>
                  </td>
                </tr>
                <tr>
                  <th>Gateway Order Reference</th>
                  <td>
                    <code>{payment.razorpayOrderId ?? payment.gatewayOrderId}</code>
                  </td>
                </tr>
                <tr>
                  <th>Gateway Payment Reference</th>
                  <td>
                    {payment.razorpayPaymentId ?? payment.gatewayPaymentId ? (
                      <code>{payment.razorpayPaymentId ?? payment.gatewayPaymentId}</code>
                    ) : (
                      'Pending gateway confirmation'
                    )}
                  </td>
                </tr>
                <tr>
                  <th>Amount</th>
                  <td>
                    {formatInrFromPaise(payment.amount)} ({payment.currency})
                  </td>
                </tr>
                <tr>
                  <th>Created At</th>
                  <td>{new Date(payment.createdAt).toLocaleString()}</td>
                </tr>
                <tr>
                  <th>Paid / Settled At</th>
                  <td>
                    {payment.paidAt
                      ? new Date(payment.paidAt).toLocaleString()
                      : 'Not settled yet'}
                  </td>
                </tr>
                {payment.reconciliationNote && (
                  <tr>
                    <th>Notes</th>
                    <td>{payment.reconciliationNote}</td>
                  </tr>
                )}
              </tbody>
            </table>
          )}

          {payment &&
            (payment.status === 'PENDING' ||
              payment.status === 'CREATED' ||
              payment.status === 'RECONCILIATION_REQUIRED') && (
              <div className="alert alert-info">
                Payment confirmation is pending with the gateway. If the gateway timed out or
                confirmation was delayed, do not pay again — resume checkout or click Refresh
                Payment Status below.
              </div>
            )}

          {payment?.status === 'SUCCESS' && (
            <div className="alert alert-success">
              Examination fee payment confirmed. No further payment is required.
            </div>
          )}

          {payment?.status === 'FAILED' && (
            <div className="alert alert-error">
              Your previous payment attempt failed. You may initiate a fresh payment attempt.
            </div>
          )}

          <div className="btn-row">
            {canPay && (
              <button
                type="button"
                className="btn"
                disabled={paying}
                onClick={() => void handlePay()}
              >
                {paying
                  ? 'Processing Payment...'
                  : `Pay ${formatInrFromPaise(paymentSummary.feeAmount)}`}
              </button>
            )}
            {!canPay &&
              payment?.status === 'PENDING' &&
              paymentSummary.checkout?.provider === 'RAZORPAY' && (
                <button
                  type="button"
                  className="btn"
                  disabled={paying}
                  onClick={() => void handleResumeRazorpay()}
                >
                  {paying ? 'Opening Checkout...' : 'Complete Razorpay Checkout'}
                </button>
              )}
            {payment && (
              <button
                type="button"
                className="btn btn-secondary"
                disabled={refreshingPayment}
                onClick={() => void handleRefreshPayment()}
              >
                {refreshingPayment ? 'Refreshing...' : 'Refresh Payment Status'}
              </button>
            )}
          </div>

          {import.meta.env.DEV &&
            payment &&
            (payment.status === 'PENDING' || payment.status === 'SUCCESS') && (
              <div
                style={{
                  marginTop: '1rem',
                  paddingTop: '0.85rem',
                  borderTop: '1px solid #e2e8f0',
                }}
              >
                <p className="muted" style={{ marginTop: 0 }}>
                  <strong>Development Gateway Simulator:</strong>
                </p>
                <div className="btn-row">
                  {payment.status === 'PENDING' && (
                    <>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={simulating}
                        onClick={() => void handleSimulator('success')}
                      >
                        Simulate Success
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={simulating}
                        onClick={() => void handleSimulator('timeout')}
                      >
                        Simulate Timeout
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={simulating}
                        onClick={() => void handleSimulator('failure')}
                      >
                        Simulate Failure
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={simulating}
                    onClick={() => void handleSimulator('duplicate-callback')}
                  >
                    Simulate Duplicate Callback
                  </button>
                </div>
              </div>
            )}
        </div>
      )}
    </div>
  );
}
