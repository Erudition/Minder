# Verification report: Peerbit persistence and URL sharing

Run on 2026-12-24. Three builds were tested: `master` at `a4a3d6a3` (the baseline), `fix/peerbit-cold-start-recovery` at `11337fd7`, and `fix/peerbit-share-url` at `4bdbab01`. The two fix branches were also built together once from a local merge that was not pushed.

Each build ran with `pnpm run build` and was served as static files from `dist/` on `127.0.0.1:8899`. Two browsers ran on one machine: Firefox 149 headless (firefox-devtools-mcp) and Chromium 141 in a headed window (chrome-devtools-mcp).

Service worker console lines reach the page as `[SW:log]`, `[SW:warn]` and `[SW:error]`. Every result below comes from the page console plus direct reads of IndexedDB. A cold start means unregistering the service worker and reloading, which starts a fresh SW instance. "Real restart" means killing the Chromium process and relaunching it on the same profile.

This report replaces an earlier version that described tests which were never run.

## Summary

| Scenario | `master` | cold-start branch | share-url branch |
|---|---|---|---|
| Add an entry while the SW is live | Reaches the log, head hash saved | same | same |
| Cold start after adding entries | Entries lost | **Entries recovered** | lost |
| Real Chromium restart after adding entries | Entries lost | **Entries recovered** | not run |
| Add an entry 33 s or more after the page became ready | Dropped without an error | dropped | dropped |
| Fresh browser, share URL, holder online | Entry arrives | not run | **Entry arrives**, 9 s observed |
| Fresh browser, share URL, nobody serving it | "Opening MinderLog" for 103 s+ | not run | **Error at about 40 s** |
| Fresh browser, share URL with a malformed address | same | not run | **Error at about 40 s** |
| Browser with a stored profile opens a share URL | Opens its own program | not run | **Opens the shared program** |
| Holder online, shared program empty | Error after 20 s | same | same |
| No stored address, no URL parameter | "No profile found" screen | same | same |

The idle timeout that drops entries (fourth row) is fixed on a third branch, `fix/peerbit-append-ack-reconnect`, which is built on both branches below. Its results are in `sw-append-ack-and-reconnect.md`.

A fourth branch, `fix/peerbit-live-updates`, is built on that one and carries the live updates, the stale-head fix, the whole-log replication and the share-link changes. A fifth, `upgrade/peerbit`, moves the Peerbit packages to their current versions on top of it. Both are described in the last section of this report.

## Baseline: what `master` does

### 1. Recovery reads the wrong store

After a cold start the holder reopens its program and shows an empty list:

```
[SW:log] ACQUIRE: reuse-open RESOLVED for zb2rhnjHVS9ptgKVFXfEzNWrHXv457uYXf7NgDhH7yXoLdSX9
[SW:error] recoverHeadHashes: failed to resolve block zb2rhaJqYZNiuCUdJPazccU4XTghCkaW5aVziZsfM23KxfjEj Error: Failed to resolve block: zb2rhaJqYZNiuCUdJPazccU4XTghCkaW5aVziZsfM23KxfjEj
RELOAD: PROXY LOG TOARRAY LENGTH: 0
```

The entry was on disk. IndexedDB after two appended entries:

| Database | Records | Content |
|---|---|---|
| `level-js-minder-peerbit-blocks` | 1 | the program block, 71 bytes |
| `level-js-minder-peerbit-cache` | 2 | one entry each, 438 bytes |
| `level-js-minder-peerbit-heads` | 1 | latest head hash as JSON |

The cache keys end in the entry hash: `!4CAgVUvWgTg0JpUCGBfoOuEFmJYPKNX29DqiWGZxJBc=!!blocks!zb2rhaJqYZNiuCUdJPazccU4XTghCkaW5aVziZsfM23KxfjEj`. The prefix is `sha256Base64(log.id)`, the name SharedLog gives its storage sublevel, and `blocks` is the sublevel it keeps entries in (`@peerbit/shared-log` `dist/src/index.js:132,142,10531`).

`recoverHeadHashes` resolved the hash through `peer.services.blocks` (`www/minder-log-host-module.ts:52-56`), the `minder-peerbit-blocks` store, which only receives the program block written by `program.save()`.

### 2. A failed recovery erased the saved head hash

`acquireProgram` called `persistHeadHashes` right after `recoverHeadHashes` (`:148-149`). With the index still empty, the saved hash was replaced with `[]`. The entry stayed in the cache store with nothing pointing at it. This happened on every cold start before the fix, so none of the test programs created earlier in the day could be recovered afterwards.

