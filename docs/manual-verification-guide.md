# Manual checks for Peerbit persistence and URL sharing

Steps to reproduce the findings in `verification-report.md` by hand. The expected result in each check is what `master` at `a4a3d6a3` does. Where a fix branch differs, this table says what you will see on it.

| Check | `master` | cold-start branch | share-url branch | append-ack branch |
|---|---|---|---|---|
| 1, entry while the SW is live | reaches the log | same | same | reaches the log, acknowledged |
| 2, entry after waiting a minute | dropped | dropped | dropped | stored |
| 3, cold start | entries lost | entries recovered | entries lost | entries recovered |
| 4, share URL, holder open | entry arrives | not run | entry arrives | not run |
| 5, share URL, nobody serving | spins indefinitely | not run | error after about 40 s | not run |
| 6, stored profile opens a share URL | opens its own program | not run | opens the shared program | not run |
| 7, no profile | "No profile found" | same | same | not run |

The branches are `fix/peerbit-cold-start-recovery`, `fix/peerbit-share-url` and `fix/peerbit-append-ack-reconnect`. The last is built on the other two.

## Setup

1. `pnpm run build`
2. `python3 -m http.server 8899 --bind 127.0.0.1 --directory dist`
3. Open `http://localhost:8899/` in two browsers with profiles that have never visited it.
4. Keep the DevTools console open. Service worker lines arrive as `[SW:log]`, `[SW:warn]` and `[SW:error]`. IndexedDB is under Application, Storage, in databases named `level-js-minder-peerbit-*`.

To create a profile without typing into the browser's prompt, set `CapacitorStorage.minder-alpha-passphrase` in local storage to any string and reload.

Entries are added on `#/task-list`, in the box labelled "Type new project name here...", followed by Enter.

## Check 1: an entry added right after load reaches the log

1. Load `http://localhost:8899/#/task-list`.
2. Add an entry within a few seconds.
3. Expect `SW RECEIVED 0xff 0x01 APPEND OP FROM CLIENT!`, and a few seconds later `PERSISTED HEADS for <addr>: 1 heads`.
4. Expect the entry in `level-js-minder-peerbit-cache`, under a key ending in `!!blocks!<hash>`. `level-js-minder-peerbit-blocks` holds one record, the program.

## Check 2: an entry added after waiting is dropped

1. Load the page and wait a minute without touching it.
2. Add an entry.
3. The entry appears in the list. Expect no `SW RECEIVED` line and no change in `minder-peerbit-cache` or `minder-peerbit-heads`.
4. On `fix/peerbit-append-ack-reconnect` the entry is stored instead, and the console shows `SW: Creating PeerbitCanonicalRuntime...` only once. A message from the page every 20 s keeps the worker alive.
4. Reload. The entry is gone.

## Check 3: nothing survives a cold start

1. Load the page and add an entry, as in check 1.
2. In the console run `navigator.serviceWorker.getRegistrations().then(rs => rs.forEach(r => r.unregister()))`, then reload.
3. Expect `recoverHeadHashes: failed to resolve block <hash>`, followed by `PERSISTED HEADS for <addr>: 0 heads`.
4. The list is empty and `minder-peerbit-heads` holds `[]`. The entry is still in `minder-peerbit-cache`.

## Check 4: a share URL works while the holder is open

1. In browser A, add an entry. Read the address from `CapacitorStorage.minder-peerbit-program-address`.
2. Within 30 s, open `http://localhost:8899/?program=<address>#/task-list` in browser B, which has no stored address.
3. Expect "Opening MinderLog" for up to about 25 s, then A's entry.

## Check 5: a share URL with nobody serving it never errors

1. Close every browser that has the program open.
2. Open `http://localhost:8899/?program=<address>#/task-list` in a browser with no stored address.
3. Expect "Opening MinderLog" indefinitely. The last console line is `RELOAD DEBUG: Opening stored address: <address>`.

## Check 6: a stored profile ignores the share URL

1. In a browser that already has a profile, open `http://localhost:8899/?program=<other address>#/task-list`.
2. Expect `RELOAD DEBUG: storedProgramAddress is: <your own address>` and your own program, with no error.

## Check 7: no profile and no URL parameter

1. Open `http://localhost:8899/` with no stored address and no passphrase.
2. Expect "No profile found" and a Start from Scratch button. The button opens the browser's own prompt for a passphrase.

## Check 8: entry added after the worker was stopped (append-ack branch only)

1. Load `http://localhost:8899/#/task-list` in Chromium and add an entry, as in check 1.
2. Open `chrome://serviceworker-internals` in another tab and press Stop on the worker for `localhost:8899`. Leave the app tab open.
3. Add an entry. It appears in the list at once.
4. Expect `Reconnected to the service worker` in the console 5 s to 8 s later, then `SW RECEIVED 0xff 0x01 APPEND OP FROM CLIENT!`. The entry is in `minder-peerbit-cache`. No error.

On the other branches the entry is shown and never stored.

## Check 9: entry kept through an outage (append-ack branch only)

