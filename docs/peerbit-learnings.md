# Peerbit in the service worker: what is unintuitive

Measured on `a4a3d6a3` in Firefox 149 and Chromium 141. Each item cites the code or the log line it came from. Items taken from reading source and not exercised are marked. Results on the fix branches are in `verification-report.md`.

## Storage

### Log entries are in the "cache" store, not the "blocks" store

`www/sw.ts:52-55` injects three IndexedDB stores. `storeFactory` becomes `minder-peerbit-cache`, which is `peer.storage` (`node_modules/peerbit/dist/src/peer.js:141`). `blocksStoreFactory` becomes `minder-peerbit-blocks`, which is `peer.services.blocks` (`peer.js:336-337`).

The program block is written to the blocks store by `program.save()`. Appended entries are written to the cache store under string keys of the form `<prefix>!!blocks!<entry hash>`. The prefix is `sha256Base64(log.id)`, the name SharedLog gives its storage sublevel, and `blocks` is the sublevel it keeps entries in (`node_modules/@peerbit/shared-log/dist/src/index.js:132,142,10531`). A one-line entry is a 438-byte value.

`reuse-open RESOLVED` after a restart therefore says nothing about entries. Check `level-js-minder-peerbit-cache`.

### The entry index does not survive a cold start

The SW logs this on every start:

```
Ignoring inability to install OPFS sqlite3_vfs: Cannot install OPFS: Missing SharedArrayBuffer and/or Atomics. The server must emit the COOP/COEP response headers to enable those.
```

Without those headers the index starts empty and `toArray()` returns 0 until something reloads it. The static test server sends no such headers, and GitHub Pages cannot be configured to send them.

### Do not open the app's databases by name before the app has

The stores are `level-js-minder-peerbit-blocks`, `-cache`, `-keychain` and `-heads`. `browser-level` opens a database at version 1 and creates its object store only when it has to upgrade. If a probe calls `indexedDB.open()` on that name first, on a profile where the app has not created it, an empty version-1 database comes into being. The app then finds nothing to upgrade and every write fails with `NotFoundError: IDBDatabase.transaction: 'minder-peerbit-cache' is not a known object store name`. The worker holds no entries and rejects appends. A diagnostic probe did this to a fresh Firefox profile on 2026-12-30. List with `indexedDB.databases()` and check `objectStoreNames` before any transaction.

### Head hashes are saved on local appends

`persistHeadHashes` runs on `replication:change` and `replicator:join`, and a local append fires `replication:change`. The write lands a few seconds after the append. At 1.5 s the heads store still held the old value. By 8 s it held the new hash.

The saved list sometimes holds an ancestor next to the current head. Loading both still gives the right index.

## Service worker lifetime

### The SW stops when idle, and the page's channel dies with it

The Peerbit node, the open programs and the log index all live in the SW. Measured from the moment the page became ready, it was alive at 24 s and gone by 36 s in Chromium, and alive at 22 s and gone by 33 s in Firefox.

Messages on the page's port do not extend that. Appends at +12 s and +24 s were processed, and the SW was still gone by +36 s. The canonical client's `startKeepAlive` (`node_modules/@peerbit/canonical-client/dist/src/client.js:623`) pings over the same port, so it would not keep the SW alive either. The message that starts the SW is the connect message, sent with `navigator.serviceWorker.controller.postMessage`.

After the cutoff the page's `postMessage` still succeeds, so later appends vanish without an error. A holder tab also stops serving share links at that point.

When testing, keep holder and receiver actions in one script. The delay between two tool calls is longer than the idle timeout.

`fix/peerbit-append-ack-reconnect` deals with this in the page. A message through `navigator.serviceWorker.controller` every 20 s keeps the worker alive while the tab is visible, and an append that is not acknowledged within 5 s makes the page reconnect and resend. The worker cannot be stopped from the browser automation, so the dead-channel cases were tested by replacing `ServiceWorker.prototype.postMessage` in the page to drop the keep-alive, then waiting.

`acquireProgram` adds its listeners on every call and nothing removes them. A worker that stays alive collects six more on each page load: two for head persistence and four diagnostic ones that predate it.

