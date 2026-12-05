export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
  get isStale() {
    return this.status === 409 && this.code === 'stale_version';
  }
}

async function handle<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const e = body?.error ?? {};
    if (res.status === 401 && !location.pathname.startsWith('/login')) {
      window.dispatchEvent(new Event('heron:unauthorized'));
    }
    throw new ApiError(res.status, e.code ?? 'error', e.message ?? `Request failed (${res.status})`, e.details);
  }
  return body as T;
}

const headers = { 'X-Requested-With': 'heron' };

export function qs(params: Record<string, unknown>): string {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) continue;
    s.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  const str = s.toString();
  return str ? `?${str}` : '';
}

export const api = {
  get: <T>(url: string) => fetch(`/api${url}`, { credentials: 'same-origin' }).then((r) => handle<T>(r)),
  send: <T>(method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: unknown) =>
    fetch(`/api${url}`, {
      method,
      credentials: 'same-origin',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then((r) => handle<T>(r)),
  post: <T>(url: string, body?: unknown) => api.send<T>('POST', url, body ?? {}),
  patch: <T>(url: string, body: unknown) => api.send<T>('PATCH', url, body),
  put: <T>(url: string, body: unknown) => api.send<T>('PUT', url, body),
  del: <T>(url: string) => api.send<T>('DELETE', url),
  upload: <T>(url: string, file: File, fields: Record<string, string> = {}) => {
    const fd = new FormData();
    fd.append('file', file);
    for (const [k, v] of Object.entries(fields)) if (v) fd.append(k, v);
    return fetch(`/api${url}`, { method: 'POST', credentials: 'same-origin', headers, body: fd }).then((r) => handle<T>(r));
  },
};