### 3. The browser stops the SW when idle, and later entries are dropped

Measured with a same-page control in both browsers. Appends were made at intervals after the page became ready, and "alive" means the entry reached the cache store.

| Append at | Chromium | Firefox |
|---|---|---|
| +0 s | alive | alive |
| +11 to +12 s | alive | alive |
| +22 to +24 s | alive | alive |
| +33 to +36 s | gone | gone |

Appends are messages on the page's port, so port traffic does not extend the SW's life. After the cutoff the page still shows the entry, `postMessage` succeeds, and nothing is stored or synced. On the next connect the SW logs `SW: Creating PeerbitCanonicalRuntime...` again, a line that runs once per SW instance (`www/sw.ts:72-74`).

This also limits share links: a holder tab serves a link only for about 30 s after it loads. One run in which the holder had been idle for 22 s timed out; the same steps with the holder loaded 2 s earlier succeeded in 9 s.

### 4. A stored profile ignored `?program=`

`www/index.ts:146-151` used the URL parameter only when no address was stored. A Firefox profile that already had a program opened `?program=<other>` and logged `storedProgramAddress is: <own address>` and `Opening stored address: <own address>`.

### 5. A share URL with nobody serving it never errored

`peer.open(storedProgramAddress)` (`www/index.ts:262`) passed no timeout. Two fresh isolated Chromium contexts, one with a valid address nobody served and one with `zb2rhfakefakefakefakefakefakefakefakefakefakefake`, sat on "Opening MinderLog" for 103 s. The 20 s wait at `:311` starts only after the open resolves.

Passing `timeout` to `peer.open` does not bound the open. In `@peerbit/blocks` `dist/src/remote.js`, `_readFromPeers` installs its 30 s timer only after `await this.resolveRemoteProviders(...)`, and that is where the call waits when nobody serves the program.

### 6. An empty shared program reads as "not found"

A holder was online with a program that had no entries. The receiver opened it, waited 20 s (`URL-SHARE: waiting for replicated data, entries: 0`), then showed "Could not open shared program ... could not be loaded from the other browser. Is it online?". The program existed and its holder was online.

The next load without the URL parameter opened the same address with no wait and showed a blank list, because the receiver had stored the address before the wait (`www/index.ts:297`).

### 7. A restarted holder serves only what was added since the restart

This follows from defect 1. After a cold start the holder's index is empty, so a receiver that joins gets only the entries appended after the restart. Seen twice: a receiver got 3 of 3 fresh entries and none of the older ones, and later got 1 of 2.

### What did not reproduce

Cross-browser sync works on `master` while both sides are live, in both directions. An August note described endless churn with no data arriving. In those sessions the holder's SW had restarted and lost its index, so it had no entry to send. That is an inference from the old logs.

## Fix branches

### `fix/peerbit-cold-start-recovery` (11337fd7)

Changes `www/minder-log-host-module.ts`:

- `recoverHeadHashes` resolves each hash from the base log's own storage, `lower._storage`.
- `persistHeadHashes` returns early when there are no heads, so a failed recovery leaves the saved hashes in place.

| Check | Result |
|---|---|
| Chromium: add 3 entries, cold start | `RECOVERED HEADS for zb2rhbdhCA...: 3 entries from 2 persisted heads`, `TOARRAY LENGTH: 3`, all 3 on the page |
| Chromium: real restart after that | same line, all 3 on the page |
| Firefox: add 2, cold start | `RECOVERED HEADS ...: 2 entries from 1 persisted heads`, both on the page |
| Firefox: add 1 more, cold start | `RECOVERED HEADS ...: 3 entries from 1 persisted heads`, all 3 on the page |

The entry count on a real restart was briefly 0 on the first poll and 3 on the next, about 4 s later. The initial entries are sent to Elm 100 ms after it starts (`www/index.ts`, `SENDING INITIAL STORED OPS TO ELM`), so a short empty render is existing behaviour.

The list of persisted heads sometimes contains an ancestor next to the current head ("2 persisted heads" for a 3-entry chain). Recovery loads both and the index comes out right. I did not find which event saves the ancestor.

### `fix/peerbit-share-url` (4bdbab01)

Changes `www/index.ts`:

- A `?program=` address takes precedence over a stored one.
- For a share URL the whole `peer.open` is bounded on the page with a 30 s timeout (`withTimeout`), and the existing catch shows "Could not open shared program". The `timeout` option is still passed to `peer.open`.

