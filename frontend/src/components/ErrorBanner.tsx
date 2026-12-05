import { ApiError } from '../api/client.ts';

export function ErrorBanner({ error }: { error: unknown }) {
  if (!error) return null;

  if (error instanceof ApiError) {
    return (
      <div className="alert alert-error" role="alert">
        <strong>{error.message}</strong>
        {error.details && error.details.length > 0 && (
          <ul style={{ margin: '0.4rem 0 0 1.25rem', padding: 0 }}>
            {error.details.map((detail, idx) => (
              <li key={`${detail.path}-${idx}`}>
                <code>{detail.path}</code>: {detail.message}
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  const message = error instanceof Error ? error.message : 'An unexpected error occurred';
  return (
    <div className="alert alert-error" role="alert">
      <strong>{message}</strong>
    </div>
  );
}
