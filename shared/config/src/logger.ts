export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export type LogContext = Record<string, unknown>;

export interface StructuredLogger {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
  child(defaultContext: LogContext): StructuredLogger;
}

function normalizeLogLevel(raw?: string): LogLevel {
  const normalized = raw?.toLowerCase();
  if (normalized === 'debug' || normalized === 'info' || normalized === 'warn' || normalized === 'error') {
    return normalized;
  }
  return 'info';
}

function serializeError(value: unknown): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }
  return value;
}

function sanitizeContext(context: LogContext): LogContext {
  const result: LogContext = {};
  for (const [key, value] of Object.entries(context)) {
    result[key] = serializeError(value);
  }
  return result;
}

export function createLogger(
  service: string,
  level?: string,
  baseContext: LogContext = {},
): StructuredLogger {
  const minLevel = normalizeLogLevel(level ?? process.env.LOG_LEVEL);

  const write = (entryLevel: LogLevel, message: string, context?: LogContext): void => {
    if (LOG_LEVEL_PRIORITY[entryLevel] < LOG_LEVEL_PRIORITY[minLevel]) {
      return;
    }

    const payload = {
      timestamp: new Date().toISOString(),
      level: entryLevel,
      service,
      message,
      ...sanitizeContext(baseContext),
      ...(context ? sanitizeContext(context) : {}),
    };

    const line = JSON.stringify(payload);
    if (entryLevel === 'error') {
      console.error(line);
    } else if (entryLevel === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  };

  return {
    debug: (message, context) => write('debug', message, context),
    info: (message, context) => write('info', message, context),
    warn: (message, context) => write('warn', message, context),
    error: (message, context) => write('error', message, context),
    child: (defaultContext) =>
      createLogger(service, minLevel, { ...baseContext, ...defaultContext }),
  };
}
