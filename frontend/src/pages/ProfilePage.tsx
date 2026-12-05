import { useEffect, useState, type FormEvent } from 'react';
import { api, type UserAccount } from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { useAuth } from '../context/AuthContext.tsx';

export function ProfilePage() {
  const { refreshAuth } = useAuth();
  const [account, setAccount] = useState<UserAccount | null>(null);
  const [fullName, setFullName] = useState('');
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [gender, setGender] = useState('');
  const [address, setAddress] = useState('');
  const [category, setCategory] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await api.getCandidateProfile();
        if (!active) return;
        setAccount(res.account);
        setFullName(res.profile.fullName ?? '');
        setDateOfBirth(res.profile.dateOfBirth ? res.profile.dateOfBirth.slice(0, 10) : '');
        setGender(res.profile.gender ?? '');
        setAddress(res.profile.address ?? '');
        setCategory(res.profile.category ?? '');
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

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSavedMsg(null);
    setSaving(true);

    try {
      const updated = await api.updateCandidateProfile({
        fullName,
        dateOfBirth,
        gender: gender.trim() || null,
        address: address.trim() || null,
        category: category.trim() || null,
      });
      setAccount(updated.account);
      await refreshAuth();
      setSavedMsg('Candidate profile updated successfully.');
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <p>Loading candidate profile...</p>
      </div>
    );
  }

  return (
    <div>
      {account && (
        <div className="card">
          <h2>Account Information</h2>
          <table className="kv-table">
            <tbody>
              <tr>
                <th>Account ID</th>
                <td>
                  <code>{account.id}</code>
                </td>
              </tr>
              <tr>
                <th>Email</th>
                <td>{account.email}</td>
              </tr>
              <tr>
                <th>Mobile</th>
                <td>{account.mobile ?? 'Not provided'}</td>
              </tr>
              <tr>
                <th>Role</th>
                <td>{account.role}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}

      <div className="card">
        <h1>Candidate Profile</h1>
        <p className="muted">Complete your personal information for examination applications.</p>

        {savedMsg && (
          <div className="alert alert-success" role="status">
            {savedMsg}
          </div>
        )}
        <ErrorBanner error={error} />

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="field">
            <label htmlFor="profile-fullname">Full Name *</label>
            <input
              id="profile-fullname"
              type="text"
              required
              minLength={2}
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="profile-dob">Date of Birth *</label>
            <input
              id="profile-dob"
              type="date"
              required
              value={dateOfBirth}
              onChange={(e) => setDateOfBirth(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="profile-gender">Gender (optional)</label>
            <select
              id="profile-gender"
              value={gender}
              onChange={(e) => setGender(e.target.value)}
            >
              <option value="">Select gender</option>
              <option value="Female">Female</option>
              <option value="Male">Male</option>
              <option value="Other">Other</option>
              <option value="Prefer not to say">Prefer not to say</option>
            </select>
          </div>

          <div className="field">
            <label htmlFor="profile-category">Category (optional)</label>
            <select
              id="profile-category"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              <option value="">Select category</option>
              <option value="GENERAL">GENERAL</option>
              <option value="OBC">OBC</option>
              <option value="SC">SC</option>
              <option value="ST">ST</option>
              <option value="EWS">EWS</option>
            </select>
          </div>

          <div className="field">
            <label htmlFor="profile-address">Address (optional)</label>
            <textarea
              id="profile-address"
              rows={3}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
          </div>

          <button type="submit" className="btn" disabled={saving}>
            {saving ? 'Saving Profile...' : 'Save Profile'}
          </button>
        </form>
      </div>
    </div>
  );
}
