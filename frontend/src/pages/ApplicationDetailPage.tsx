import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, type ApplicationRecord } from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';

export function ApplicationDetailPage() {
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

  const handleDownload = async (docId: string, fileName: string) => {
    setError(null);
    try {
      await api.downloadDocument(docId, fileName);
    } catch (err) {
      setError(err);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <p>Loading application details...</p>
      </div>
    );
  }

  return (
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

          <h3>Documents</h3>
          {application.documents.length === 0 ? (
            <p className="muted">No documents uploaded yet.</p>
          ) : (
            <ul>
              {application.documents.map((doc) => (
                <li key={doc.id} style={{ marginBottom: '0.4rem' }}>
                  <strong>{doc.documentType}</strong>: {doc.fileName} ({Math.round(doc.fileSize / 1024)} KB){' '}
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
                <Link to={`/applications/${application.id}/documents`} className="btn btn-secondary">
                  Upload Documents
                </Link>
                <Link to={`/applications/${application.id}/review`} className="btn btn-secondary">
                  Review & Submit
                </Link>
              </>
            )}
            <Link to="/dashboard" className="btn btn-secondary">
              Back to Dashboard
            </Link>
          </div>
        </>
      )}
    </div>
  );
}
