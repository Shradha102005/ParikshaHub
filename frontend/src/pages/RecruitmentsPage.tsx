import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type Recruitment } from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';

export function RecruitmentsPage() {
  const [recruitments, setRecruitments] = useState<Recruitment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await api.listRecruitments();
        if (active) setRecruitments(res.recruitments);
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

  return (
    <div className="card">
      <h1>Available Recruitments</h1>
      <p className="muted">Browse open examinations and begin your application.</p>

      <ErrorBanner error={error} />

      {loading ? (
        <p>Loading recruitments...</p>
      ) : recruitments.length === 0 ? (
        <p className="muted">No recruitments available.</p>
      ) : (
        <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {recruitments.map((rec) => (
            <li
              key={rec.id}
              style={{
                border: '1px solid #e2e8f0',
                borderRadius: 6,
                padding: '1rem',
                marginBottom: '0.85rem',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem' }}>
                <strong>{rec.title}</strong>
                <span className={`badge ${rec.status === 'OPEN' ? 'badge-open' : ''}`}>
                  {rec.status}
                </span>
              </div>
              <p>{rec.description}</p>
              <p className="muted">
                Vacancies: {rec.totalVacancies} | Fee: ₹{rec.examinationFee} | Window:{' '}
                {new Date(rec.applicationStartDate).toLocaleDateString()} –{' '}
                {new Date(rec.applicationEndDate).toLocaleDateString()}
              </p>
              <Link to={`/recruitments/${rec.id}`} className="btn">
                View Details & Apply
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
