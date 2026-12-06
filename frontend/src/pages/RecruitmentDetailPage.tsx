import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, type ApplicationRecord, type Recruitment } from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { useAuth } from '../context/AuthContext.tsx';

export function RecruitmentDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { user } = useAuth();

  const [recruitment, setRecruitment] = useState<Recruitment | null>(null);
  const [existingApp, setExistingApp] = useState<ApplicationRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (!id) return;
      try {
        const recRes = await api.getRecruitment(id);
        if (!active) return;
        setRecruitment(recRes.recruitment);

        if (user) {
          const appsRes = await api.listApplications();
          if (!active) return;
          const match = appsRes.applications.find((app) => app.recruitmentId === id) ?? null;
          setExistingApp(match);
        }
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
  }, [id, user]);

  const handleStartDraft = async () => {
    if (!recruitment) return;
    setError(null);
    setCreating(true);
    try {
      const res = await api.createApplication({ recruitmentId: recruitment.id });
      navigate(`/applications/${res.application.id}/edit`);
    } catch (err) {
      setError(err);
    } finally {
      setCreating(false);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <p>Loading recruitment details...</p>
      </div>
    );
  }

  return (
    <div className="card">
      <ErrorBanner error={error} />

      {recruitment && (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h1 style={{ marginTop: 0 }}>{recruitment.title}</h1>
            <span className={`badge ${recruitment.status === 'OPEN' ? 'badge-open' : ''}`}>
              {recruitment.status}
            </span>
          </div>

          <p>{recruitment.description}</p>

          <table className="kv-table" style={{ marginBottom: '1rem' }}>
            <tbody>
              <tr>
                <th>Total Vacancies</th>
                <td>{recruitment.totalVacancies}</td>
              </tr>
              <tr>
                <th>Examination Fee</th>
                <td>₹{recruitment.examinationFee}</td>
              </tr>
              <tr>
                <th>Application Window</th>
                <td>
                  {new Date(recruitment.applicationStartDate).toLocaleString()} to{' '}
                  {new Date(recruitment.applicationEndDate).toLocaleString()}
                </td>
              </tr>
            </tbody>
          </table>

          {recruitment.jobPosts && recruitment.jobPosts.length > 0 && (
            <div style={{ marginBottom: '1rem' }}>
              <h3>Job Posts Under This Recruitment</h3>
              <table className="kv-table">
                <thead>
                  <tr>
                    <th>Code</th>
                    <th>Post Name</th>
                    <th>Department</th>
                    <th>Vacancies</th>
                    <th>Age Range</th>
                  </tr>
                </thead>
                <tbody>
                  {recruitment.jobPosts.map((post) => (
                    <tr key={post.id}>
                      <td>
                        <code>{post.postCode}</code>
                      </td>
                      <td>{post.postName}</td>
                      <td>{post.departmentName}</td>
                      <td>{post.vacancies}</td>
                      <td>
                        {post.minAge}–{post.maxAge} yrs
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {!user ? (
            <div className="btn-row">
              <Link to="/login" className="btn">
                Login to Apply
              </Link>
              <Link to="/register" className="btn btn-secondary">
                Register New Account
              </Link>
            </div>
          ) : existingApp ? (
            <div className="btn-row">
              {existingApp.status === 'DRAFT' ? (
                <Link to={`/applications/${existingApp.id}/edit`} className="btn">
                  Continue Draft Application
                </Link>
              ) : (
                <Link to={`/applications/${existingApp.id}`} className="btn">
                  View Submitted Application ({existingApp.referenceNumber})
                </Link>
              )}
            </div>
          ) : recruitment.status === 'OPEN' ? (
            <button
              type="button"
              className="btn"
              disabled={creating}
              onClick={() => void handleStartDraft()}
            >
              {creating ? 'Creating Draft...' : 'Start Draft Application'}
            </button>
          ) : (
            <div className="alert alert-info">This recruitment is currently closed.</div>
          )}
        </>
      )}
    </div>
  );
}
