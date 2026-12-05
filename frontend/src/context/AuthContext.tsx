import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import {
  api,
  getStoredToken,
  setStoredToken,
  type CandidateProfile,
  type UserAccount,
} from '../api/client.ts';

interface AuthContextValue {
  user: UserAccount | null;
  profile: CandidateProfile | null;
  loading: boolean;
  loginWithToken: (token: string) => Promise<void>;
  refreshAuth: () => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserAccount | null>(null);
  const [profile, setProfile] = useState<CandidateProfile | null>(null);
  const [loading, setLoading] = useState(true);

  const refreshAuth = useCallback(async () => {
    const token = getStoredToken();
    if (!token) {
      setUser(null);
      setProfile(null);
      setLoading(false);
      return;
    }

    try {
      const me = await api.getMe(token);
      setUser(me.user);
      setProfile(me.profile);
    } catch {
      setStoredToken(null);
      setUser(null);
      setProfile(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAuth();
  }, [refreshAuth]);

  const loginWithToken = useCallback(
    async (token: string) => {
      setStoredToken(token);
      setLoading(true);
      await refreshAuth();
    },
    [refreshAuth],
  );

  const logout = useCallback(() => {
    setStoredToken(null);
    setUser(null);
    setProfile(null);
  }, []);

  return (
    <AuthContext.Provider value={{ user, profile, loading, loginWithToken, refreshAuth, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
