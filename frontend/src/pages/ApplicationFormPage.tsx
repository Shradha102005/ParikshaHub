import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  api,
  type ApplicationRecord,
  type DistrictOption,
  type JobPostDto,
} from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';

export function ApplicationFormPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();

  const [application, setApplication] = useState<ApplicationRecord | null>(null);
  const [districts, setDistricts] = useState<DistrictOption[]>([]);
  const [eligiblePosts, setEligiblePosts] = useState<JobPostDto[]>([]);
  const [ineligibleCount, setIneligibleCount] = useState(0);
  const [selectedPostIds, setSelectedPostIds] = useState<string[]>([]);
  const [disabilityStatus, setDisabilityStatus] = useState(false);
  const [requiresScribe, setRequiresScribe] = useState(false);
  const [districtId1, setDistrictId1] = useState('');
  const [districtId2, setDistrictId2] = useState('');
  const [districtId3, setDistrictId3] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      if (!id) return;
      try {
        const [appRes, districtsRes] = await Promise.all([
          api.getApplication(id),
          api.listDistricts(),
        ]);
        if (!active) return;

        const app = appRes.application;
        setApplication(app);
        setDistricts(districtsRes.districts);
        setDisabilityStatus(app.disabilityStatus);
        setRequiresScribe(app.requiresScribe);

        const prefs = app.districtPreferences;
        setDistrictId1(prefs.find((p) => p.preferenceRank === 1)?.districtId ?? '');
        setDistrictId2(prefs.find((p) => p.preferenceRank === 2)?.districtId ?? '');
        setDistrictId3(prefs.find((p) => p.preferenceRank === 3)?.districtId ?? '');
        setSelectedPostIds((app.selectedJobPosts ?? []).map((sp) => sp.jobPostId));

        try {
          const postRes = await api.listEligiblePosts(app.recruitmentId);
          if (active) {
            setEligiblePosts(postRes.eligiblePosts);
            setIneligibleCount(postRes.ineligiblePosts.length);
          }
        } catch {
          // Non-fatal if profile incomplete or recruitment has no posts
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
  }, [id]);

  const buildPreferences = () => {
    const prefs: Array<{ districtId: string; preferenceRank: number }> = [];
    if (districtId1) prefs.push({ districtId: districtId1, preferenceRank: 1 });
    if (districtId2) prefs.push({ districtId: districtId2, preferenceRank: 2 });
    if (districtId3) prefs.push({ districtId: districtId3, preferenceRank: 3 });
    return prefs;
  };

  const togglePostSelection = (postId: string) => {
    setSelectedPostIds((prev) =>
      prev.includes(postId) ? prev.filter((idVal) => idVal !== postId) : [...prev, postId],
    );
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
        ...(eligiblePosts.length > 0 || selectedPostIds.length > 0 ? { selectedPostIds } : {}),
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

        <h3>Examination District Preferences</h3>
        <p className="muted">
          Select 3 distinct examination districts in order of preference (independent of your
          residential district).
        </p>

        <div className="field">
          <label htmlFor="pref-1">Preference 1 (Highest Priority)</label>
          <select
            id="pref-1"
            value={districtId1}
            onChange={(e) => setDistrictId1(e.target.value)}
          >
            <option value="">Select district for Preference 1</option>
            {districts.map((dist) => (
              <option
                key={dist.id}
                value={dist.id}
                disabled={dist.id === districtId2 || dist.id === districtId3}
              >
                {dist.name}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="pref-2">Preference 2</label>
          <select
            id="pref-2"
            value={districtId2}
            onChange={(e) => setDistrictId2(e.target.value)}
          >
            <option value="">Select district for Preference 2</option>
            {districts.map((dist) => (
              <option
                key={dist.id}
                value={dist.id}
                disabled={dist.id === districtId1 || dist.id === districtId3}
              >
                {dist.name}
              </option>
            ))}
          </select>
        </div>

        <div className="field">
          <label htmlFor="pref-3">Preference 3</label>
          <select
            id="pref-3"
            value={districtId3}
            onChange={(e) => setDistrictId3(e.target.value)}
          >
            <option value="">Select district for Preference 3</option>
            {districts.map((dist) => (
              <option
                key={dist.id}
                value={dist.id}
                disabled={dist.id === districtId1 || dist.id === districtId2}
              >
                {dist.name}
              </option>
            ))}
          </select>
        </div>

        <h3>Eligible Job Posts</h3>
        {eligiblePosts.length === 0 ? (
          <p className="muted">
            No additional job-post restrictions configured or complete your profile DOB/category to
            view eligible posts.
          </p>
        ) : (
          <div style={{ marginBottom: '1rem' }}>
            <p className="muted">
              Only posts matching your age, category, and gender criteria are selectable below (
              {ineligibleCount} post(s) filtered out by eligibility rules).
            </p>
            {eligiblePosts.map((post) => {
              const checked = selectedPostIds.includes(post.id);
              const order = checked ? selectedPostIds.indexOf(post.id) + 1 : null;
              return (
                <div
                  key={post.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '0.5rem',
                    marginBottom: '0.4rem',
                  }}
                >
                  <input
                    id={`job-post-${post.id}`}
                    type="checkbox"
                    checked={checked}
                    onChange={() => togglePostSelection(post.id)}
                  />
                  <label htmlFor={`job-post-${post.id}`}>
                    <strong>{post.postCode}</strong> — {post.postName} ({post.departmentName})
                    {order ? ` [Priority #${order}]` : ''}
                  </label>
                </div>
              );
            })}
          </div>
        )}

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
