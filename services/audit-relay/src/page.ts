import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { errorName } from './relay/error-name';
import { pageSlack } from './relay/slack';
import { secretsFor, type SecretsEnv } from './secrets';

/**
 * The operator runbook sections in `services/audit-relay/README.md`. Each one is an explicit
 * `<a id>` anchor, so a reworded heading cannot break a page's link; `test/page.test.ts` fails
 * when a link here names an anchor the README no longer carries.
 */
export type RunbookAnchor =
  | 'on-call-runbook'
  | 'on-call-runbook-gap'
  | 'on-call-runbook-custody'
  | 'on-call-runbook-hot-copy'
  | 'on-call-runbook-archive'
  | 'on-call-runbook-dead-letter'
  | 'dead-letter-backup-custody'
  | 'on-call-runbook-verification'
  | 'on-call-runbook-resolution';

const RUNBOOK_BASE = 'https://github.com/Kilo-Org/cloud/blob/main/services/audit-relay/README.md';

/** The runbook section a page links to; the anchor is part of the README's stable contract. */
export function runbookUrl(anchor: RunbookAnchor): string {
  return `${RUNBOOK_BASE}#${anchor}`;
}

/** A page Slack did not accept waits at least this long before the episode tries it again. */
export const PAGE_RETRY_MS = 5 * 60 * 1000;

/**
 * One page's whole deadline, secret read included. A page is sent inside a Durable Object's lock,
 * so a cold or unreachable secrets bundle (up to the client's 25 s first-load window) must not
 * hold that lock: the read is abandoned at this point and the page can never post afterwards.
 */
export const PAGE_DEADLINE_MS = 5_000;

/**
 * The immediate actions a page can name. The runbook carries the commands; these strings keep the
 * page itself actionable, so nobody has to open the runbook to know what to do next.
 */
export const NEXT_STEP_GAP =
  'ask the producing service to re-send the missing range, then confirm audit_relay.pending_drained (Runbook: a stream is behind a gap)';
export const NEXT_STEP_CUSTODY_PRESSURE =
  'drain custody before the cap: find the missing range and have the producer re-send it, then confirm audit_relay.pending_cleared (Runbook: pending custody)';
export const NEXT_STEP_CUSTODY_STOP =
  'read-only: compare the held range with its archive object, do not rewrite either, and open an incident with the audit-relay owners and Anaconda security (Runbook: pending custody)';
export const NEXT_STEP_CUSTODY_RETRY =
  'check the archive write failures in the Worker logs and the R2 bucket lock state; the stream retries on its own once R2 answers (Runbook: pending custody)';
export const NEXT_STEP_HOT_COPY =
  'check the Axiom dataset and AUDIT_RELAY_AXIOM_TOKEN, then confirm audit_relay.batch_archived with hotCopy delivered (Runbook: Axiom hot copy)';
export const NEXT_STEP_HOT_COPY_PARKED =
  'hand the archived range to the producing service owner to re-ingest once the schema fix is released; never write Axiom directly (Runbook: Axiom hot copy)';
export const NEXT_STEP_ARCHIVE_UNREADABLE =
  'read-only: record the key and range, do not rewrite the object, and escalate to Anaconda security and the audit-relay owners, who restore from the off-account copy (Runbook: archive integrity)';
export const NEXT_STEP_ARCHIVE_CONFLICT =
  'check for a second writer of this stream (another Worker version or a manual R2 write), then confirm audit_relay.batch_dropped stops (Runbook: archive integrity)';
export const NEXT_STEP_DUPLICATE_MISMATCH =
  'the archived object stays authoritative: do not overwrite it, and escalate the re-sent range to the producing service owner (Runbook: archive integrity)';
export const NEXT_STEP_DEAD_LETTER =
  'read-only: preserve any retained copies and open an incident with the audit-relay owners. R2 retention does not authorize a resend. Do not replay, rewrite or disclose retained bytes (Runbook: dead letters)';
export const NEXT_STEP_DEAD_LETTER_BACKUP =
  'read-only: preserve any copies and open an incident for the audit-relay owners with the page time and reported details. Treat the reported stream and range as unverified. Do not delete, overwrite, export or replay either copy (Runbook: dead-letter backup custody)';
export const NEXT_STEP_CHECKPOINT =
  'read-only: check the SignerDO health and the checkpoints/ prefix in R2, then hand the failing hour to the audit-relay owners. The next regular run signs a new hour and cannot repair the missed hour. Do not replay prior invocations or rewrite checkpoints (Runbook: checkpoints and verification)';
export const NEXT_STEP_VERIFY =
  'inspect the named stream and object read-only; if it changed, escalate to security and the audit-relay owners to restore it, then re-run the pass (Runbook: checkpoints and verification)';
