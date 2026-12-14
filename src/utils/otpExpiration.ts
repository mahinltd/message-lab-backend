export function isOtpJobExpired(
  expiresAt: Date | null | undefined,
  now: Date
): boolean {
  return expiresAt !== null && expiresAt !== undefined && expiresAt <= now;
}
