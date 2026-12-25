// An error with an HTTP status and a message that is safe to show the user.
// `field` (optional) tells the form which input to highlight.
export class HttpError extends Error {
  constructor(status, message, { field } = {}) {
    super(message);
    this.status = status;
    this.expose = true;
    if (field) this.field = field;
  }
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
