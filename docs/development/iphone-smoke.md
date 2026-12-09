# Check a prepared deployment on iPhone Safari

Run this manual check before declaring a sandbox deployment complete. It checks
Vite React with Browser, Hono with Browser, and Vite React with QuickJS, in that
order. Each case must start, install dependencies, start its dev server, render
the expected heading, and increment its counter through a trusted native tap.
This smoke does not check hot reload, production build, or production preview.
Its result is separate from the [full goals matrix](../goals-matrix.md).

## Prepare the inputs

Build the playground locally on the PC through the heavy runner from the commit
you want to check. A local prepared root is valid. You do not need CI artifacts,
delivery receipts, or a goals-site inventory. The root must contain `index.html`,
`engine-builds.json`, and the engine files selected by the frontend's common
`templateProfile` helper for each case. Browser cases use ordinary assets; Vite
React on QuickJS uses the shared-group core, engine and transport. The root must
contain both sets, with their fingerprints in the built host and manifest. An
ordinary QuickJS build does not substitute for missing shared-group assets.
The runner checks the
embedded host fingerprints against the guest bytes to catch mixed builds.
The [goals-matrix guide](../goals-matrix.md) describes engine staging and preparation.
Run the smoke command from the selected revision's checkout so preflight reads
the same runtime sources used for its local build. Queue commands such as claim
and complete use the installed watcher's checkout.

Record the build's 40-character commit in `--source-file`, for example
`{"commit":"YOUR_FULL_COMMIT"}`. Optional `dirty` and `assets` fields retain
additional build details. The runner records the commit and artifact source in
every case. It does not rebuild or deploy a site.

1. Call T3 `device_list`. Select iPhone 17e with UDID
   `C4D2FFD4-A0D2-4608-B180-35854521B830` on the Mac device host.