On `exp/worker-alive-when-hidden` the keep-alive is also sent from background tabs, and the worker calls `waitUntil` for four minutes on each keep-alive, since timers in a hidden tab are throttled. With one keep-alive delivered and the rest blocked from the page, the worker was still acknowledging appends at about 280 s.

Measured on real background tabs on 2026-12-30: Chrome stretched the 20 s keep-alive to about one wake-up a minute after the first minute hidden, while Firefox kept it at 20 s for six minutes. The worker stayed alive for 12 minutes hidden in Chromium and 6 in Firefox, and acknowledged appends typed in the hidden tab. After the last keep-alive the worker stays for up to four minutes even with no page attached.

### Frames for a closed channel are dropped without a log

`CanonicalConnection.onMessage` returns when a frame's channel is missing or closed (`node_modules/@peerbit/canonical-transport/dist/src/index.js:191-194`).

## Program opening and sharing

### `peer.open(address)` from the page can wait forever

`loadProgram` forwards `timeoutMs` only if the caller set it (`node_modules/@peerbit/canonical-client/dist/src/client.js:569-570`). The host's own 10 s reuse timeout in `acquireProgram` applies afterwards and cannot help.

Passing `timeout` is not enough either. In `node_modules/@peerbit/blocks/dist/src/remote.js`, `_readFromPeers` starts its 30 s timer only after `await this.resolveRemoteProviders(...)`. With nobody serving the program, that is where the call waits. To bound the open, the page has to time out around it. `fix/peerbit-share-url` does this with a 30 s limit.

A successful fetch from a live holder took about 5 s once and about 22 s once.

### `?program=` is used only when no address is stored

`www/index.ts:146-151`. `fix/peerbit-share-url` reverses this, so the URL parameter wins.

### An empty shared program reads as "not found"

After the open resolves, the page waits 20 s for a first entry. A program that exists and is served but has no entries yet ends on "Could not open shared program". The receiver has already stored the address by then (`www/index.ts:297`), so its next load without the parameter shows a blank list with no wait.

### A restarted holder serves only entries added since the restart

The index starts empty after a cold start, so a receiver that joins gets only what was appended after the restart. `fix/peerbit-cold-start-recovery` restores the index first. Whether a receiver then receives the recovered entries was not tested.

### The page appends through a custom channel message

The adapter sends each append as `[0xff, 0x01, ...payload]` (`www/minder-log-client-adapter.ts`). The SW appends it and broadcasts `[0xff, 0x02, ...payload]` to every open channel (`www/minder-log-host-module.ts`). On `master` nothing acknowledges an append back to its sender, which is why a dropped one cannot be detected.

On `fix/peerbit-append-ack-reconnect` the sender's own broadcast is the acknowledgement, the worker answers a failed append with `[0xff, 0x04, ...message]`, and the adapter rejects an append that hears neither within `APPEND_ACK_TIMEOUT_MS` (5 s). Ops the page could not place are saved in Preferences under `minder-pending-ops` as `{ address, ops }`. Before a resend the log is read once, but only on a channel that is known to be fresh: on a dead channel that read is an RPC to the dead worker and hangs for the transport's 30 s timeout.

### Program address and passphrase

The program id is `sha256("minder:" + passphrase)` (`www/index.ts:93-96`, used at `:249` and `:272`), and the address is a 49-character base58 string. Two devices with the same passphrase open the same program.

### Sync between peers

Peers find each other through relay nodes listed at `https://bootstrap.peerbit.org/bootstrap-5.env`, with a copy on GitHub as fallback. If both sources fail the peer does not start. On 2026-12-24 the list named two nodes on `peerchecker.com`, port 4003.

A fresh receiver stays on "Opening MinderLog" until it has the program block from a peer, then entries arrive. With a holder that had just loaded, that took 5 s to 22 s and delivered everything the holder held in memory.

With a longer history it did not finish. A newcomer with two live holders received 8 of 23 entries and stayed there for 4 minutes. Two long-lived peers that both held data joined and left each other within seconds, exchanged entry blocks, and did not update their lists until reloaded. After a reload each had the merged log. Details are in `verification-report.md`.

