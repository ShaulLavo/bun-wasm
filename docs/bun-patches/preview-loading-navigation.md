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
headers and streaming body. It does not issue a second guest request, send an
invented success head, buffer the whole body, or impose a compile deadline. Only
the first consumer gets the response; another navigation from the same loading
document is refused. A redirect is followed as a new navigation.
The worker passes the body through and notes whether any byte of it left the
worker. WebKit keeps the loading document when a navigation fails before its
first byte, so the loading document keeps polling after it navigates. WebKit drops
those status requests while the navigation is provisional, so a dropped request
never ends the wait. If the body fails or is cancelled before any byte, or the
worker no longer knows the request, the loading document shows the failure with
a link that starts a new request. A byte leaving the worker does not prove it
reached the page, so a loading document still present 30 seconds after it
navigated offers the same link. The guest document replaces it the moment its
navigation commits, and the link only offers a request, so a slow first byte
still renders. A `Content-Disposition: attachment` response is a download, which
leaves the loading document in place for good, so it never offers the link.
The loading document never requests the guest on its own: a cancelled download
and a lost response look the same to the worker. The worker keeps at most 64
navigations. Beyond that it drops the oldest one whose loading document has read
its final state, or answers the new navigation without a loading document.
Closing the loading page cancels its pending response body. Subresources,
non-GET navigations and root-origin previews retain their existing transport.
Browser checks use the typed `navigatePreview` helper to await the final response,
including an unavailable server's real 502 after the temporary loading document.

The WebKit mechanism is in
[`ServiceWorkerFetchTask::timeoutTimerFired`](https://github.com/WebKit/WebKit/blob/main/Source/WebKit/NetworkProcess/ServiceWorker/ServiceWorkerFetchTask.cpp),
with the default in
[`NetworkProcess::defaultServiceWorkerFetchTimeout`](https://github.com/WebKit/WebKit/blob/main/Source/WebKit/NetworkProcess/NetworkProcess.cpp).