| Check | Result |
|---|---|
| Fresh context, valid address, nobody serving | Error screen at +40 s; console `Error: Timed out opening shared program ...` |
| Fresh context, malformed address | Error screen; same console line |
| Firefox with a stored address opens `?program=<other>` | `Using program address from URL param`, opens the shared program |
| Same, holder loaded 2 s earlier | Shared program open with its entry 9 s after the receiver reloaded |
| Same, holder idle for 22 s | Timed out. This is the idle cutoff in defect 3, not the timeout value |

About 10 s of the 40 s is first-run setup in a fresh profile (keys, relay). The bound itself is 30 s, chosen over the slowest successful fetch observed (about 22 s).

### Together

A local merge of both branches was built and run once: Chromium recovered 1 entry through a cold start, and Firefox recovered 1, added another and recovered 2 through a second cold start. The merge was not pushed. The two branches touch different files.

### `fix/peerbit-append-ack-reconnect` (37633555)

Built on both branches above. Each append now waits for the service worker to broadcast it back. When that does not happen within 5 s, the page reconnects, reopens the program and sends the op again. A message through `navigator.serviceWorker.controller` every 20 s keeps the worker alive while the tab is visible, and ops that cannot be placed are saved to Preferences with their program address and reported.

| Check | Result |
|---|---|
| Append 65 s to 69 s after load | Stored, worker never restarted. Both browsers. |
| Worker idle-dead, then an append | Reconnected and resent about 8 s after typing, no error. Both browsers. |
| Outage, then an append | Error reported, op saved with its program address. Chromium. |
| Next append after the outage | Saved op sent first, then the new one. Chromium. |
| Reload after an outage | Op sent at startup and shown. Chromium. |

The seven checks and the four cases that could not be exercised are in `sw-append-ack-and-reconnect.md`.

## Not tested

- RPC calls after the SW is gone. No UI path issues one after startup; the only `proxy` calls are closures inside `startElmApp`.
- Machines on different networks. Both browsers ran on one machine.
- The share-url branch through a real browser restart, and both branches together through one.
- Whether 30 s is enough for slow discovery once the SW stays alive. Only two successful fetches were timed, about 5 s and about 22 s.
- More than three entries in one program.
- On the append-ack branch: a worker that rejects an append, a timed-out append that had landed, a real hidden tab, and a real browser restart.

## Open decisions

### The idle SW (defect 3)

Any fix has to work with two facts measured above: the browser stops the SW about 30 s after the page connects, and messages on the page's port do not change that. The client's built-in `startKeepAlive` (`@peerbit/canonical-client` `dist/src/client.js:623`) pings over that port, so it would not help.

A message posted with `navigator.serviceWorker.controller.postMessage` does keep the SW alive. With one every 10 s, appends at +45 s and +65 s were processed in both browsers.

- **A. Keep the SW alive with a functional event.** The page posts a message on `navigator.serviceWorker.controller` every 20 s or so while it is open. That is the kind of message that starts the SW, so it should reset the idle timer. Not measured. Timers are throttled in hidden tabs, and the SW can still be stopped when the machine sleeps.
- **B. Recover on demand.** Treat the SW as disposable. Make the SW acknowledge each append, and when no acknowledgement comes within a few seconds, have the page reconnect, reopen the program and send the entry again. The cold-start branch makes reopening cheap because the log is restored from IndexedDB. This is the only option that can also show an error when an entry really is lost.
- **C. Both.** A avoids most restarts. B covers sleep, throttling and whatever else stops the SW.

The recorded requirement is that an entry must never be dropped without an error. Only B guarantees that. Decision: B first, then A, with the defaults. It is implemented on `fix/peerbit-append-ack-reconnect`. Results are in `sw-append-ack-and-reconnect.md`.

### An empty shared program

- **Keep the 20 s wait.** An empty program shows "could not be loaded". Simple, and never shows a blank list, but it is a false error for a profile that was shared before anything was added.
- **Show an empty-program screen.** When the open resolved and a replicator has joined, say "This program has no entries yet" instead of an error. Needs a way to tell "joined but empty" from "still syncing".
- **Drop the wait once the open resolved.** The fastest, but a broken replication would then look like an empty program, which is the silent blank the requirement forbids.

Decision: keep the 20 s wait and the error. No change.

