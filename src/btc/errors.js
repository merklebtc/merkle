export class BtcError extends Error {
  constructor(code, message, data) {
    super(message || code);
    this.name = 'BtcError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}
