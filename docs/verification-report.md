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

### What the glue did on `37633555`

- The event path from worker to page works on a freshly loaded page. Counted from inside the page: 31 event frames in 39 s on Chromium, 56 in 36 s on Firefox, and 150 s without a break on Chromium.
- Each event cost a 13.6 KB read of the log and a full push of the ops text to Elm, whether or not anything had changed.
- The page listened for `change`, which is our own broadcast of an append, and for `replication:change`. It did not listen for `join`, which is how the worker reports entries replicated from another device.
- The keep-alive ran only while the tab was visible.
- `acquireProgram` adds listeners to the program on every call, the head persistence ones and the diagnostic ones that predate them, and nothing removes them. With the worker kept alive, each page load adds six more.

### Prototype on `exp/worker-alive-when-hidden`

One local commit, not pushed. Changes `www/index.ts` and `www/sw.ts`:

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

Run on 2026-12-30 on the prototype `e7dbe1fe`, to check the list freshness requirement in `AGENTS.md`. Each browser had one app tab that was put in the background for several minutes, then brought back.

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