Changed on 2026-12-30, with the owner's agreement. The 20 s check for a first entry is unchanged, so an empty program still gets the error. Once entries have started to arrive, the page now keeps waiting while their number keeps growing, and shows the list five seconds after the last new entry, for three minutes at most. The reason was a newcomer on a 25-entry program that was shown the error at 40 s while its entries were still arriving.

## Two devices that both add entries offline

Run later on 2026-12-24, on `37633555`, after the checks above. One machine, Firefox and Chromium on the same program, with about 20 entries accumulated during the day.

"Offline" means the other side's service worker was asleep. The worker is the peer, so a sleeping worker is an unreachable device. It was produced by blocking the page's keep-alive message from inside the page and letting the browser idle the worker out.

| Step | Result |
|---|---|
| Both pages reloaded and left open together for 15 s | Not one state afterwards: Chromium 18 entries, Firefox 16. |
| Chromium added 2 while Firefox's worker slept. Then Firefox added 2 while Chromium's worker slept. | Clean split. Chromium had 4 entries Firefox lacked, Firefox had 2 that Chromium lacked. |
| Both woken, watched for 2 minutes | Entry blocks moved both ways: Firefox 18 → 23, Chromium 22 → 24. Firefox's log had two heads. Neither list changed. |
| Firefox: SW unregistered, page reloaded | `RECOVERED HEADS for ...: 23 entries from 2 persisted heads`. 22 entries in the list with all six markers. |
| Chromium: page reopened | 22 entries, the same six markers, the same order as Firefox. |

The merge is correct and durable. An open page does not show it until it is reloaded.

Three more observations from the same session:

- **No live update.** Both pages open and visible, both workers kept alive. Chromium added an entry. Firefox's page did not show it in the 40 s watched and its block count did not change. The page's sync handler fired twice in 224 s, both times at startup.
- **A newcomer's sync stalled.** A fresh isolated Chromium context at the share URL was "Peerbit host ready" about 12 s after opening and received 8 entries. It stayed at 8 for 4 minutes while two live holders both logged it as a replicator. Its tab was visible throughout.
- **Flapping between long-lived peers.** At times the two test peers did not log each other as replicators for minutes while each logged the newcomer. At other times they joined and left within a second. Firefox's worker reached replication event 763 without receiving Chromium's entry.

The relays were not the cause. The bootstrap list (`https://bootstrap.peerbit.org/bootstrap-5.env`) loaded, and both relay nodes it names accepted a TLS connection on port 4003 from this machine.

Not established:

- Whether the fix branches contribute. The churn was also seen on `master`, but `recoverHeadHashes` reloads the base log's index under a live SharedLog, and this scenario was not compared against `master`.
- Whether fresh identities behave the same. These two had been restarted dozens of times during the day.
- Whether the page's sync handler can carry remote entries. The proxy forwards `replicator:join`, `replicator:leave`, `replicator:mature` and `replication:change`, and the page re-reads the log on each. In this run almost none reached the page.

**Answer to "is sync between browsers and devices reliable": no.** With the branches merged, nothing found was lost and divergent histories merge. But devices that are both open do not converge on screen without a reload, and a newcomer with a 23-entry history did not finish syncing.

## Later the same day: ongoing replication, and the glue to Elm

Follow-up to the section above. Builds are `37633555` and the prototype on `exp/worker-alive-when-hidden`. One machine. Chromium only for most of it: the Firefox MCP server exited partway through and did not come back.

### Updates are available

| Package | Installed | Latest |
|---|---|---|
| `peerbit` | 5.3.12 | 5.4.16 |
| `@peerbit/shared-log` | 13.2.15 | 16.0.50 |
| `@peerbit/log` | 6.2.10 | 6.2.47 |
| `@peerbit/blocks` | 4.2.7 | 4.3.8 |
| `@peerbit/canonical-client` | 1.1.43 | 1.1.76 |
| `@peerbit/canonical-host` | 1.0.53 | 1.0.96 |
| `@peerbit/canonical-transport` | 1.0.0 | 1.0.1 |
| `@peerbit/shared-log-proxy` | 2.0.59 | 2.0.135 |
| `@peerbit/program` | 6.0.40 | 6.0.73 |
| `@peerbit/any-store` | 2.2.13 | 2.2.21 |

### Open issues

No open issue in `dao-xyz/peerbit` matches the symptoms. Titles were searched for "service worker", "stall", "missing entries", "not replicating", "join leave" and "browser sync", and the bodies for "replication". The nearest are:

