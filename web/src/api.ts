/**
 * 面板 API 的唯一入口。API 挂在 `/api` 下,cookie 同源自动携带;带 body 的请求
 * 默认按 JSON 发。
 */
/**
 * 面板 API 的绝对路径。`EventSource` 只收一个 URL,进不了 `api()` 的封装,由这里给出
 * 同一份基址。
 */
export function apiUrl(path: string): string {
  return `/api${path}`;
}

export async function api(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(apiUrl(path), {
      ...init,
      headers: {
        ...(init?.body === undefined ? {} : { "content-type": "application/json" }),
        ...init?.headers,
      },
    });
  } catch (error) {
    // 连不上时浏览器只给一句英文「Failed to fetch」,而页面把它原样摆给人看。主动取消不算失败。
    if (error instanceof TypeError) throw new Error("网络连接失败，请重试", { cause: error });
    throw error;
  }
}

/** 失败响应的展示文案:优先取服务端的 error 字段，并保留可供查日志的 request id。 */
export async function errorText(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as {
    error?: string;
    requestId?: string;
  } | null;
  const message = body?.error ?? `请求失败(${response.status})`;
  return body?.requestId === undefined ? message : `${message}（request id：${body.requestId}）`;
}

/**
 * 失败时抛出的 Error 带上 HTTP 状态码(issue #440):全局查询的重试判据
 * (`lib/query-retry.ts`)按它区分 4xx 与其余,文案仍是 `errorText` 那一句。
 */
export async function fetchJson<T>(path: string): Promise<T> {
  const response = await api(path);
  if (!response.ok) {
    throw Object.assign(new Error(await errorText(response)), { status: response.status });
  }
  return (await response.json()) as T;
}

/**
 * 带 body 的请求(POST/PUT/DELETE)最常见的形状:发出去、失败就报错、有响应体就当 JSON
 * 解析。204 或空响应体两处都当作没有返回值——不去猜服务端这次到底给不给得出一份 JSON。
 * 需要在 `!response.ok` 之前先读一次响应体分支(比如 409 冲突)的调用点不适用这个封装;
 * 只需要知道是不是 409 的,读错误上的 `status`(与 `fetchJson` 同一写法)。
 */
export async function send<T>(path: string, method: string, body?: unknown): Promise<T> {
  const response = await api(path, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    throw Object.assign(new Error(await errorText(response)), { status: response.status });
  }
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  return (text === "" ? undefined : JSON.parse(text)) as T;
}
