import { nowIso } from '../types/common.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEY_PATTERN = /(api[-_]?key|token|secret|password|credential|authorization|cookie|private[-_]?key)/i;
const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi;

/**
 * Recursively clones and redacts any secret-bearing keys or bearer tokens
 * so credentials are never written to application logs.
 */
export function redactSecrets(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return value.replace(BEARER_PATTERN, 'Bearer [REDACTED]');
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      out[k] = v === undefined || v === '' ? '' : '[REDACTED]';
    } else {
      out[k] = redactSecrets(v, seen);
    }
  }
  return out;
}

export interface Logger {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
  child(defaultContext: Record<string, unknown>): Logger;
}

export class StructuredLogger implements Logger {
  private readonly minLevel: LogLevel;
  private readonly sink: (line: string) => void;
  private readonly defaultContext: Record<string, unknown>;

  constructor(
    minLevel: LogLevel = 'info',
    sink: (line: string) => void = (line) => console.log(line),
    defaultContext: Record<string, unknown> = {},
  ) {
    this.minLevel = minLevel;
    this.sink = sink;
    this.defaultContext = defaultContext;
  }

  child(defaultContext: Record<string, unknown>): Logger {
    return new StructuredLogger(this.minLevel, this.sink, {
      ...this.defaultContext,
      ...defaultContext,
    });
  }

  debug(message: string, context?: Record<string, unknown>): void {
    this.emit('debug', message, context);
  }

  info(message: string, context?: Record<string, unknown>): void {
    this.emit('info', message, context);
  }

  warn(message: string, context?: Record<string, unknown>): void {
    this.emit('warn', message, context);
  }

  error(message: string, context?: Record<string, unknown>): void {
    this.emit('error', message, context);
  }

  private emit(level: LogLevel, message: string, context?: Record<string, unknown>): void {
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[this.minLevel]) {
      return;
    }
    const merged = { ...this.defaultContext, ...(context ?? {}) };
    const entry = {
      timestamp: nowIso(),
      level,
      message,
      ...(Object.keys(merged).length > 0 ? { context: redactSecrets(merged) } : {}),
    };
    this.sink(JSON.stringify(entry));
  }
}
