import { ServiceError, type ErrorCode } from '../domain/errors';

const API_BASE = '/api/v1';

export interface HttpRequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  idempotencyKey?: string;
  headers?: Record<string, string>;
  rawBody?: BodyInit;
  signal?: AbortSignal;
}

function readCookie(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const match = document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : undefined;
}

export interface ApiErrorBody {
  code: ErrorCode | 'NETWORK' | 'OFFLINE';
  message: string;
  fieldErrors: Record<string, string>;
  details: Record<string, unknown>;
  retryable: boolean;
  mayHaveSucceeded: boolean;
  requestId: string;
}

export async function http<T>(path: string, options: HttpRequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { Accept: 'application/json', ...(options.headers ?? {}) };
  if (options.body !== undefined && !options.rawBody) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') {
    const csrf = readCookie('wp_csrf');
    if (csrf) headers['X-CSRF-Token'] = csrf;
  }
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      body: options.rawBody ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
      signal: options.signal,
    });
  } catch (error) {
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    throw new ServiceError(
      offline ? 'OFFLINE' : 'NETWORK',
      offline ? '网络不可用，保存失败。请恢复网络后重试' : '无法连接服务器，请稍后重试',
      { retryable: true, details: { cause: error instanceof Error ? error.message : String(error) } },
    );
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }
  if (!response.ok) {
    // 会话过期统一通知应用层回到登录页；登录接口本身的 401 由登录页处理。
    if (response.status === 401 && path !== '/auth/login' && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('workplan:unauthenticated'));
    }
    const envelope = (payload as { error?: ApiErrorBody } | null)?.error;
    throw new ServiceError(envelope?.code ?? 'INTERNAL', envelope?.message ?? `请求失败（HTTP ${response.status}）`, {
      fieldErrors: envelope?.fieldErrors,
      details: envelope?.details,
      retryable: envelope?.retryable,
      mayHaveSucceeded: envelope?.mayHaveSucceeded,
      requestId: envelope?.requestId,
      status: response.status,
    });
  }
  return payload as T;
}

export async function requestMultipart<T>(
  path: string,
  form: FormData,
  idempotencyKey: string,
): Promise<T> {
  return http<T>(path, { method: 'POST', rawBody: form, idempotencyKey, headers: {} });
}
