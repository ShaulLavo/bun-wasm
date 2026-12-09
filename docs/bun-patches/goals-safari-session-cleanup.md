# Goals Safari session cleanup

Class **Host feature**, **original test adapter** in
`scripts/goals-matrix/safari-transport.ts` and `execute.ts`. No upstream code is
copied.

A page expression can remain pending when its outer matrix phase expires. The
old cleanup queued session deletion behind that expression. Its 90-second request
timeout then exceeded the separate 10-second session cleanup allowance, leaving
Safari paired with the previous session and blocking later cells.

Interrupted matrix cleanup aborts pending HTTP requests, rejects queued page
operations, and deletes the owned session through a separate request. Ordinary
non-interrupted transport close still drains its queue. Session deletion remains
cached, runs once, and keeps its original 10-second maximum. Functional phase
deadlines do not change.

The focused regression holds a real HTTP command open with a 90-second deadline,
requests interrupted cleanup, and verifies that deletion and a second session
finish without waiting for that command. It also checks the queued operations
reject rather than execute against a deleted session.

Ordinary commands now carry a finite phase admission. The serial queue retains
its dispatched command while a caller stops awaiting at its deadline. A queued
command that loses admission is withdrawn. Every subsequent WebDriver send after
an internal await checks admission again. A newly created preview handle remains
owned for session teardown even if cancellation prevents selecting or navigating
it. Failure cleanup and session deletion remain unguarded resource release.

Desktop counter checks use WebDriver's element-click command through the same
serial queue and finite admission. The original counter must change from zero
to one. A listener in the preview must also observe `event.isTrusted` on the
armed button, with its document and target identity preserved. DOM `.click()`
cannot satisfy this evidence. Failed native input is not retried. iPhone input
keeps its existing device transport.

HTTP fixtures check request order, failures, cancellation, and cleanup ownership.

## Final playground retirement

Final cleanup uses a fixed 60-second hang cap. Its required stop and disposal
work gets up to 45 seconds, optional diagnostics share that window for at most four
seconds, and transport close keeps a separate ten-second reserve. This allows
asynchronous retirement and delayed page/WebDriver observation without judging
healthy stops against the former five-second cutoff. These are generous hang
bounds, not a measured duration plus a margin. Build and other phase admissions
retain their existing semantics and limits.

The work deadline subtracts the reserve from the outer deadline after setup and
observer teardown. Those earlier operations cannot borrow time from owned close.

The stop predicate still requires both shell acknowledgement and listener absence.
It performs no runtime snapshot. Only after that observation does the adapter await
the existing public `Runtime.dispose()` and `BrowserSession.dispose()` promises.
The runtime promise joins filesystem quiescence, physical consumer stops, network
retirement and host disposal; failed or hung retirement cannot produce a pass.
Both disposal promises settle before their failures are reported. A disposed flag,
logical exit, selected process outcome or session deletion is not this barrier.

Optional terminal/diagnostic collection cannot fail cleanup or consume the close
reserve. Owned cleanup also separates its required handoff from optional log
collection within the same bounded window. Handoff and owned-close failures stay
failures. Stop/disposal failures remain failures even when the later owned session
deletion succeeds. Safari keeps serialized in-flight requests and their protocol
identities through raw settlement, and interruption still closes only its owned
session. The command allowance matches the work window; session deletion retains
its ten-second request bound. Recorded reports validate and preserve their own
numeric cleanup limit so historical failed attempts are not rewritten.

Deferred controls cover all eight affected framework/engine/profile combinations
without running those frameworks. They cover delayed healthy observations,
separate disposal barriers, failed/hung retirement, optional diagnostics, close
reserve and untouched foreign resources. HTTP/WebDriver controls exercise the
same serialized transport path. Native framework validation is a separate result.
Chromium and Playwright WebKit controls check real event trust and reject DOM
clicks. These controls do not prove native Safari input. The first coherent
delivery's desktop Safari session must run a bounded trusted-counter control
before framework acceptance.

