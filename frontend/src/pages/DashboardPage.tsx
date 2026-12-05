import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type ApplicationRecord, type Recruitment } from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { useAuth } from '../context/AuthContext.tsx';

export function DashboardPage() {
  const { user, profile } = useAuth();
  const [applications, setApplications] = useState<ApplicationRecord[]>([]);
  const [recruitments, setRecruitments] = useState<Recruitment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const [appsRes, recRes] = await Promise.all([
          api.listApplications(),
          api.listRecruitments(),
        ]);
        if (!active) return;
        setApplications(appsRes.applications);
        setRecruitments(recRes.recruitments);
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
            {applications.map((app) => (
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
                  <span
                    className={`badge ${
                      app.status === 'SUBMITTED' ? 'badge-submitted' : 'badge-draft'
                    }`}
                  >
                    {app.status}
                  </span>
                </div>
                {app.referenceNumber && (
                  <div>
                    Reference Number: <code>{app.referenceNumber}</code>
                  </div>
                )}
                <div className="btn-row" style={{ marginTop: '0.6rem' }}>
                  <Link to={`/applications/${app.id}`} className="btn btn-secondary">
                    View Details
                  </Link>
                  {app.status === 'DRAFT' && (
                    <Link to={`/applications/${app.id}/edit`} className="btn">
                      Continue Editing Draft
                    </Link>
                  )}
                </div>
              </li>
            ))}
          </ul>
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
