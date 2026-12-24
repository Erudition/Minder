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
