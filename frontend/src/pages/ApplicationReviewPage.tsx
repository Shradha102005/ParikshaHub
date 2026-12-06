import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, type ApplicationRecord } from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';

export function ApplicationReviewPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();

  const [application, setApplication] = useState<ApplicationRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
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

  const handleFinalSubmit = async () => {
    if (!id) return;
    setError(null);
    setSubmitting(true);
    try {
      await api.submitApplication(id);
      navigate(`/applications/${id}/confirmation`, { replace: true });
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <p>Loading application summary...</p>
      </div>
    );
  }

  return (
    <div className="card">
      <h1>Review & Final Submission</h1>
      <ErrorBanner error={error} />

      {application && (
        <>
          <p className="muted">
            Once submitted, your application cannot be edited. Verify all details carefully.
          </p>

          <h3>Candidate Information</h3>
          <table className="kv-table">
            <tbody>
              <tr>
                <th>Full Name</th>
                <td>{application.candidate.fullName ?? 'Missing — update profile'}</td>
              </tr>
              <tr>
                <th>Date of Birth</th>
                <td>
                  {application.candidate.dateOfBirth
                    ? application.candidate.dateOfBirth.slice(0, 10)
                    : 'Missing — update profile'}
                </td>
              </tr>
              <tr>
                <th>Residential Location</th>
                <td>
                  {application.candidate.state || application.candidate.district
                    ? `${application.candidate.district?.name ?? 'N/A'}, ${application.candidate.state?.name ?? 'N/A'}`
                    : 'Not specified'}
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
            <p className="muted">No district preferences selected.</p>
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

          <h3>Uploaded Documents</h3>
          {application.documents.length === 0 ? (
            <p className="muted">No documents uploaded.</p>
          ) : (
            <ul>
              {application.documents.map((doc) => (
                <li key={doc.id}>
                  <strong>{doc.documentType}</strong>: {doc.fileName} ({doc.mimeType})
                </li>
              ))}
            </ul>
          )}

          <div className="btn-row" style={{ marginTop: '1.25rem' }}>
            {application.status === 'DRAFT' ? (
              <>
                <Link to={`/applications/${application.id}/documents`} className="btn btn-secondary">
                  Back to Documents
                </Link>
                <Link to="/profile" className="btn btn-secondary">
                  Edit Profile
                </Link>
                <button
                  type="button"
                  className="btn"
                  disabled={submitting}
                  onClick={() => void handleFinalSubmit()}
                >
                  {submitting ? 'Submitting...' : 'Submit Final Application'}
                </button>
              </>
            ) : (
              <Link to={`/applications/${application.id}/confirmation`} className="btn">
                View Confirmation ({application.referenceNumber})
              </Link>
            )}
          </div>
        </>
      )}
    </div>
  );
}