export const NEXT_STEP_VERIFY_OVERDUE =
  'start the full pass now and confirm audit_relay.verification_completed (Runbook: checkpoints and verification)';
export const NEXT_STEP_RESOLVED =
  'confirm the next hourly checkpoint lists this stream at its head sequence; no further action if it does (Runbook: episode resolved)';
export const NEXT_STEP_VERIFY_RESOLVED =
  'confirm this pass recorded the newest signed checkpoint as its result; no further action if it did (Runbook: episode resolved)';

/** The exact message `pageSlack` posts, without its `bot: ` prefix. */
export function operatorPageText(
  message: string,
  nextStep: string,
  anchor: RunbookAnchor = 'on-call-runbook'
): string {
  return `${message} — next: ${nextStep} — runbook: ${runbookUrl(anchor)}`;
}

/**
 * Pages the on-call channel once for one actionable episode. Every page states its own next step
 * and links the runbook section for it, so an on-call reader never has to search for either; the
 * text carries stream names, sequences, keys and reasons only, never an event payload or a secret.
 *
 * A page never throws and never outlives `PAGE_DEADLINE_MS`, secret read included: the caller's
 * outcome (ack, retry, a failed pass) must not depend on Slack or on the secrets broker. The
 * deadline aborts the request, so an abandoned secret read may warm the isolate's bundle cache but
 * can never post. It answers whether the page was delivered, so an episode can retry a page Slack
 * did not accept instead of treating it as sent.
 *
 * Delivery is at-least-once, never exactly-once: an ambiguous answer (a timeout or a dropped
 * response after Slack accepted the message) is recorded as undelivered and the episode retries
 * it, so the channel can receive the same page twice. The page text stays byte-identical across
 * retries so a reader can recognise the repeat.
 *
 * The secret read awaits outside the caller's lock, so a caller whose claim can be superseded in
 * the meantime passes `beforePost`: it runs synchronously the instant before the post, and a page
 * whose claim is gone is dropped without a delivery log. A request already sent is not recalled.
 */
export async function pageOperator(
  env: SecretsEnv,
  message: string,
  nextStep: string,
  options: {
    anchor?: RunbookAnchor;
    ctx?: SecretsExecutionContext;
    /**
     * Re-checks the caller's ownership of the page after the secret read resolves and before the
     * post starts. False drops the page and answers `false` without recording a failure.
     */
    beforePost?: () => boolean;
  } = {}
): Promise<boolean> {
  const text = operatorPageText(message, nextStep, options.anchor);
  const controller = new AbortController();
  const deadlineAt = Date.now() + PAGE_DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ kind: 'deadline' }>(resolve => {
    timer = setTimeout(() => {
      controller.abort(new DOMException('page deadline', 'TimeoutError'));
      resolve({ kind: 'deadline' });
    }, PAGE_DEADLINE_MS);
  });
  const attempt = (async (): Promise<
    { kind: 'result'; delivered: boolean; error?: string } | { kind: 'skipped' }
  > => {
    try {
      const webhook = await secretsFor(env).get('AUDIT_RELAY_SLACK_WEBHOOK_PAGE', options.ctx);
      // The deadline may have passed while the secret read was pending: never post after it.
      if (controller.signal.aborted) return { kind: 'result', delivered: false };
      // No await runs between this check and the post, so a claim that holds here holds at the
      // post. A lost claim is not a delivery failure: drop the page without a log.
      if (options.beforePost !== undefined && !options.beforePost()) return { kind: 'skipped' };
      const delivered = await pageSlack(webhook, text, fetch, {
        signal: controller.signal,
        timeoutMs: deadlineAt - Date.now(),
      });
      return { kind: 'result', delivered };
    } catch (error) {
      return { kind: 'result', delivered: false, error: errorName(error) };
    }
  })();
  const outcome = await Promise.race([attempt, deadline]);
  if (timer !== undefined) clearTimeout(timer);
  if (outcome.kind === 'skipped') return false;
  if (outcome.kind === 'deadline') {
    console.error(
      JSON.stringify({
        event: 'audit_relay.page_undelivered',
        anchor: options.anchor ?? null,
        deadline: true,
      })
    );
    return false;
  }
  if (outcome.delivered) return true;
  if (outcome.error !== undefined) {
    console.error(
      JSON.stringify({
        event: 'audit_relay.page_failed',
        anchor: options.anchor ?? null,
        error: outcome.error,
      })
    );
  } else {
    console.error(
      JSON.stringify({
        event: 'audit_relay.page_undelivered',
        anchor: options.anchor ?? null,
        deadline: false,
      })
    );
  }
  return false;
}