The campaign executor also preserves failure-time terminal output alongside its
later cleanup observation in the same log. Generic cleanup observes after the
server stop; owned cleanup observes before transport cleanup. A missing
failure-time observation is labelled as unavailable. Successful logs retain
their existing format. The Angular diagnostic and iPhone executor fixtures
cover both cleanup paths and unavailable observations.

Opt-in ownership capture uses the original local adapter in
`safari-ownership.ts`. It observes only the existing session creation, host handle,
preview creation, frame reference/selection and teardown requests. Records separate
intent, dispatch, acknowledgement and request failure. An acknowledgement carries
only the identifiers returned for that operation. Failed requests have unknown
effects, and an expired admission is labelled even when its request later returns.
Sink failures are deferred until session deletion has been attempted and aggregate
with an original cleanup error. Capture adds no browser requests or context inventory.

Interrupted fleet collection waits for queue and writer settlement before its final
copy. Unproved shutdown may retain an early diagnostic snapshot but cannot authorize
removal. A proved pre-workload cancellation requires no logs; otherwise final-copy
failure retains the complete staged receipt and original failure.

The small original fixture `fixtures/safari-ownership-smoke.ts` imports the same
native lifecycle, scoped driver and receipt writer. Its standalone bundle needs no
Playwright import. It serves one local HTML fixture, observes its own host and
frame, verifies the receipt is readable before teardown, and records frame-removal
and session-deletion acknowledgements separately. It makes no framework, process
ownership or physical-window-absence acceptance claim.

## Preview loading document

Desktop page expressions run through an indirect `eval` inside WebDriver's
asynchronous script. Since `preview-loading-navigation.md`, every mounted preview
navigation first shows a service-worker loading document whose CSP allows inline
script but refuses string evaluation. The desktop frame's first render read then
failed with `EvalError` instead of waiting for the guest page.

The transport matches the loading document by its exact reserved route,
`<app>/__preview/.loading/<UUID>`. It derives `<app>/__preview/` from the preview URL
`<app>/__preview/<port>/...`, so an application route that merely contains
`.loading` is not mistaken for it. A document on that route is pending until its
`readyState` is `complete`. After that it is failed in either of two cases:
- It has no `[role="status"]` element. This is the plain-text HTTP 410 (`Preview
  request is no longer available.`) or 400 (`Cannot bind the preview loading
  document.`) that a lost or unbound token commits. Its body text becomes the
  message, or the loading failure text if the body is empty.
- Its status reads `The preview request failed. Try again`, where `Try again` links
  to the preview. The loading document shows this when its status request fails, or
  when the guest document still has not replaced it after one retry.

Both texts are copied from `web/src/preview-navigation.ts`; change them together.

After presenting its frame, the transport polls from the host document, within
the open-preview phase admission, until the frame's same-origin location has left
both its initial `about:blank` and the loading document. A failed loading document
fails the phase at once with its message. A cross-origin document, whose location
throws `SecurityError`, counts as left. Other read errors still fail the phase.

The frame can return to the loading document after that poll, for example when
it reloads during development startup or a full hot reload. Each evaluation
therefore checks first, inside WebDriver's script and before `eval`, whether its
document is on the loading route. While it is pending, the evaluation is retried
within the caller's admission. A failed loading document is reported at once.
Any other result is returned unchanged, so an application's own CSP `EvalError`
or script error still fails immediately and is never retried.

HTTP fixtures cover each case:
- the frame passing through `about:blank` and a refusing loading document;
- an application route containing `.loading`;
- an immediate terminal failure, both at open and at evaluation;
- plain-text 410 and 400 responses, still loading and then complete, both at open
  and at evaluation;
- a reload back to the loading document that waits and then evaluates;
- an application CSP refusal that fails without retry.

Chrome and Firefox evaluate through their debugging protocols, and iPhone Safari
uses its observer bus, so neither changes.
