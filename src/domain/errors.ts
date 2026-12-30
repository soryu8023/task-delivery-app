export type ErrorCode =
  | 'VALIDATION'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'STORAGE'
  | 'FILE_STORAGE'
  | 'NETWORK'
  | 'OFFLINE'
  | 'DELIVERED_LOCKED'
  | 'BATCH_TASK_LOCKED'
  | 'CYCLE'
  | 'INVALID_STATE'
  | 'UNAUTHENTICATED'
  | 'IDEMPOTENCY_EXPIRED'
  | 'BATCH_OPERATION_REJECTED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'RATE_LIMITED'
  | 'INTERNAL';

export class ServiceError extends Error {
  code: ErrorCode;
  fieldErrors?: Record<string, string>;
  details?: unknown;
  retryable: boolean;
  mayHaveSucceeded: boolean;
  requestId?: string;
  status?: number;

  constructor(
    code: ErrorCode,
    message: string,
    options: {
      fieldErrors?: Record<string, string>;
      details?: unknown;
      retryable?: boolean;
      mayHaveSucceeded?: boolean;
      requestId?: string;
      status?: number;
    } = {},
  ) {
    super(message);
    this.name = 'ServiceError';
    this.code = code;
    this.fieldErrors = options.fieldErrors;
    this.details = options.details;
    this.retryable = options.retryable ?? (code !== 'VALIDATION' && code !== 'FORBIDDEN');
    this.mayHaveSucceeded = options.mayHaveSucceeded ?? false;
    this.requestId = options.requestId;
    this.status = options.status;
  }
}

export function validationError(fieldErrors: Record<string, string>, message = '请检查表单'): ServiceError {
  return new ServiceError('VALIDATION', message, { fieldErrors });
}

export function messageOf(error: unknown): string {
  if (error instanceof ServiceError) return error.message;
  if (error instanceof Error) return error.message;
  return '发生未知错误，请重试';
}

/** 取出服务层字段级错误；非 ServiceError 返回空对象。 */
export function fieldErrorsOf(error: unknown): Record<string, string> {
  if (error instanceof ServiceError && error.fieldErrors) return error.fieldErrors;
  return {};
}

/** Dialog 内统一错误文案：有字段错误时合并展示具体原因，而不是只显示“请检查表单”。 */
export function formMessageOf(error: unknown): string {
  const fields = fieldErrorsOf(error);
  if (Object.keys(fields).length > 0) return `请检查表单：${Object.values(fields).join('；')}`;
  return messageOf(error);
}

export function isServiceError(error: unknown): error is ServiceError {
  return error instanceof ServiceError;
}
