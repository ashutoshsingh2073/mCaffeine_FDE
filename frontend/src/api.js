// Small fetch wrapper for our API.
// - The session lives in an httpOnly cookie, so there is no token to store or
//   attach here (and nothing in localStorage). The browser sends the cookie.
// - Any 401 broadcasts "auth:unauthorized"; the AuthProvider then clears the
//   user and the router sends them to the login page.

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(path, { method = 'GET', body, redirectOn401 = true } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Could not reach the server. Check your connection and try again.');
  }

  const data = res.status === 204 ? null : await res.json().catch(() => null);

  if (!res.ok) {
    if (res.status === 401 && redirectOn401) {
      window.dispatchEvent(new Event('auth:unauthorized'));
    }
    throw new ApiError(res.status, data?.error || 'Something went wrong. Please try again.');
  }
  return data;
}