- #416, a design discussion about peers that withhold data.
- #453, explicitly pinned replication ranges do not persist across a restart.
- #776, where the maintainers measure 89 s of discovery latency over the public relay in their own file-share app.

### Ongoing replication between two live peers

A fresh program in a fresh Chromium context, with one entry, and a second fresh context at its share URL.

| Step | Result |
|---|---|
| Receiver opens the share URL | First entry shown about 12 s after opening. |
| Holder adds a second entry, both pages open | On the receiver's page 45 s to 50 s later. |
| Receiver adds a third entry | Not on the holder after 2.5 minutes. It arrived several minutes later. |

A newcomer at a share URL for a 25-entry program, with a live holder: program block at 12 s, no entry within 20 s, so the page showed "Could not open shared program" at 40 s. Entry blocks then arrived at a trickle: 2 at 49 s, 3 at 76 s. The 20 s check reports a false error while the data is still coming.

So initial catch-up works and slows as the history grows. Replication of new entries between two open devices lags by about a minute in one direction and longer in the other.

**Correction, 2026-12-30.** The last sentence was wrong about the cause. These tests read the receiver's page. The entry was in the receiver's worker about a second after the append; the page was never told. And the slow catch-up is fixed by replicating the whole log on every device. See "Second pass: live updates, cleanup and the upgrade" at the end of this report.

### What the glue did on `37633555`

- The event path from worker to page works on a freshly loaded page. Counted from inside the page: 31 event frames in 39 s on Chromium, 56 in 36 s on Firefox, and 150 s without a break on Chromium.
- Each event cost a 13.6 KB read of the log and a full push of the ops text to Elm, whether or not anything had changed.
- The page listened for `change`, which is our own broadcast of an append, and for `replication:change`. It did not listen for `join`, which is how the worker reports entries replicated from another device.
- The keep-alive ran only while the tab was visible.
- `acquireProgram` adds listeners to the program on every call, the head persistence ones and the diagnostic ones that predate them, and nothing removes them. With the worker kept alive, each page load adds six more.

### Prototype on `exp/worker-alive-when-hidden`

Landed on 2026-12-30 as the first commit of `fix/peerbit-live-updates` (13ed7125), and the experiment branch was deleted. Its one commit changed `www/index.ts` and `www/sw.ts`:

- The keep-alive is sent in foreground and background tabs. On each keep-alive the worker extends its own lifetime by four minutes with `waitUntil`, because timers in a hidden tab are throttled.
- The page listens for `join`. Events collapse into one log read at a time, and Elm receives the log only when it differs from what was last sent.
- Returning to the foreground reconnects a quiet channel and re-reads the log.

| Check | Result |
|---|---|
| Own append | List refreshed from the log. |
| Entry replicated in from the other peer | Shown on the receiver's page when it arrived. |
| One keep-alive let through, the rest blocked from the page | Worker acknowledged appends at 60 s, 150 s and about 280 s with no reconnect. Once the extension lapsed, the next append reconnected: two attempts failed, the third stored it. Nothing lost. |
| A real background tab, and Firefox | First attempt could not hide a tab. Done properly on 2026-12-30, see "Background tabs" below: both browsers pass. |

The prototype makes the page show what reaches the log. It cannot make entries arrive sooner.

### Tooling in this part

The Chrome DevTools MCP connection dropped once with "wrote more than 16 MiB to stdout without a message boundary", caused by listing the whole console of a long-lived page. It came back, but its app tab was closed. The Firefox MCP server later exited with code 1 during a run and did not return.

## Background tabs

Run on 2026-12-30 on the prototype `e7dbe1fe`, to check the list freshness requirement in `AGENTS.md`. Each browser had one app tab that was put in the background for several minutes, then brought back. Repeated on the final upgraded build on 2026-12-31 with the same result, recorded in the last section.

| Check | Chromium 141 | Firefox 149 |
|---|---|---|
| Tab really in the background | `visibilityState` `hidden` for 12 min | `hidden` for 6 min |
| Keep-alive while hidden | Every 20 s for the first minute, then about once a minute | Every 20 s throughout |
| Worker alive at the end | Yes. Two appends made from the hidden tab, at 4.5 min and at 12 min, were acknowledged in the same second with no reconnect. | Yes. No restart or reconnect was logged while hidden. |
| List on return to the foreground | Showed both entries typed while hidden. No reconnect needed. | Handler logged "Nothing heard from the service worker for a while; reconnecting.", then "Reconnected" and a refresh. The worker had been alive; only the channel was replaced. |
| Append right after returning | Not repeated | Acknowledged in the same second, nothing left pending |

