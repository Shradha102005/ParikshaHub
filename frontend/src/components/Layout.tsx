import { Link, Outlet, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.tsx';

export function Layout() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  const handleLogout = () => {
    logout();
    navigate('/login');
  };

  return (
    <div>
      <header className="topbar">
        <Link to="/" className="brand">
          ParikshaHub
        </Link>
        <nav className="nav-links" aria-label="Primary Navigation">
          <Link to="/recruitments">Recruitments</Link>
          <Link to="/admin/admit-cards">Admin Ops</Link>
          <Link to="/admin/evaluation">Evaluation</Link>
          {user ? (
            <>
              <Link to="/dashboard">Dashboard</Link>
              <Link to="/profile">Profile</Link>
              <Link to="/status">System Status</Link>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleLogout}
              >
                Logout ({user.email})
              </button>
            </>
          ) : (
            <>
              <Link to="/status">System Status</Link>
              <Link to="/login">Login</Link>
              <Link to="/register">Register</Link>
            </>
          )}
        </nav>
      </header>
      <main className="container">
        <Outlet />
      </main>
    </div>
  );
}
