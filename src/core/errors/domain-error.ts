/**
 * Standardized domain error hierarchy for AI Lab.
 * All operational errors carry a machine-readable `code`, `httpStatus` hint,
 * and optional sanitized `details` (never secrets).
 */
export class DomainError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: string,
    message: string,
    httpStatus = 500,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export class ConfigValidationError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('CONFIG_VALIDATION_ERROR', message, 500, details);
  }
}

export class SecurityViolationError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('SECURITY_VIOLATION', message, 403, details);
  }
}

export class CostPolicyViolationError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('COST_POLICY_VIOLATION', message, 402, details);
  }
}

export class InvalidStateTransitionError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('INVALID_STATE_TRANSITION', message, 409, details);
  }
}

export class NotFoundError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('NOT_FOUND', message, 404, details);
  }
}

export class ProviderUnavailableError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('PROVIDER_UNAVAILABLE', message, 503, details);
  }
}

export class ExternalValidationError extends DomainError {
  constructor(message: string, details?: Record<string, unknown>) {
    super('EXTERNAL_VALIDATION_ERROR', message, 502, details);
  }
}