1. In DevTools, on the app tab, run this so the page cannot see its service worker:

   ```js
   Object.defineProperty(navigator.serviceWorker, 'controller', { configurable: true, get: () => null });
   navigator.serviceWorker.getRegistration = async () => ({ active: null });
   ```

2. Stop the worker as in check 8. While it is running, an append is acknowledged and nothing fails.
3. Add an entry right away. It appears in the list at once.
4. Expect `Reconnecting to the service worker failed` three times, then `Could not save 1 entry to the log. It is kept and will be retried.` In local storage, `CapacitorStorage.minder-pending-ops` holds the op and the program address.
5. Reload the page. The entry is appended at startup, is in the list, and the pending record is gone.

## Check 10: another device's entry appears without a reload (live-updates branch)

1. Two browsers, each with a profile, or one browser with two profiles. Create a profile in the first and add two entries.
2. Copy the share URL printed in the console (`Share URL for other browser: ...`) into the second browser. Wait for the list. It shows both entries within a minute; the page says what it is doing while it waits.
3. Add an entry in the first browser. It appears in the second within a few seconds, with no reload and with the second browser's tab in the background. The second browser's console shows `CLIENT RECEIVED 0xff 0x05 LOG CHANGED!` and then `SENDING LOG TO ELM`.
4. Add an entry in the second browser. It appears in the first within a few seconds.
5. Leave both open for two minutes without touching them, then repeat step 3. Same result.

On `master` the entry reaches the other device's worker but its page does not show it until a later event or a reload.

## Check 11: a cold start is real, and keeps what was added (live-updates branch)

Unregistering the worker and reloading no longer restarts it: the worker stays alive across both. To really stop it:

1. Load `http://localhost:8899/#/task-list`, wait for the list, and add an entry.
2. Open `chrome://serviceworker-internals` in another tab and press Stop on the worker for `localhost:8899`.
3. Reload the app tab. Expect `SW: Creating PeerbitCanonicalRuntime...`, `ACQUIRED CANONICAL PROGRAM ... CHANNELS COUNT NOW: 1`, and `RECOVERED HEADS for ...: N entries from 1 persisted heads`, with N one more than before the entry was added.
4. The list shows the entry. The whole start takes a few seconds; on a slow connection the page says the Peerbit host is starting.
5. Do the same after adding an entry while a second device is open on the same program. Before the fix, that entry was lost on restart.

In Firefox there is no such page. Close every tab of the site, wait four minutes, and open it again. Step 3's lines appear in the console.

## Check 12: a share URL with a long history (live-updates branch)

1. A profile with twenty or more entries, open in the first browser.
2. Open its share URL in a fresh browser. The page goes through "Opening MinderLog", "Still looking for the shared program" after 10 s, "Found the shared program. Waiting for its entries.", then "Received N entries of the shared program so far. Still receiving."
3. The list appears five seconds after the last new entry, complete. If nothing at all arrives within 20 s, or the program within 60 s, the page shows "Could not open shared program".

## Check 13: a program is released when its page is gone (live-updates branch)

1. Load the app and reload the tab three times in quick succession.
2. In the app tab's console, post the debug request to the worker: `navigator.serviceWorker.controller.postMessage({ op: "__minder_debug" })`.
3. The app tab's console shows `DEBUG programs=[{"key":...,"refs":N,...}]`. Straight after the reloads N is up to 4. Two minutes later it is 1, and `RELEASED PROGRAM PORT FOR KEY ...` has been logged once per stale page. An append from the remaining page is acknowledged.

## Check 14: a new build under an open page (live-updates branch)

1. Load `http://localhost:8899/#/task-list` and wait for the list. Leave the tab open.
2. Rebuild with any change to the page, so that both the bundle and `sw.js` differ. Do not reload the tab.
3. In the tab's console: `navigator.serviceWorker.getRegistration().then((r) => r.update())`.
4. Expect, within a few seconds: `[SW:log] SW: a new worker is waiting; letting go`, then `The service worker was replaced; reconnecting.`, then `Reconnected to the service worker`. Add an entry: it is stored. The tab still runs the old bundle until it is reloaded, which is intended.

On `master` the new worker installs and waits for good while any tab is open, because the old worker holds a pending lifetime extension on every keep-alive.

## Check 15: the worker stopped under an open page (live-updates branch)

1. Load the app and wait for the list. Open `chrome://serviceworker-internals` in another tab and press Stop on the worker for `localhost:8899`. Do not reload the app tab.
2. Within about fifteen seconds the console shows `The service worker did not answer; reconnecting.`, then `SW: Creating PeerbitCanonicalRuntime...`, then `Reconnected to the service worker`.
3. Add an entry. It is stored, with no error. Another device's entry added meanwhile appears.

## Check 16: a new profile can reconnect (live-updates branch)

1. In a profile with no stored data, click Start from Scratch and finish creating the profile. Add an entry.
2. Stop the worker as in check 15.
3. Expect the same lines as in check 15 and no `No program address to reopen`. Before the fix, every reconnect on a profile created this way failed, and the entry stayed pending until a reload.
