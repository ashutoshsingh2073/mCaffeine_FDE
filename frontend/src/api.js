// Small fetch wrapper for our API.
// - The session lives in an httpOnly cookie, so there is no token to store or
//   attach here (and nothing in localStorage). The browser sends the cookie.
// - Any 401 broadcasts "auth:unauthorized"; the AuthProvider then clears the
//   user and the router sends them to the login page.

export class ApiError extends Error {
  constructor(status, message, field, issues) {
    super(message);
    this.status = status;
    this.field = field;   // which form input the server is complaining about, if any
    this.issues = issues; // validation problems that blocked a submit, if any
  }
}

// `body`: a plain object (sent as JSON) or a FormData (file uploads; the
// browser sets the multipart Content-Type itself).
export async function api(path, { method = 'GET', body, redirectOn401 = true } = {}) {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body && !isForm ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Could not reach the server. Check your connection and try again.');
  }

  const data = res.status === 204 ? null : await res.json().catch(() => null);

  if (!res.ok) {
    if (res.status === 401 && redirectOn401) {
      window.dispatchEvent(new Event('auth:unauthorized'));
    }
    // Only ever show the server's friendly message. For unexpected answers
    // (e.g. a proxy error page) fall back to a generic one, never raw output.
    const message = typeof data?.error === 'string' ? data.error : 'Something went wrong. Please try again.'
    throw new ApiError(res.status, message, data?.field, Array.isArray(data?.issues) ? data.issues : undefined);
  }
  return data;
}