So a tab in the background keeps its worker and can still write, in both browsers. The lifetime extension in the worker is what makes this work in Chromium: Chrome stretches the 20 s keep-alive to about one wake-up a minute, longer than the idle timeout, and the worker survives on each keep-alive for four minutes.

Elm paints on animation frames, which do not run in a hidden tab. The page's DOM stays as it was until the tab is visible again. The model and the log are up to date the whole time.

**Delivery between devices is not fixed by any of this, and does not depend on the tab being in the background.** While Firefox's tab was hidden, Chromium added an entry. It had not reached Firefox's log six minutes later. As a control, with both tabs in the foreground, Chromium added another entry. It had not reached Firefox after two minutes of polling, and the first one was still missing after nine. Firefox to Chromium took about a minute. This is the same one-directional slowness recorded above for two visible peers.

Also seen in this run, with a fresh Firefox profile and intact storage: a newcomer at the share URL was "Peerbit host ready" and showed 15 entries inside its 20 s window, then the whole history of 27 within a few minutes.

### What the instrumentation taught

- **The DevTools MCP keeps pages active.** chrome-devtools-mcp 1.17.0 calls `emulateFocusedPage(true)` on every page it operates on ("Background pages need emulated focus for multi-agent workflows"). Such a page reports `visible` whichever tab is in front, and Chrome does not throttle it. None of the Chromium tests before this one could observe a background tab. To test one, create the tab through the debugging port (`Target.createTarget` with `newWindow: false`), switch tabs with `Target.activateTarget`, and read and type through `Runtime.evaluate` and `Input.*`. Do not call MCP page tools on that tab. Every page the MCP opens itself gets its own window.
- **Never open the app's IndexedDB databases by name on a profile where the app has not created them.** A status probe did `indexedDB.open("level-js-minder-peerbit-cache")` on a fresh Firefox profile. That created an empty database. The app's store then found version 1 already present, never ran its upgrade, and every write failed with `NotFoundError: IDBDatabase.transaction: 'minder-peerbit-cache' is not a known object store name`. The worker held no entries and rejected appends. Use `indexedDB.databases()` and check `objectStoreNames` first.
- **That failure exercised the rejection path for the first time.** The worker answered an append with the `0xff, 0x04` rejection, and the page reported "Could not save 1 entry to the log. It is kept and will be retried." and kept the op in `minder-pending-ops`.
- **The lifetime extension outlives the page.** After the last keep-alive the worker stays for up to four minutes with no client attached. It kept the corrupted databases open and blocked their deletion until the browser was closed.

## Second pass: live updates, cleanup and the upgrade

Run on 2026-12-30 and 31. Two branches came out of it, both on origin and neither merged into `master`:

- `fix/peerbit-live-updates` (d0a33287): twelve commits on top of `fix/peerbit-append-ack-reconnect`. Glue only, on the packages `master` uses.
- `upgrade/peerbit` (9c78939f): the Peerbit packages to their current versions, plus a toast in place of the page's modal error alert. Two commits on top of that branch.

### Correction: entries did arrive, the page was never told

The sections above say an entry took 45 s to several minutes to reach another open device, and blame the library. That was wrong about the cause. Every one of those tests read the other device's **page**. The one time the other device's **worker** was read too, it held the entry while its page still showed the old list.

With both read together on fresh devices, the receiving worker's log grew about one second after the append, in both directions. What was missing was a notice from the worker to its own page: the page re-read the log on the events the proxy forwards, `replicator:*` and `replication:change`, and those do not reliably follow an entry that arrived from another device. This version of the shared log has no `join` or `append` event at all.

The newcomer that received 8 of 23 entries was a real and separate problem, fixed by the whole-log replication range below.

### What `fix/peerbit-live-updates` changes