2. Use the maintained [visible iPhone wrapper and Mac FIFO](../goals-matrix.md#run-visible-iphone-safari-with-xctest-input)
   to serve the same prepared bytes on the Mac and forward its observer port.
   Set `--mac-thread` below to the FIFO holder's thread ID. Keep that wrapper and
   admission alive for the entire smoke. A 6,000-second workload hang cap covers
   all three cases and their cleanup. Queue wait time is separate.
3. Once the FIFO admits your wrapper and its server is ready, call `device_open`
   with that device's host ID and UDID. Keep its exact absolute bound
   `agent-device` command. The runner uses it for Safari, taps, and tab cleanup.

The runner verifies the same supervised FIFO ticket before every native command.
A probe error pauses input until a second probe confirms the ticket. The wrapper
checks owner availability and refuses an active SafariDriver. Do not run this
check alongside a native Safari campaign.

## Run the smoke

Use a fresh output directory whose parent already exists. All value options use
`--name=value`. List the supported cases with `bun scripts/iphone-smoke.ts --list`.
The job reaches the forwarded control port and the Mac, so it passes `--net host` instead of
the runner's loopback-only browser default.

```sh
source env.sh
bun /work/heavy-runner/current/run.js --host local --class browser --net host iphone-smoke -- \
	bun scripts/iphone-smoke.ts \
	--root=/absolute/prepared-site \
	--output=/absolute/results/new-iphone-smoke \
	--source-file=/absolute/source.json \
	--iphone-control-url=http://127.0.0.1:FORWARDED_PORT/__goals_iphone/TOKEN \
	--iphone-agent-command=/exact/device_open/path/agent-device \
	--device-udid=C4D2FFD4-A0D2-4608-B180-35854521B830 \
	--mac-thread=FIFO_HOLDER_THREAD
```

`--asset-source` defaults to the prepared root path. Use it to label another build
source when the source file omits `assets`. The remaining options above are
required. Other devices, engines, and case selections are rejected.

Startup, dev, render, and click each have a five-minute hang cap. Install has a
ten-minute hang cap. The cleanup phase has a one-minute hang cap.
Every phase records its actual duration. A slow successful outcome passes.

## Check the deployed site

For a deploy check, run the same three cases on the public site itself. Safari opens
the real `https://bun.waffleos.dev/` pages, so the sandbox runs on its own origin
and each preview on its own preview origin (`*-pv.waffleos.dev`). Nothing is
injected and no Mac wrapper or observer runs. Hold the Mac FIFO and open C4D2 with
`device_open` as in local mode, then run:

```sh
bun scripts/iphone-smoke.ts --base-url=https://bun.waffleos.dev/ \
	--output=/absolute/results/new-iphone-smoke \
	--iphone-agent-command=/exact/device_open/path/agent-device \
	--device-udid=C4D2FFD4-A0D2-4608-B180-35854521B830 \
	--mac-thread=FIFO_HOLDER_THREAD
```

Live mode refuses `--root`, `--source-file`, `--asset-source` and
`--iphone-control-url`. The runner reads the commit from the site's
`deployment.json` and records it, with the Waffle version, as the result's source.
Before the first case and after the last, it downloads the host page, manifest and
selected engine files of the root sandbox, which every case runs, and runs the same
fingerprint preflight. The sandbox page must send `Cross-Origin-Opener-Policy: same-origin`
and `Cross-Origin-Embedder-Policy: require-corp` (or `credentialless`), or the
result is red at the `isolation` step. A deployment that changes during the run
makes the result red.

Each case opens the sandbox with its template and engine,
`https://bun.waffleos.dev/?template=<id>&engine=<engine>`, in a new tab. It reads
every phase from Safari's accessibility tree through the bound `agent-device`
command:

| Phase | Passes when |
| --- | --- |
| startup | the sandbox page shows its preview bar |
| install | the preview bar moves past "installing dependencies…" |
| dev | the preview bar shows the listening address, `localhost:<port>/`, and says this tab serves it on the case's engine |
| render | the template's heading appears inside the "App preview" frame |
| click | a native tap on the preview's counter changes it from 0 to 1 |
| cleanup | the case's tab is closed and the ordinary group is back as it was |

The editor also shows the template source, heading included, so render matches
only text inside the preview frame. A tab that opens a workspace already running in
another tab shows that tab's dev server, which may run on another engine. The preview
bar tells assistive technology which it is ("served by this tab on QuickJS" or
"served by another tab"), so dev passes only for a server the case's own tab runs on
the requested engine. A sandbox error status ends the case. After the three cases
pass, the runner checks the site root `/` the same way, as a visitor opens it, and
records it as `sandboxRoot`.

`open` always adds a tab at the end of the selected group, and the tab overview
shows that end. Safari shows only card titles, so the case refuses to start when the
group's newest tab already has the sandbox's title. Cleanup then closes the newest card
only after it proves the group grew by exactly one tab, the cards before it are the
recorded ones, and the newest title changed. Any insertion elsewhere would leave the
recorded newest title last. The case's tab closes whatever its title, so a page that
failed to load is cleaned up too. Cleanup then proves the count and the remaining cards
are unchanged, and it leaves the tab overview even when it fails. Sandbox tabs that
other runs left behind stay open.

This mode checks what a phone user gets, but not the guest's own exit status, the
terminal transcript, or whether workspace edits survive a revisit. Those come from
the Chrome smoke (`scripts/chrome-live-smoke.ts`) and from local mode, whose observer
reads the page. After its three cases pass, local mode opens the prepared root `/`,
writes a flushed workspace file, reopens `/` in the same Safari profile and reads the
file back. It records that check as `sandboxRoot`.

## Read the result and finish cleanup

Read `<output>/result.json`. `status` is `green` only after the run finishes, when
all three cases and the `sandboxRoot` check pass, their cleanup succeeds, and the host
and guest fingerprints still match. `failedPhase`
names the first failure. Each case retains its phases, actual durations, failures,
source identity, browser identity, and cleanup evidence. Logs and native command
evidence are under `<output>/logs`. A render failure that starts with "Safari never
started the preview navigation" means the preview frame kept its blank initial page,
fired no load event and sent the service worker no request: Safari dropped the
frame's navigation before any product code ran. It stays red. The case's
`logs/*.native.jsonl` records the frame state behind that diagnosis. The command exits nonzero for any failure,
blocked case, or interruption. It never writes a canonical matrix table.

An ordinary framework failure skips its later phases and attempts the remaining
cases. A failed device command, failed cleanup, changed FIFO ticket, or
interruption blocks further native input. Prerequisite failures produce a red
result before any device command. The runner atomically saves the result after
each case and at completion.

The resolved profile is reused for asset preflight, execution and the playground
URL. Startup must report that same running profile, and final verification checks
the same selected assets after cleanup. Profile policy stays in the shared
frontend helper; the smoke command has no separate template/profile map.

The runner reads Safari's More menu before pressing its All Tabs control. If the
first tap leaves the native More button visible, the runner tries it once more
using the latest snapshot. This requires no input on the page in the front tab.

The runner selects the ordinary numbered group before counting tabs. It closes
only the unique recorded task title through that card's own Close child. If the
owned card is in Private, cleanup proves its removal and preserves the other
visible private cards without treating the ordinary number as a Private count.
It also proves the ordinary count and contents unchanged. Cleanup finishes by
selecting ordinary tabs, pressing Done with settling, and proving overview exit.
Missing ownership or failed proof remains red.

Install the PC controller's finalizer before opening Safari. On success, failure
or cancellation, while the same device binding and FIFO admission are still
owned, finish owned-tab cleanup and ordinary restoration before `device_close`,
stopping the wrapper or releasing FIFO. Use the same bounded cleanup helpers as
the runner. A manual deploy check must follow this finish procedure too. Never
close unrelated private tabs. After a failed native command, expired deadline or
lost ownership, issue no further UI input and record that restoration is unproved.
Preserve the original failure. The Mac server wrapper has no PC device binding
and must not drive Safari through SSH or simctl.

After the PC finalizer exits, stop the wrapper and owned forward, collect the wrapper's cleanup receipt, verify
that its server and listeners stopped, and check that its FIFO ticket is gone.
Remove task staging only after its consumers stop. Close your T3 device session
without shutting down the retained simulator. Keep the results. Remove disposable
builds after use. The smoke's green result covers case cleanup. The deployment
operator also owns wrapper, forward, session, and staging cleanup.
