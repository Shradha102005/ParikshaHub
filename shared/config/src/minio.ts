import type { DependencyCheck } from '@parikshahub/contracts';

export async function checkMinioConnectivity(
  endpoint: string,
  timeoutMs = 2000,
): Promise<DependencyCheck> {
  const startedAt = Date.now();
  try {
    const url = `${endpoint.replace(/\/+$/, '')}/minio/health/live`;
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (response.ok) {
      return { status: 'up', latencyMs: Date.now() - startedAt };
    }
    return {
      status: 'down',
      latencyMs: Date.now() - startedAt,
      error: `MinIO health endpoint returned HTTP ${response.status}`,
    };
  } catch (err) {
    return {
      status: 'down',
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : 'MinIO health check failed',
    };
  }
}
