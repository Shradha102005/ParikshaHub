import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';

export function RegisterPage() {
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [mobile, setMobile] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      await api.register({
        email,
        mobile: mobile.trim() || undefined,
        fullName: fullName.trim() || undefined,
        password,
      });
      navigate('/login', {
        state: { registeredMessage: 'Registration successful. Please sign in.' },
      });
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="card">
      <h1>Candidate Registration</h1>
      <p className="muted">Create your ParikshaHub candidate account.</p>

      <ErrorBanner error={error} />

      <form onSubmit={(e) => void handleSubmit(e)}>
        <div className="field">
          <label htmlFor="register-email">Email Address *</label>
          <input
            id="register-email"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="candidate@example.com"
          />
        </div>

        <div className="field">
          <label htmlFor="register-mobile">Mobile Number (optional)</label>
          <input
            id="register-mobile"
            type="tel"
            value={mobile}
            onChange={(e) => setMobile(e.target.value)}
            placeholder="+919876543210"
          />
        </div>

        <div className="field">
          <label htmlFor="register-fullname">Full Name (optional)</label>
          <input
            id="register-fullname"
            type="text"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            placeholder="Aarav Sharma"
          />
        </div>

        <div className="field">
          <label htmlFor="register-password">Password (minimum 8 characters) *</label>
          <input
            id="register-password"
            type="password"
            required
            minLength={8}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>

        <div className="btn-row">
          <button type="submit" className="btn" disabled={submitting}>
            {submitting ? 'Creating Account...' : 'Register'}
          </button>
          <Link to="/login" className="btn btn-secondary">
            Already registered? Login
          </Link>
        </div>
      </form>
    </div>
  );
}