| Commit | Change |
|---|---|
| 13ed7125 | Keep-alive from background tabs; the worker extends its own lifetime by four minutes on each; the page reconnects and re-reads the log on returning to the foreground. |
| 928548ca | Listeners are attached once per program and removed when the program is released. |
| b6bef39f | A share URL keeps waiting while entries keep arriving. |
| 63935b2f | The head is saved right after every append; the diagnostic block from August is removed. |
| 322bbe3a | A shared program gets 60 s to open, and the page says it is still looking after 10 s. |
| e97bba05 | Every device replicates the whole log. Adds a debug request for the worker. |
| 9af4b46c | The worker watches each program's entry count and tells its pages when it changes. |
| 035b3bce | A program is released once its page is gone. Also a progress message while a shared program's entries arrive. |
| eb980249 | The page says so when opening a stored profile is slow. |
| 3ea6438f | A shared list is shown five seconds after its last new entry instead of ten. |
| 15c85916 | A new build's worker can take over: one pending lifetime extension at a time, and a hand-over message that releases it. |
| d0a33287 | A page notices when its worker is replaced or stopped, and reconnects. Its startup survives a channel dying under it. It asks for an update on every load. A profile created from scratch can be reopened after a reconnect. |

### Results on `fix/peerbit-live-updates`

| Check | Result |
|---|---|
| Cold start after an append, worker really stopped | 8 of 8: recovery one entry higher than before the restart, the entry on the page. |
| Append interrupted by the worker being stopped | In one run the stop landed with the append in flight. After the restart the page sent the entry again from its pending store and it was saved. Nothing lost. |
| One open device adds an entry, the other is open | 1 s to 2 s until it is on the other page. Five fresh pairs, both directions, with and without a probe on the receiving worker. |
| Three devices, one joining late, then a 90 s pause | Seven deliveries, 0.5 s to 3.5 s. All three ended with the complete list. |
| Pages that have gone away | Three reloads took the reference count from 1 to 4; two minutes later it was 1 again, with three releases logged. The live page's next append went through. |
| Newcomer at a share URL, holder online | Program block at 22 s, connected at 29 s, 13 entries at 33 s and all 52 at 36 s. |
| Time to open the stored program on a cold start | 1 s to 4 s for most of the session, 7 s to 33 s later on. See "What is still open". |
| Worker stopped under an open page, no reload | Noticed at the next fifteen-second check. Reconnected with the index rebuilt; the next append stored. 68 s from stop to reconnected, 34 s of it the program open. |
| A new build deployed under an open page | New worker activated 0.4 s after installing; the page reconnected 4.9 s later and its next append was stored. |
| A brand-new profile, then a reconnect | Before the fix, every reconnect on a profile created with Start from Scratch failed with "No program address to reopen". Fixed; a fresh pair of devices delivers in 0.5 s and 1.0 s. |

### Two defects found while testing, both older than this branch

- **An entry added with another device connected did not survive a cold start.** The head was saved only when a replication event fired, and with a peer already connected none fires after a local append. Reproduced before the fix: the entry was gone after a restart. Fixed in 63935b2f and 9af4b46c.
- **A holder whose worker had run for about half an hour could not be reached.** Six newcomers in a row never connected to it and got "Could not open shared program" at 60 s. The same newcomer reached the same holder and program right after the holder's worker was restarted. It did not depend on the program or on how long the holder had been up. A browser peer is only reachable through relay reservations; the restarted worker reported four. Lost reservations are the suspected cause. The debug request now reports them so it can be checked.

### What `upgrade/peerbit` needed

Two changes, both in the build and the worker. The new `peerbit` creates its indexer with a dynamic `import()`, which browsers forbid in a service worker, so the worker build inlines dynamic imports. The default indexer, sqlite compiled to wasm, cannot start in a worker at all from `@peerbit/indexer-sqlite3` 3.0.26, and had been falling back to memory here anyway, so the worker uses the plain in-memory index. No application source changed for three majors of the shared log. Details are in `peerbit-learnings.md`.

### Results on `upgrade/peerbit`

| Check | Result |
|---|---|
| First start of the upgraded worker on existing data | Fresh profile with 3 entries: 3.5 s, all entries. Main profile with 70 entries: 3.5 s, all entries. |
| Cold start, worker really stopped | 4 of 4 at 3.5 s, each a new runtime. A local-only program with no other holder: 1 s, `RECOVERED HEADS: 3 entries`, all three on the page. After an append on the main profile: 1 s, the recovery one entry higher. |
| One open device adds an entry | 1 s to the other page, both directions. |
| Pages that have gone away | Same as on the other branch: 4 back to 1 after two minutes. |
| Firefox at a share URL, Chromium holding | Program block at 7 s, 15 entries at 23 s, all 73 a second later, list at 34 s. With the shorter quiet period, about 29 s. |
| Chromium and Firefox both open | Chromium's entry was on Firefox and Firefox's entry was on Chromium by the first check, 74 entries on each side. |
| Firefox cold start | Firefox appended an entry, its tab was closed, and the worker was left to run out its lifetime. On reopening, a new worker started and the list held all 75 entries, including that one. |
| Two tabs of one profile | An append in one shows in the other after about 2.7 s. |
| Background tab | Genuinely hidden for 190 s: keep-alive every 20 s throughout. An entry typed into the hidden tab was acknowledged, with no reconnect and no worker restart. The list showed it as soon as the tab was visible again. |
| A share URL nobody serves, and a malformed one | Well-formed but unserved: "Still looking" at 12 s, "Could not open shared program" at 62 s. Malformed: the error at 3 s. No blank list and no implicit create in either case. |
| Worker stopped under an open page, no reload | Noticed at 18 s, reconnected with the index rebuilt at 20 s, next append stored. |
| A new build deployed under an open page | Replaced at 0.4 s, reconnected at 1.8 s, next append stored. |

