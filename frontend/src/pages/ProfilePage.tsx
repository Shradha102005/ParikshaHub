import { useEffect, useState, type FormEvent } from 'react';
import {
  api,
  type DistrictOption,
  type StateOption,
  type UserAccount,
} from '../api/client.ts';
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
  const [stateId, setStateId] = useState('');
  const [districtId, setDistrictId] = useState('');

  const [states, setStates] = useState<StateOption[]>([]);
  const [districts, setDistricts] = useState<DistrictOption[]>([]);
  const [loadingDistricts, setLoadingDistricts] = useState(false);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const [profileRes, statesRes] = await Promise.all([
          api.getCandidateProfile(),
          api.listStates(),
        ]);
        if (!active) return;

        setAccount(profileRes.account);
        setFullName(profileRes.profile.fullName ?? '');
        setDateOfBirth(
          profileRes.profile.dateOfBirth ? profileRes.profile.dateOfBirth.slice(0, 10) : '',
        );
        setGender(profileRes.profile.gender ?? '');
        setAddress(profileRes.profile.address ?? '');
        setCategory(profileRes.profile.category ?? '');
        setStates(statesRes.states);

        const initialStateId =
          profileRes.profile.stateId ??
          (statesRes.states.length === 1 ? statesRes.states[0].id : '');
        setStateId(initialStateId);
        setDistrictId(profileRes.profile.districtId ?? '');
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

  useEffect(() => {
    let active = true;
    if (!stateId) {
      setDistricts([]);
      return;
    }

    setLoadingDistricts(true);
    api
      .listStateDistricts(stateId)
      .then((res) => {
        if (!active) return;
        setDistricts(res.districts);
        setDistrictId((current) =>
          res.districts.some((d) => d.id === current) ? current : '',
        );
      })
      .catch((err) => {
        if (active) setError(err);
      })
      .finally(() => {
        if (active) setLoadingDistricts(false);
      });

    return () => {
      active = false;
    };
  }, [stateId]);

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
        stateId: stateId || null,
        districtId: districtId || null,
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
        <p className="muted">
          Complete your personal and residential details for examination applications.
        </p>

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
            <label htmlFor="profile-state">Residential State</label>
            <select
              id="profile-state"
              value={stateId}
              onChange={(e) => {
                setStateId(e.target.value);
                setDistrictId('');
              }}
            >
              <option value="">Select state</option>
              {states.map((st) => (
                <option key={st.id} value={st.id}>
                  {st.name} ({st.country})
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="profile-district">Residential District</label>
            <select
              id="profile-district"
              value={districtId}
              disabled={!stateId || loadingDistricts}
              onChange={(e) => setDistrictId(e.target.value)}
            >
              <option value="">
                {loadingDistricts
                  ? 'Loading districts...'
                  : stateId
                    ? 'Select residential district'
                    : 'Select a state first'}
              </option>
              {districts.map((dist) => (
                <option key={dist.id} value={dist.id}>
                  {dist.name}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label htmlFor="profile-address">Residential Address (optional)</label>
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
