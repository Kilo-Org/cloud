export const DISPATCH_ERROR_PREFIXES = {
  expoTicketRejected: 'Expo rejected',
  acceptedBookkeepingFailed: 'Accepted push bookkeeping failed',
} as const;

export const DISPATCH_ERROR_MESSAGES = {
  briefingEligibilityReadFailed: 'Briefing eligibility read failed',
  unclassifiedTicketOutcome: 'Expo returned no classified push ticket outcomes',
} as const;

export function formatExpoTicketRejectedError(ticketErrorCount: number): string {
  const plural = ticketErrorCount === 1 ? '' : 's';
  return `${DISPATCH_ERROR_PREFIXES.expoTicketRejected} ${ticketErrorCount} push ticket${plural}`;
}

export function formatAcceptedBookkeepingFailedError(diagnostic: string): string {
  return `${DISPATCH_ERROR_PREFIXES.acceptedBookkeepingFailed}: ${diagnostic}`;
}

/**
 * Reduce a DO failure message to a stable, content-free classification. The
 * raw message can carry upstream detail (an Expo response excerpt, a database
 * error string) that must not cross into client logs or Sentry; the token is
 * what the dispatch client aggregates and alerts on.
 */
export function classifyDispatchError(error: string): string {
  if (error.startsWith(DISPATCH_ERROR_PREFIXES.expoTicketRejected)) return 'expo_ticket_rejected';
  if (error === DISPATCH_ERROR_MESSAGES.briefingEligibilityReadFailed) {
    return 'eligibility_read_failed';
  }
  if (error.startsWith(DISPATCH_ERROR_PREFIXES.acceptedBookkeepingFailed)) {
    return 'delivery_bookkeeping_failed';
  }
  if (error === DISPATCH_ERROR_MESSAGES.unclassifiedTicketOutcome) {
    return 'unclassified_ticket_outcome';
  }
  return 'send_failed';
}
