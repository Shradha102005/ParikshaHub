import net from 'node:net';
import type { DependencyCheck } from '@parikshahub/contracts';

export async function checkRedisConnectivity(
  redisUrl: string,
  timeoutMs = 2000,
): Promise<DependencyCheck> {
  const startedAt = Date.now();

  let parsed: URL;
  try {
    parsed = new URL(redisUrl);
  } catch (err) {
    return {
      status: 'down',
      error: err instanceof Error ? err.message : 'Invalid Redis URL',
    };
  }

  const host = parsed.hostname || 'localhost';
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;

  return new Promise<DependencyCheck>((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (result: DependencyCheck) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);

    socket.once('connect', () => {
      socket.write('*1\r\n$4\r\nPING\r\n');
    });

    socket.on('data', (chunk) => {
      const response = chunk.toString('utf8');
      if (response.includes('+PONG')) {
        finish({
          status: 'up',
          latencyMs: Date.now() - startedAt,
        });
      } else {
        finish({
          status: 'down',
          latencyMs: Date.now() - startedAt,
          error: `Unexpected Redis response: ${response.trim()}`,
        });
      }
    });

    socket.once('timeout', () => {
      finish({
        status: 'down',
        latencyMs: Date.now() - startedAt,
        error: `Redis connection timed out after ${timeoutMs}ms`,
      });
    });

    socket.once('error', (err) => {
      finish({
        status: 'down',
        latencyMs: Date.now() - startedAt,
        error: err.message,
      });
    });

    socket.connect(port, host);
  });
}
