import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, type ApplicationRecord } from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';

export function ApplicationConfirmationPage() {
  const { id } = useParams<{ id: string }>();
  const [application, setApplication] = useState<ApplicationRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (!id) return;
      try {
        const res = await api.getApplication(id);
        if (active) setApplication(res.application);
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
  }, [id]);

  if (loading) {
    return (
      <div className="card">
        <p>Loading confirmation...</p>
      </div>
    );
  }

  return (
    <div className="card">
      <h1>Application Submitted</h1>
      <ErrorBanner error={error} />

      {application && (
        <>
          <div className="alert alert-success">
            Your application for <strong>{application.recruitment.title}</strong> has been
            submitted successfully.
          </div>

          <table className="kv-table" style={{ marginBottom: '1rem' }}>
            <tbody>
              <tr>
                <th>Reference Number</th>
                <td>
                  <strong style={{ fontSize: '1.15rem' }}>
                    <code>{application.referenceNumber ?? 'Pending'}</code>
                  </strong>
                </td>
              </tr>
              <tr>
                <th>Status</th>
                <td>{application.status}</td>
              </tr>
              <tr>
                <th>Submitted At</th>
                <td>
                  {application.submittedAt
                    ? new Date(application.submittedAt).toLocaleString()
                    : 'N/A'}
                </td>
              </tr>
            </tbody>
          </table>

          <div className="btn-row">
            <Link to={`/applications/${application.id}`} className="btn">
              View Application Status & Details
            </Link>
            <Link to="/dashboard" className="btn btn-secondary">
              Back to Dashboard
            </Link>
          </div>
        </>
      )}
    </div>
  );
}
