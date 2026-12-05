import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, type ApplicationRecord } from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';

export function ApplicationFormPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();

  const [application, setApplication] = useState<ApplicationRecord | null>(null);
  const [disabilityStatus, setDisabilityStatus] = useState(false);
  const [requiresScribe, setRequiresScribe] = useState(false);
  const [district1, setDistrict1] = useState('');
  const [district2, setDistrict2] = useState('');
  const [district3, setDistrict3] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (!id) return;
      try {
        const res = await api.getApplication(id);
        if (!active) return;
        const app = res.application;
        setApplication(app);
        setDisabilityStatus(app.disabilityStatus);
        setRequiresScribe(app.requiresScribe);
        const prefs = app.districtPreferences;
        setDistrict1(prefs.find((p) => p.preferenceRank === 1)?.district ?? '');
        setDistrict2(prefs.find((p) => p.preferenceRank === 2)?.district ?? '');
        setDistrict3(prefs.find((p) => p.preferenceRank === 3)?.district ?? '');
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

  const buildPreferences = () => {
    const prefs: Array<{ district: string; preferenceRank: number }> = [];
    if (district1.trim()) prefs.push({ district: district1.trim(), preferenceRank: 1 });
    if (district2.trim()) prefs.push({ district: district2.trim(), preferenceRank: 2 });
    if (district3.trim()) prefs.push({ district: district3.trim(), preferenceRank: 3 });
    return prefs;
  };

  const saveDraft = async (goNext: boolean) => {
    if (!id) return;
    setError(null);
    setSavedMsg(null);
    setSaving(true);
    try {
      const res = await api.updateApplication(id, {
        disabilityStatus,
        requiresScribe,
        districtPreferences: buildPreferences(),
      });
      setApplication(res.application);
      if (goNext) {
        navigate(`/applications/${id}/documents`);
      } else {
        setSavedMsg('Draft saved successfully.');
      }
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void saveDraft(false);
  };

  if (loading) {
    return (
      <div className="card">
        <p>Loading application...</p>
      </div>
    );
  }

  if (application && application.status !== 'DRAFT') {
    return (
      <div className="card">
        <div className="alert alert-info">
          This application has already been submitted ({application.referenceNumber}) and can no
          longer be edited.
        </div>
        <Link to={`/applications/${application.id}`} className="btn">
          View Application Status
        </Link>
      </div>
    );
  }

  return (
    <div className="card">
      <h1>Application Form (Draft)</h1>
      {application && (
        <p className="muted">
          Recruitment: <strong>{application.recruitment.title}</strong>
        </p>
      )}

      {savedMsg && (
        <div className="alert alert-success" role="status">
          {savedMsg}
        </div>
      )}
      <ErrorBanner error={error} />

      <form onSubmit={handleSubmit}>
        <div className="checkbox-row">
          <input
            id="app-disability"
            type="checkbox"
            checked={disabilityStatus}
            onChange={(e) => setDisabilityStatus(e.target.checked)}
          />
          <label htmlFor="app-disability">Person with Benchmark Disability (PwBD)</label>
        </div>

        <div className="checkbox-row">
          <input
            id="app-scribe"
            type="checkbox"
            checked={requiresScribe}
            onChange={(e) => setRequiresScribe(e.target.checked)}
          />
          <label htmlFor="app-scribe">Requires Scribe Assistance</label>
        </div>

        <h3>District Preferences (3 distinct districts required before submission)</h3>

        <div className="field">
          <label htmlFor="pref-1">Preference 1 (Highest Priority)</label>
          <input
            id="pref-1"
            type="text"
            value={district1}
            onChange={(e) => setDistrict1(e.target.value)}
            placeholder="e.g. Bengaluru Urban"
          />
        </div>

        <div className="field">
          <label htmlFor="pref-2">Preference 2</label>
          <input
            id="pref-2"
            type="text"
            value={district2}
            onChange={(e) => setDistrict2(e.target.value)}
            placeholder="e.g. Mysuru"
          />
        </div>

        <div className="field">
          <label htmlFor="pref-3">Preference 3</label>
          <input
            id="pref-3"
            type="text"
            value={district3}
            onChange={(e) => setDistrict3(e.target.value)}
            placeholder="e.g. Mangaluru"
          />
        </div>

        <div className="btn-row">
          <button type="submit" className="btn btn-secondary" disabled={saving}>
            {saving ? 'Saving...' : 'Save Draft'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={saving}
            onClick={() => void saveDraft(true)}
          >
            Save & Continue to Documents
          </button>
          <Link to="/dashboard" className="btn btn-secondary">
            Back to Dashboard
          </Link>
        </div>
      </form>
    </div>
  );
}
