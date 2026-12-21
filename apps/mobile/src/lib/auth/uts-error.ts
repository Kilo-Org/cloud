export class MobileUtsError extends Error {
  readonly code: string;

  constructor(code: string) {
    super('Mobile authorization request was refused');
    this.code = code;
  }
}
