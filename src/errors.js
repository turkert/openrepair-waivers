// Errors the API shows to the user. Anything else becomes a plain "Server error".
class AppError extends Error {
  // body: extra keys for the JSON answer, for routes whose every answer has the same shape.
  constructor(message, status = 400, headers = {}, body = null) {
    super(message);
    this.status = status;
    this.headers = headers;
    this.body = body;
  }
}

function friendlyError(e) {
  if (e instanceof AppError) return e;
  const m = String(e?.message || '');
  if (/UNIQUE constraint failed: users\.email/i.test(m)) return new AppError('A user with that email already exists');
  if (/template versions are immutable/i.test(m)) return new AppError('A published version cannot be changed. Publish a new version instead', 409);
  if (/sealed records are immutable/i.test(m)) return new AppError('A sealed record cannot be changed or removed', 409);
  if (/staff notes cannot be changed/i.test(m)) return new AppError('A staff note cannot be changed or removed. Add a new note instead', 409);
  if (/other signers are locked/i.test(m)) return new AppError('The other signers are locked: the customer has already started signing. Void this signing and start a new one to change them.', 409);
  if (/condition photos are locked/i.test(m)) return new AppError('The device condition is locked: the customer has already started signing. Add a staff note instead.', 409);
  if (/audit events are append only/i.test(m)) return new AppError('Audit events cannot be changed or removed', 409);
  if (/UNIQUE constraint failed/i.test(m)) return new AppError('That record already exists');
  return null;
}

module.exports = { AppError, friendlyError };
