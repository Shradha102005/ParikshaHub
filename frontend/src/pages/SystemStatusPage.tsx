import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  APPLICATION_API_URL,
  EVALUATION_API_URL,
  EXAMINATION_API_URL,
} from '../api/client.ts';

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
  { label: 'Application Service', url: APPLICATION_API_URL },
  { label: 'Examination Service', url: EXAMINATION_API_URL },
  { label: 'Evaluation Service', url: EVALUATION_API_URL },
];

export function SystemStatusPage() {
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
    <div>
      <div className="card">
        <h1>ParikshaHub</h1>
        <p className="muted">Examination Management Platform</p>
        <div className="btn-row">
          <Link to="/admin/admit-cards" className="btn btn-secondary">
            Admin Console: Recruitments, Allocation & Admit Cards
          </Link>
          <Link to="/admin/evaluation" className="btn btn-secondary">
            Admin Console: Scanning, Answer Keys & Results
          </Link>
        </div>
      </div>

      <section className="card" aria-labelledby="system-status-heading">
        <div className="btn-row" style={{ marginBottom: '1rem' }}>
          <h2 id="system-status-heading" style={{ margin: 0 }}>
            System Status
          </h2>
          <button type="button" className="btn btn-secondary" onClick={() => void fetchStatuses()}>
            Refresh
          </button>
        </div>

        <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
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
    </div>
  );
}
