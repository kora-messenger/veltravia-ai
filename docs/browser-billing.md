# Browser integration credits

Browser work is paid for with the existing Integration Credits from Step 56. There is no browser
wallet, no browser balance and no second ledger: a browser operation is a `connector.operation`
against the `browser` integration, so its price comes from the policy table that already prices
connector work on the account's plan.

## What is billable

| Operation                                          | Billable                | Why                                                                                |
| -------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------- |
| `session.create`                                   | yes                     | Starting a session asks the engine for a browser                                   |
| `browser.page.navigate`                            | yes                     | drives the page                                                                    |
| `browser.page.inspect`                             | yes                     | drives the page                                                                    |
| `browser.element.click`                            | yes                     | drives the page                                                                    |
| `browser.element.type`                             | yes                     | drives the page                                                                    |
| `browser.form.fill`                                | yes                     | drives the page, never submits                                                     |
| `browser.page.scroll`                              | yes                     | drives the page                                                                    |
| `browser.screenshot.capture`                       | yes                     | drives the page                                                                    |
| `browser.action.verify`                            | yes                     | drives the page                                                                    |
| `session.list`, `session.read`                     | no                      | reads the platform's own records                                                   |
| `approval.list`, `approval.decide`                 | no                      | a decision is not a browser operation; the action it releases is charged once      |
| `session.pause`, `session.resume`, `session.close` | no                      | stops the browser rather than using it                                             |
| `file.list`, `file.metadata`, `file.stage`         | no                      | reads or writes the session's own records, drives no page                          |
| `browser.file.download`, `browser.file.upload`     | no, **not metered yet** | their routes settle after the response is handed off; metering them is a follow-up |

`GET /api/browser/costs` returns this table for the caller's account, with the estimate the credit
service computed from the live policy, whether the balance covers it, and the shortfall.

## Lifecycle

`apps/api/src/browser-billing.ts` wraps the existing service; it does not replace it.

1. **Reserve** before the engine is called. A balance that cannot cover the hold refuses the
   request with the service's own `INSUFFICIENT_CREDITS`, and the engine is never touched.
2. **Execute** only after the hold is written.
3. **Settle by what happened**, which is the one decision the generic `bill()` gate cannot make:
   - `completed` → commit, and the response carries the credits actually charged.
   - `awaiting_approval` or `refused` → release, because nothing ran in the page. An approval that
     is rejected or expires therefore never charges: the action was never executed.
   - any other status → **held**, neither committed nor released, because the platform cannot tell
     whether the page was touched. The existing sweep and reconciliation settle it later.
4. **Release on failure**: an engine error releases the hold and rethrows the failure as
   `BROWSER_ACTION_FAILED` (or the engine's own code) with the released amount attached.

The response of `POST /api/browser/sessions` and `POST /api/browser/sessions/:id/actions` carries a
`billing` object: `operationId`, `billable`, `estimateCredits`, `chargedCredits`,
`releasedCredits`, `outcome` (`charged` / `released` / `not-billable` / `uncertain`), `reason`,
`reservationId`, `chargeId` and `idempotencyKey`. The workspace shows the estimate before an action
and the charged amount after it, and shows the released amount when nothing was charged.

## Idempotency and concurrency

- The key is `browser:<sessionId>:<correlationId>` when the caller supplies a correlation id, so a
  retried request settles against the charge it already made instead of paying twice.
- With no correlation id a key is minted per attempt. A deliberate second click is a second
  operation, and hiding it would misreport the work.
- A duplicate that arrives while the first request still holds its key is refused with
  `DUPLICATE_IN_FLIGHT` (409) before a second reservation is written.
- Commit and release are the service's own atomic transitions: a committed charge cannot be
  committed again, and a released one cannot be committed.

## Limitations

- **Uncertain outcomes keep their hold.** Nothing charges or refunds on a guess; the hold waits for
  the existing sweep (`VELTRAVIA_INTEGRATION_SWEEP_INTERVAL_SECONDS`) or an operator.
- **File transfers are not metered** (see the table). They are listed as free with that reason
  rather than billed on paper only.
- **No credit service configured** means operations run and the response says accounting was not
  configured. That is the platform's existing behaviour for an absent billing layer, not a claim
  that the work was free.
- **Crash between reserve and execute** leaves a hold that the sweep releases after its TTL.
