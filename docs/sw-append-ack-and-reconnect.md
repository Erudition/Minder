# Design: acknowledged appends and reconnect for the service worker host

Status: implemented on `fix/peerbit-append-ack-reconnect` (`466873ee` and `37633555`), which is built on both earlier fix branches. It needs `fix/peerbit-cold-start-recovery`, because the reconnect path relies on a restarted service worker restoring the log from IndexedDB. The results of the test plan are at the end.

Measurements referred to below are in `verification-report.md`.

## Problem

The browser stops the service worker about 30 s after the page connects. Measured from the moment the page became ready, it was alive at 22 to 24 s and gone by 33 to 36 s, in Firefox and in Chromium. Messages on the page's port do not extend that.

After the cutoff an append still looks fine to the user. The page posts it on a port nobody holds, shows it in the list, and it is never appended to the log, stored, or synced. Nothing reports the loss.

The append path cannot report anything today:

- The adapter's `appendFn` calls `channel.send` and returns (`www/minder-log-client-adapter.ts:80-86`).
- The SW appends the payload and broadcasts `[0xff, 0x02, ...payload]` to every open channel (`www/minder-log-host-module.ts:279-304`). If the append throws, it logs `SW PROGRAM LOG APPEND FAILED` and tells the sender nothing.

## What the design relies on

- A message sent with `navigator.serviceWorker.controller.postMessage` keeps the SW alive. With one every 10 s, appends at +45 s and +65 s were processed in both browsers. This is also the message that starts a stopped SW: every page load sends the connect message this way and the SW logs `SW: Creating PeerbitCanonicalRuntime...` when it has to start fresh.
- The sender already receives its own broadcast. After each successful append the page logs `CLIENT RECEIVED 0xff 0x02 BROADCAST OP!` with the same payload it sent.
- On the cold-start branch, a freshly started SW recovers the program's entries before the page's open returns (`RECOVERED HEADS for ...`).

## Changes

### 1. Acknowledge each append

Adapter (`www/minder-log-client-adapter.ts`):

- `appendFn(bytes)` returns a promise. It registers a one-shot waiter keyed by the payload bytes, then sends.
- The existing `0xff 0x02` handler in the adapter's `onMessage` wrapper also resolves the waiter whose key matches the payload.
- A new `[0xff, 0x04, ...message]` message from the SW rejects the waiter with that message.
- `APPEND_ACK_TIMEOUT_MS` (5 s) rejects the waiter with a timeout error.

SW (`www/minder-log-host-module.ts`):

- In the `0xff 0x01` handler's `catch`, send the sender `[0xff, 0x04, ...utf8(String(err))]` in addition to logging.

Ops carry timestamps, so payloads are distinct. If two appends ever had identical bytes, the first broadcast resolves the first waiter and the second resolves the second.

### 2. Reconnect when an acknowledgement does not arrive

Page (`www/index.ts`):

- Move the connect and open sequence out of `startElmApp` (`:153-292`) into `openHost()`, which returns `{ client, peer, proxy }`. Startup calls it once. Reconnecting calls it again: the connect message starts the SW if it was stopped, and the stored address is reopened.
- Move `onSyncChange` so it can be attached to whichever proxy is current.
- Replace the loop in the `replicatorOut` subscription (`:354-364`) with `sendOps(ops)`:
  - Each op is `await`ed, so order within a tab is kept.
  - A rejection with a SW message means the append failed. Show it (`toastPort` and `console.error`) and keep the op in a pending queue.
  - A rejection with the timeout error means the channel is dead. Call `reconnect()`.
- `reconnect()` is single flight:
  1. Close the old proxy. Its `close` closes the channel, and the SW releases that channel's reference.
  2. Call `openHost()`.
  3. Attach `onSyncChange`.
  4. Run the dedupe check below, then flush the pending queue through `sendOps`.
  5. On failure, retry after 1 s and after 3 s, three attempts in all.
- After the last failed attempt, keep the queue, write it to Preferences under `minder-pending-ops`, and show one error. Retry at the next append, on `visibilitychange`, and after `openHost()` at startup.

Dedupe before a resend. A timed-out append may have landed after all. After a reconnect, and at startup when ops were saved by an earlier session, read `proxy.log.toArray()` once and drop any pending op whose payload is already in the log.