Between two open devices, even on a brand-new program, an entry added on one reached the other's page 45 s to 50 s later in one direction and several minutes later in the other. Catching up when a page opens is faster than staying up to date afterwards.

The library's event stream from worker to page does deliver on a page that has just loaded. On `37633555` the page re-read the whole log on every event, 13.6 KB each time, and pushed the full ops text to Elm whether or not anything had changed.

## Capacitor on the web

- `Dialog.prompt` calls `window.prompt(message, inputText)` (`node_modules/@capacitor/dialog/dist/esm/web.js:6-12`). Start from Scratch uses it for the passphrase.
- Preferences stores plain strings under `CapacitorStorage.<key>`, with no JSON (`node_modules/@capacitor/preferences/dist/esm/web.js:12-18`). Setting `CapacitorStorage.minder-alpha-passphrase` before load makes the app open the matching program without a prompt.

## Package manager

`@peerbit/log` is a transitive dependency. Under pnpm's default layout the app can import it only after it is listed in `package.json`.

## From source, not exercised

- `log.load({ reset: true, heads })` prunes heads with `opts.heads.map(x => x.hash)`, so it needs `Entry` objects. Hash strings would remove every head.

## Running this test with browser automation

- Build and serve: `pnpm run build`, then `python3 -m http.server 8899 --bind 127.0.0.1 --directory dist`. Only the static build was tested.
- Launch Chromium as a background process: `chromium --remote-debugging-port=9222 --user-data-dir=<new directory> about:blank`. A headed window starts on this Wayland session without `--no-sandbox`. It prints Vulkan and EGL errors at startup and works anyway. A launch inside a foreground shell call is killed when that call hits its timeout.
- To stop that Chromium, use a pattern that cannot match the shell running it, for example `pkill -f '[m]inder-chromium-profile'`. A plain `pkill -f '<profile path>'` kills the calling shell too. chrome-devtools-mcp reconnects after the browser is relaunched on the same port.
- After a rebuild, unregister the service worker and reload each test page, so it picks up the new `sw.js` instead of waiting for an update.
- A navigation to a URL that differs only by fragment does not reload, whether through `navigate_page` or `location.href`. Use `location.reload()`.
- firefox-devtools-mcp 0.10.7:
  - `window.prompt()` returns `null` after about 70 ms, and `accept_dialog` never sees a dialog. Seed the passphrase instead.
  - There is no `restart_firefox` tool. Unregister the SW and reload for a cold start.
  - `evaluate_script` times out after 5 s unless given a longer timeout.
  - The console list includes every open tab, so each SW line appears once per tab.
- chrome-devtools-mcp: the task input appears in snapshots as a `textbox` with no name. `new_page` returns the whole page list, so read the new page's id from the line marked `[selected]`. `isolatedContext` starts a page with fresh storage.
- chrome-devtools-mcp keeps pages active. It opens every page as its own window and calls `emulateFocusedPage(true)` on each page it operates on, so that page always reports `visible` and is never throttled. A background tab cannot be observed or produced through its page tools. To test one, keep that tab away from them: create it with `Target.createTarget` (`newWindow: false`) on the debugging port, hide it by activating another tab of the same window with `Target.activateTarget`, and read it with `Runtime.evaluate`. `Input.insertText` and `Input.dispatchKeyEvent` type into the hidden tab.
- chrome-devtools-mcp `list_console_messages` returns the oldest messages first. A filtered read of the first page never sees new lines. A large listing can also pass the client's 16 MiB limit for one message and drop the connection to the server, which closed the app tab when it came back. Do not list that console on a long-lived page.
- To watch the service worker over time, record its lines in the page. `www/index.ts` forwards them as `postMessage({ type: "sw-debug", msg, level })` on `navigator.serviceWorker`. On Chromium, pass the listener as the `initScript` of `navigate_page` so it is installed before the page's own scripts.
- firefox-devtools-mcp `list_console_messages` returns text unless `format` is `json`. `limit` counts from the start of the `sinceMs` window, so use a short window to see the latest lines.
