import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api/client.ts';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { useAuth } from '../context/AuthContext.tsx';

export function LoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { loginWithToken } = useAuth();
  const state = (location.state ?? {}) as { from?: string; registeredMessage?: string };

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      const result = await api.login({ email, password });
      await loginWithToken(result.accessToken);
      navigate(state.from ?? '/dashboard', { replace: true });
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="card">
      <h1>Candidate Login</h1>
      <p className="muted">Sign in to manage your profile and examination applications.</p>

      {state.registeredMessage && (
        <div className="alert alert-success" role="status">
          {state.registeredMessage}
        </div>
      )}

      <ErrorBanner error={error} />

      <form onSubmit={(e) => void handleSubmit(e)}>
        <div className="field">
          <label htmlFor="login-email">Email Address</label>
          <input
            id="login-email"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>

        <div className="field">
          <label htmlFor="login-password">Password</label>
          <input
            id="login-password"
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>

        <div className="btn-row">
          <button type="submit" className="btn" disabled={submitting}>
            {submitting ? 'Signing In...' : 'Login'}
          </button>
          <Link to="/register" className="btn btn-secondary">
            Create Account
          </Link>
        </div>
      </form>
    </div>
  );
}
