export type DependencyStatus = 'up' | 'down';

export interface DependencyCheck {
  status: DependencyStatus;
  latencyMs?: number;
  error?: string;
}

export type ServiceHealthStatus = 'ok' | 'degraded';

export interface ServiceHealthResponse {
  service: string;
  status: ServiceHealthStatus;
  timestamp: string;
  uptimeSeconds: number;
  dependencies: Record<string, DependencyCheck>;
}
