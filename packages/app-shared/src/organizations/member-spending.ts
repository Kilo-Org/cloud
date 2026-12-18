/** Non-seat organizations have always enforced configured limits, even with the editor hidden. */
export function memberSpendLimitsEnabled(requireSeats: boolean, enabled: boolean | undefined) {
  return !requireSeats || enabled === true;
}
