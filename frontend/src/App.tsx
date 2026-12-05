import { useCallback, useEffect, useState } from 'react';

interface DependencyStatus {
  status: 'up' | 'down';
  latencyMs?: number;
  error?: string;
}

interface HealthResponse {
  service: string;
  status: 'ok' | 'degraded';
  timestamp: string;
  uptimeSeconds: number;
  dependencies: Record<string, DependencyStatus>;
}

interface ServiceCheckState {
  label: string;
  url: string;
  loading: boolean;
  data: HealthResponse | null;
  error: string | null;
}

const SERVICES = [
  {
    label: 'Application Service',
    url: import.meta.env.VITE_APPLICATION_SERVICE_URL ?? 'http://localhost:3001',
  },
  {
    label: 'Examination Service',
    url: import.meta.env.VITE_EXAMINATION_SERVICE_URL ?? 'http://localhost:3002',
  },
  {
    label: 'Evaluation Service',
    url: import.meta.env.VITE_EVALUATION_SERVICE_URL ?? 'http://localhost:3003',
  },
];

export function App() {
  const [checks, setChecks] = useState<ServiceCheckState[]>(
    SERVICES.map((svc) => ({
      ...svc,
      loading: true,
      data: null,
      error: null,
    })),
  );

  const fetchStatuses = useCallback(async () => {
    setChecks((prev) => prev.map((item) => ({ ...item, loading: true })));

    const results = await Promise.all(
      SERVICES.map(async (svc): Promise<ServiceCheckState> => {
        try {
          const response = await fetch(`${svc.url}/health`);
          const data = (await response.json()) as HealthResponse;
          return {
            label: svc.label,
            url: svc.url,
            loading: false,
            data,
            error: response.ok ? null : `HTTP ${response.status}`,
          };
        } catch (err) {
          return {
            label: svc.label,
            url: svc.url,
            loading: false,
            data: null,
            error: err instanceof Error ? err.message : 'Request failed',
          };
        }
      }),
    );

    setChecks(results);
  }, []);

  useEffect(() => {
    void fetchStatuses();
  }, [fetchStatuses]);

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 720, margin: '2rem auto', padding: '0 1rem' }}>
      <h1>ParikshaHub</h1>
      <p>Examination Management Platform</p>

      <section aria-labelledby="system-status-heading">
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
          <h2 id="system-status-heading">System Status</h2>
          <button type="button" onClick={() => void fetchStatuses()}>
            Refresh
          </button>
        </div>

        <ul style={{ listStyle: 'none', padding: 0 }}>
          {checks.map((check) => (
            <li
              key={check.label}
              style={{
                border: '1px solid #d1d5db',
                borderRadius: 6,
                padding: '0.75rem 1rem',
                marginBottom: '0.75rem',
              }}
            >
              <div>
                <strong>{check.label}</strong> ({check.url})
              </div>
              {check.loading ? (
                <div>Checking...</div>
              ) : check.data ? (
                <div>
                  Status: <strong>{check.data.status.toUpperCase()}</strong>
                  {check.error ? ` (${check.error})` : ''}
                  <div>
                    Dependencies:{' '}
                    {Object.entries(check.data.dependencies)
                      .map(([name, dep]) => `${name}: ${dep.status}`)
                      .join(', ')}
                  </div>
                </div>
              ) : (
                <div>
                  Status: <strong>UNREACHABLE</strong> ({check.error})
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}

export default App;
