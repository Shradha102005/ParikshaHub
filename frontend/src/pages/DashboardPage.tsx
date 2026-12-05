import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  api,
  type ApplicationRecord,
  type PaymentRecord,
  type PaymentStatus,
  type Recruitment,
} from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { useAuth } from '../context/AuthContext.tsx';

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
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const [appsRes, recRes, payRes] = await Promise.all([
          api.listApplications(),
          api.listRecruitments(),
          api.listPayments(),
        ]);
        if (!active) return;
        setApplications(appsRes.applications);
        setRecruitments(recRes.recruitments);
        setPayments(payRes.payments);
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
                    <div style={{ display: 'flex', gap: '0.4rem' }}>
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
                    </div>
                  </div>
                  {app.referenceNumber && (
                    <div>
                      Reference Number: <code>{app.referenceNumber}</code>
                    </div>
                  )}
                  <div className="btn-row" style={{ marginTop: '0.6rem' }}>
                    <Link to={`/applications/${app.id}`} className="btn btn-secondary">
                      View Details & Payment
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