The log is not read at other times. On a channel whose worker is gone that read is itself an RPC to the dead worker: it hangs for the transport's 30 s timeout and would fail the append before the 5 s check ever ran. The first version of the implementation did exactly that and was corrected before it was built.

### 3. Keep the service worker alive while the page is in use

Page:

- Every 20 s, while `document.visibilityState` is `visible`, post `{ op: '__minder_keepalive' }` with `navigator.serviceWorker.controller.postMessage`.
- Record the time of every inbound channel message. On `visibilitychange` to visible, if nothing has arrived for 40 s, call `reconnect()`. Timers are throttled in hidden tabs, so the SW can still be stopped there.

SW (`www/sw.ts`): leave the keep-alive op out of the `SW Message Received` log line. No other change. The `message` event itself is what resets the idle timer.

## What the user sees

- Tab in use: appends are acknowledged in well under a second, as today.
- SW stopped anyway, by sleep, throttling or a crash: the first append after that waits up to 5 s, then the page reconnects and resends. A short "reconnecting" note is enough.
- Append rejected by the SW, or three reconnects failed: an error is shown and the op is kept for retry. No entry is dropped without an error.

## Edge cases

- Two tabs on one profile each keep their own channel and keep-alive. Either keeps the SW alive, and a reconnect in one does not touch the other.
- A slow but living SW can trip the 5 s timeout. The reconnect is wasted work, and the dedupe check stops the append being sent twice.
- Reconnecting before the cold-start branch is merged would reopen an empty log, and the page would then diverge from what is stored. Do not ship this without that branch.
- The fallback path for a page that cannot connect at all (`Could not connect to service worker`, `:208-224`) stays as it is.

## Test plan and results

Run on `37633555` in Chromium and Firefox, on one machine. The service worker cannot be stopped from the automation, so the dead-channel cases were produced by blocking the page's keep-alive message from inside the page and letting the browser idle the worker out.

| # | Check | Result |
|---|---|---|
| 1 | Append while the SW is live | Acknowledged and stored. Both browsers. |
| 2 | Append 65 s to 69 s after load, nothing in between | Stored. The console shows `SW: Creating PeerbitCanonicalRuntime...` once, so the worker stayed alive on the keep-alive. Both browsers. |
| 3 | Keep-alive blocked, worker idle-dead, append 50 s after load | No acknowledgement for about 5 s, then the connect message, `Creating PeerbitCanonicalRuntime`, `RECOVERED HEADS`, `Reconnected to the service worker`, the resend, stored about 8 s after typing. No error. Both browsers. |
| 4 | Tab visible again after 45 s of silence (`visibilitychange` dispatched) | `Nothing heard from the service worker for a while; reconnecting.`, then `Reconnected to the service worker`. The next append was stored. Chromium. |
| 5 | Outage: the page is told there is no service worker, then an append | `Reconnecting to the service worker failed: Error: No service worker to connect to` three times, then `Could not save 1 entry to the log. It is kept and will be retried.` The op was saved under `minder-pending-ops` with its program address and never reached the log. Chromium. |
| 6 | Next append after the outage ended | Reconnect, then two `SW RECEIVED 0xff 0x01`: the saved op first, the new one second. Pending cleared. Chromium. |
| 7 | Reload after an outage | The op was appended at startup (`TOARRAY LENGTH` 9, then 10), shown in the list, pending cleared. Chromium. |

Not exercised:

- An append rejected by the worker, the `0xff 0x04` path. Nothing in the test made `log.append` throw.
- The dedupe read finding a timed-out append that had landed. It needs a worker that appends but drops the acknowledgement.
- A real hidden tab. Timers were not throttled in the automation, so check 4 used a dispatched event on a visible tab.
- A real browser restart on this branch. The cold-start branch was checked through one.

After a failed reconnect the page holds no channel object, so the next append reconnects at once instead of waiting out the 5 s. Check 6 showed that.

## Size

About 15 lines in the SW, 35 in the adapter and 190 in the page. The page part is nearly twice the estimate.

## Decisions taken

The owner approved the design with its defaults: a 5 s acknowledgement timeout, three reconnect attempts, one log read before a resend, and pending ops saved across reloads.
