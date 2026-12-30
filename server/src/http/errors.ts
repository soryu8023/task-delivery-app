export type ErrorCode =
  | 'VALIDATION'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'IDEMPOTENCY_EXPIRED'
  | 'INVALID_STATE'
  | 'DELIVERED_LOCKED'
  | 'BATCH_TASK_LOCKED'
  | 'BATCH_OPERATION_REJECTED'
  | 'CYCLE'
  | 'FILE_STORAGE'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'RATE_LIMITED'
  | 'INTERNAL';

const HTTP: Record<ErrorCode, number> = {
  VALIDATION: 422,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  IDEMPOTENCY_CONFLICT: 409,
  IDEMPOTENCY_EXPIRED: 409,
  INVALID_STATE: 409,
  DELIVERED_LOCKED: 409,
  BATCH_TASK_LOCKED: 409,
  BATCH_OPERATION_REJECTED: 409,
  CYCLE: 409,
  FILE_STORAGE: 500,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  RATE_LIMITED: 429,
  INTERNAL: 500,
};

const RETRYABLE: Partial<Record<ErrorCode, boolean>> = {
  FILE_STORAGE: true,
  RATE_LIMITED: true,
  INTERNAL: true,
};

const MAY_HAVE_SUCCEEDED: Partial<Record<ErrorCode, boolean>> = {
  FILE_STORAGE: true,
  IDEMPOTENCY_EXPIRED: true,
  INTERNAL: true,
};

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly fieldErrors: Record<string, string>;
  readonly details: Record<string, unknown>;
  readonly retryable: boolean;
  readonly mayHaveSucceeded: boolean;

  constructor(
    code: ErrorCode,
    message: string,
    opts: {
      fieldErrors?: Record<string, string>;
      details?: Record<string, unknown>;
      retryable?: boolean;
      mayHaveSucceeded?: boolean;
    } = {},
  ) {
    super(message);
    this.code = code;
    this.status = HTTP[code];
    this.fieldErrors = opts.fieldErrors ?? {};
    this.details = opts.details ?? {};
    this.retryable = opts.retryable ?? RETRYABLE[code] ?? false;
    this.mayHaveSucceeded = opts.mayHaveSucceeded ?? MAY_HAVE_SUCCEEDED[code] ?? false;
  }

  envelope(reqId: string) {
    return {
      error: {
        code: this.code,
        message: this.message,
        fieldErrors: this.fieldErrors,
        details: this.details,
        retryable: this.retryable,
        mayHaveSucceeded: this.mayHaveSucceeded,
        requestId: reqId,
      },
    };
  }
}

export const notFound = (message = '页面不存在或你无权访问。') => new ApiError('NOT_FOUND', message);
export const forbidden = (message = '没有执行该操作的权限') => new ApiError('FORBIDDEN', message);
export const invalidState = (message: string, details: Record<string, unknown> = {}) =>
  new ApiError('INVALID_STATE', message, { details });
export const validation = (fieldErrors: Record<string, string>, message = '请求参数校验失败') =>
  new ApiError('VALIDATION', message, { fieldErrors });
export const conflict = (message: string, details: Record<string, unknown> = {}) =>
  new ApiError('CONFLICT', message, { details });
