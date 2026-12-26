/** The number of ASCII digits in an emailed one-time verification code. */
export const EMAIL_VERIFICATION_CODE_LENGTH = 6;

/** The shape the server and clients accept for a verification code: exactly the canonical digit count. */
export const EMAIL_VERIFICATION_CODE_PATTERN = new RegExp(
  `^\\d{${EMAIL_VERIFICATION_CODE_LENGTH}}$`
);
