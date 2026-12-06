import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  api,
  evalApi,
  examApi,
  type AdmitCardCandidateStatus,
  type AllocationStatus,
  type ApplicationRecord,
  type CandidateAdmitCardResponse,
  type CandidateAllocationRecord,
  type CandidateEvaluationResultResponse,
  type PaymentRecord,
  type PaymentStatus,
  type Recruitment,
} from '../api/client.ts';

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
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { useAuth } from '../context/AuthContext.tsx';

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

export function DashboardPage() {
  const { user, profile } = useAuth();
  const [applications, setApplications] = useState<ApplicationRecord[]>([]);
  const [recruitments, setRecruitments] = useState<Recruitment[]>([]);
  const [payments, setPayments] = useState<PaymentRecord[]>([]);
  const [allocations, setAllocations] = useState<CandidateAllocationRecord[]>([]);
  const [admitCards, setAdmitCards] = useState<CandidateAdmitCardResponse[]>([]);
  const [evalResults, setEvalResults] = useState<CandidateEvaluationResultResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const [appsRes, recRes, payRes, allocRes, admitCardRes, evalRes] = await Promise.all([
          api.listApplications(),
          api.listRecruitments(),
          api.listPayments(),
          examApi.listMyAllocations().catch(() => ({ allocations: [] })),
          examApi.listMyAdmitCards().catch(() => ({ admitCards: [] })),
          evalApi.listMyResults().catch(() => ({ results: [] })),
        ]);
        if (!active) return;
        setApplications(appsRes.applications);
        setRecruitments(recRes.recruitments);
        setPayments(payRes.payments);
        setAllocations(allocRes.allocations);
        setAdmitCards(admitCardRes.admitCards);
        setEvalResults(evalRes.results);
      } catch (err) {
        if (active) setError(err);
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, []);

  const profileComplete = Boolean(profile?.fullName && profile?.dateOfBirth);

  const latestPaymentByApp = new Map<string, PaymentRecord>();
  for (const p of payments) {
    if (!latestPaymentByApp.has(p.applicationId)) {
      latestPaymentByApp.set(p.applicationId, p);
    }
  }

  const allocationByApp = new Map<string, CandidateAllocationRecord>();
  for (const a of allocations) {
    allocationByApp.set(a.applicationId, a);
  }

  const admitCardByApp = new Map<string, CandidateAdmitCardResponse>();
  for (const ac of admitCards) {
    admitCardByApp.set(ac.applicationId, ac);
  }

  const evalByApp = new Map<string, CandidateEvaluationResultResponse>();
  for (const er of evalResults) {
    evalByApp.set(er.applicationId, er);
  }

  return (
    <div>
      <div className="card">
        <h1>Candidate Dashboard</h1>
        <p className="muted">
          Signed in as <strong>{user?.email}</strong> ({user?.role})
        </p>

        {!profileComplete && (
          <div className="alert alert-info">
            Your candidate profile is incomplete. Please complete your Full Name and Date of Birth
            before submitting an application.{' '}
            <Link to="/profile">Update Profile</Link>
          </div>
        )}

        <div className="btn-row">
          <Link to="/profile" className="btn btn-secondary">
            Manage Profile
          </Link>
          <Link to="/recruitments" className="btn">
            Browse Recruitments
          </Link>
        </div>
      </div>

      <ErrorBanner error={error} />

      <div className="card">
        <h2>My Applications</h2>
        {loading ? (
          <p>Loading applications...</p>
        ) : applications.length === 0 ? (
          <p className="muted">You have not created any applications yet.</p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {applications.map((app) => {
              const payment = latestPaymentByApp.get(app.id);
              const allocation = allocationByApp.get(app.id);
              const admitCardState = admitCardByApp.get(app.id);
              const evalState = evalByApp.get(app.id);
              const effectiveAllocStatus: AllocationStatus | null =
                app.status === 'SUBMITTED' ? (allocation?.status ?? 'PENDING') : null;
              const effectiveAdmitCardStatus: AdmitCardCandidateStatus | null =
                app.status === 'SUBMITTED'
                  ? (admitCardState?.status ?? 'NOT_GENERATED')
                  : null;
              return (
                <li
                  key={app.id}
                  style={{
                    border: '1px solid #e2e8f0',
                    borderRadius: 6,
                    padding: '0.85rem',
                    marginBottom: '0.75rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem' }}>
                    <strong>{app.recruitment.title}</strong>
                    <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                      <span
                        className={`badge ${
                          app.status === 'SUBMITTED' ? 'badge-submitted' : 'badge-draft'
                        }`}
                      >
                        {app.status}
                      </span>
                      {payment && (
                        <span className={`badge ${paymentBadgeClass(payment.status)}`}>
                          FEE: {payment.status}
                        </span>
                      )}
                      {effectiveAllocStatus && (
                        <span className={`badge ${allocationBadgeClass(effectiveAllocStatus)}`}>
                          CENTRE: {effectiveAllocStatus}
                        </span>
                      )}
                      {effectiveAdmitCardStatus && (
                        <span className={`badge ${admitCardBadgeClass(effectiveAdmitCardStatus)}`}>
                          ADMIT CARD: {effectiveAdmitCardStatus}
                        </span>
                      )}
                      {evalState && (
                        <span
                          className={`badge ${
                            evalState.published ? 'badge-paid' : 'badge-pending'
                          }`}
                        >
                          {evalState.published && evalState.result
                            ? `RESULT: ${evalState.result.normalisedMarks} (${evalState.result.marksChanged ? 'REVISED' : `v${evalState.resultVersion}`})`
                            : `EVALUATION: ${evalState.processingStatus}`}
                        </span>
                      )}
                    </div>
                  </div>
                  {app.referenceNumber && (
                    <div>
                      Reference Number: <code>{app.referenceNumber}</code>
                    </div>
                  )}
                  {allocation?.status === 'ALLOCATED' && allocation.centre && (
                    <div className="muted" style={{ fontSize: '0.9rem', marginTop: '0.25rem' }}>
                      Assigned Centre: <strong>{allocation.centre.centreName}</strong> (
                      <code>{allocation.centre.centreCode}</code>) —{' '}
                      {allocation.centre.districtName ?? allocation.centre.districtId}
                    </div>
                  )}
                  {admitCardState?.status === 'READY' && admitCardState.admitCard && (
                    <div className="muted" style={{ fontSize: '0.9rem', marginTop: '0.25rem' }}>
                      Admit Card: <code>{admitCardState.admitCard.admitCardNumber}</code>
                    </div>
                  )}
                  {evalState?.published && evalState.result && (
                    <div className="muted" style={{ fontSize: '0.9rem', marginTop: '0.25rem' }}>
                      Marks: Raw <strong>{evalState.result.rawMarks}</strong> / Normalised{' '}
                      <strong>{evalState.result.normalisedMarks}</strong> (Key v
                      {evalState.result.answerKeyVersion})
                      {evalState.result.marksChanged ? ' — Revised after answer key update' : ''}
                    </div>
                  )}
                  <div className="btn-row" style={{ marginTop: '0.6rem' }}>
                    <Link to={`/applications/${app.id}`} className="btn btn-secondary">
                      View Details, Admit Card & Result
                    </Link>
                    {app.status === 'DRAFT' && (
                      <Link to={`/applications/${app.id}/edit`} className="btn">
                        Continue Editing Draft
                      </Link>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="card">
        <h2>Payment History</h2>
        {loading ? (
          <p>Loading payment history...</p>
        ) : payments.length === 0 ? (
          <p className="muted">No payment transactions recorded yet.</p>
        ) : (
          <table className="kv-table">
            <thead>
              <tr>
                <th>Application</th>
                <th>Order Reference</th>
                <th>Amount</th>
                <th>Status</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {payments.map((p) => (
                <tr key={p.id}>
                  <td>
                    <Link to={`/applications/${p.applicationId}`}>
                      {p.application?.referenceNumber ?? p.applicationId.slice(0, 8)}
                    </Link>
                  </td>
                  <td>
                    <code>{p.gatewayOrderId}</code>
                  </td>
                  <td>₹{(p.amount / 100).toFixed(0)}</td>
                  <td>
                    <span className={`badge ${paymentBadgeClass(p.status)}`}>{p.status}</span>
                  </td>
                  <td>{new Date(p.paidAt ?? p.updatedAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2>Available Recruitments</h2>
        {loading ? (
          <p>Loading recruitments...</p>
        ) : recruitments.length === 0 ? (
          <p className="muted">No recruitments available right now.</p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {recruitments.map((rec) => (
              <li
                key={rec.id}
                style={{
                  border: '1px solid #e2e8f0',
                  borderRadius: 6,
                  padding: '0.85rem',
                  marginBottom: '0.75rem',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem' }}>
                  <strong>{rec.title}</strong>
                  <span className={`badge ${rec.status === 'OPEN' ? 'badge-open' : ''}`}>
                    {rec.status}
                  </span>
                </div>
                <p className="muted" style={{ margin: '0.4rem 0' }}>
                  Vacancies: {rec.totalVacancies} | Fee: ₹{rec.examinationFee} | Closes:{' '}
                  {new Date(rec.applicationEndDate).toLocaleDateString()}
                </p>
                <Link to={`/recruitments/${rec.id}`} className="btn btn-secondary">
                  View Recruitment Details
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
