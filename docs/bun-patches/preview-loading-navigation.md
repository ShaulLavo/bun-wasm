# Slow preview navigations

Classification: original local adapter. No upstream implementation is copied or
patched. `web/src/preview-navigation.ts` wraps Waffle's exported preview router.

WebKit abandons a service-worker fetch that has not produced a response head
after 70 seconds. A guest server can legitimately take longer to compile its
first route. Increasing a test deadline cannot keep that navigation alive.

For a mounted GET navigation, Bun immediately redirects to a private loading
document in the same service-worker scope. Its first authenticated poll starts
the original guest request. It polls short status requests while the guest
prepares its real response.
Once the head arrives, it replaces itself with the original application URL.
The loading document's browser-supplied same-origin referrer identifies the saved
response. Each navigation has a separate random identity, including simultaneous
requests for the same application URL.
The worker binds polling and cancellation to that document's browser client ID,
and checks its live URL before retaining or delivering the response. Closing or
navigating away releases the response, including a body arriving after closure.
Fragment identifiers survive the temporary redirect. Reloading the loading page
retains its request, while cancellation from its replaced document is ignored.

The final navigation receives that original response, including its status,
headers and streaming body. It does not send an invented success head, buffer
the whole body, or impose a compile deadline. The worker passes the body through
and notes whether its first byte reached the page. Once it has, the response is
never requested again, whether the page shows it, downloads it or renders it
late. WebKit keeps the loading document when a navigation fails before its first
byte, so the loading document keeps polling after it navigates. If the body
errors or is cancelled before its first byte, the status returns to waiting and
the guest is requested once more. A second such loss, or a status request the
worker no longer recognizes, shows the failure with a link to the preview. The
loading document never starts a request on its own. The worker keeps at most 64
loading navigations and drops the oldest first.
Closing the loading page cancels its pending response body. Subresources,
non-GET navigations and root-origin previews retain their existing transport.
Browser checks use the typed `navigatePreview` helper to await the final response,
including an unavailable server's real 502 after the temporary loading document.

The WebKit mechanism is in
[`ServiceWorkerFetchTask::timeoutTimerFired`](https://github.com/WebKit/WebKit/blob/main/Source/WebKit/NetworkProcess/ServiceWorker/ServiceWorkerFetchTask.cpp),
with the default in
[`NetworkProcess::defaultServiceWorkerFetchTimeout`](https://github.com/WebKit/WebKit/blob/main/Source/WebKit/NetworkProcess/NetworkProcess.cpp).