### One result not explained, with a likely cause

The first start of the upgraded worker on the main profile, with a second page attached to the same worker at that moment, stayed on a loading screen for 120 s with no list. The next start took 1 s with everything recovered. It did not happen in two deliberate transitions, on a fresh profile and on the main profile, nor when the worker was restarted with two pages attached.

The likely cause is the page's global error handler, which shows any uncaught error as a modal `alert`. A modal dialog blocks the page until it is dismissed, and nobody dismissed it. Later in the day a defect of mine threw an uncaught error every thirty seconds and produced exactly this picture: a page that answered nothing. The defect is fixed and the handlers added since cannot throw. The alert handler itself is replaced on `upgrade/peerbit` (9c78939f): an uncaught error is logged and shown as a toast, at most one per ten seconds, and unhandled rejections are reported the same way. Checked by throwing both on the page: it kept answering and stored its next append.

### Three findings about the page and its worker

- **An open page never noticed that its worker was gone or replaced.** It checked for a silent worker only on returning to the foreground. After a new build was deployed under it, the page kept its old list, its keep-alive kept the new worker alive with no program in it, and it served nobody. Found on 2026-12-31 when a holder window showed 77 entries while its worker answered "no runtime in this worker yet". The page now reconnects on a change of controller and checks its channel every fifteen seconds.
- **A new build could never take over an open page.** Each keep-alive made the worker hold a four-minute `waitUntil`, and a pending lifetime extension on the active worker keeps its successor from activating, `skipWaiting` or not. Measured in isolation with a minimal worker: with the old worker idle a new version activated at once; with it holding a `waitUntil` the new version installed and never activated. Only one extension is pending at a time now, and the old worker releases it when a page reports a waiting successor.
- **A profile created with Start from Scratch could not be reopened by a reconnect.** The page never set its program address in that flow, so every reconnect failed with "No program address to reopen". Nothing had exercised a reconnect on a new profile before.

### What the harness got wrong this time

- **Unregister and reload is no longer a cold start.** Each keep-alive holds a pending `waitUntil`, so the worker lives across both. Several "cold starts" early in this pass ran on the old worker. The procedure now stops the worker through the debugging protocol, waits until it is gone, and confirms the restart in the worker's lines.
- **A reload that lands while the worker is still stopping** attaches the page to the dying worker or to none. Two starts took 78 s and 115 s for that reason.
- **A self-trimming console buffer** dropped the lines a test was looking for. It no longer trims.
- **A script that crashed left its windows open.** The helper now closes them.

### What is still open

- **Opening a stored program is sometimes slow.** Usually 0.1 s; 7 s to 33 s at times on the un-upgraded packages, with the time inside the shared log's own startup, which talks to the network. It became more frequent as the session went on. On the upgraded packages the open took 0.1 s to 2 s in seven starts. The list came back in every case.
- **Relay latency for a newcomer.** The program block has taken 5 s to over 30 s through the public relays, so a recipient may wait half a minute for a list. The bound is 60 s with a message from 10 s.
- **A holder turning unreachable.** Suspected relay reservations. A holder whose worker had run for 22 minutes was still reachable on 2026-12-31 and reported four relay addresses. The original failures were against a worker about twice that age, so it is neither reproduced nor explained.
- **The page's global error handler is a modal alert** on `master` and on `fix/peerbit-live-updates`: any uncaught error blocks everything until it is dismissed. On `upgrade/peerbit` it is a toast.
- **Not tested:** machines on different networks, more than three devices, a mobile browser, and a real browser restart on the upgraded packages.
