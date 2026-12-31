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

### Head hashes are saved after every append, and by a watch

Until 2026-12-30 `persistHeadHashes` ran only on `replication:change` and `replicator:join`. That is not enough. With another device already connected, neither event fires after a local append, so the saved head stayed where it was and the next cold start left out every entry added since. Reproduced: an entry appended with a peer connected was gone after a restart.

The worker now saves the head right after each append it handles, before it acknowledges the append. A one-second watch on each open program's entry count saves it again when the log grows for any other reason, such as an entry arriving from another device. A save is a no-op when the head has not changed, and an empty list is never written.

The write lands within a second of the append. The watch replaces the earlier delayed save on events and the thirty-second sweep.

The library also restores heads by itself on some starts: a freshly started worker opened the program with its heads already in place and the recovery did not run. Both roads work. Ours is the one that can be relied on.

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

### What counts as a cold start now

Unregistering the service worker and reloading the page used to be enough to get a fresh worker. It no longer is. Each keep-alive holds a pending `waitUntil`, so the worker stays alive across an unregister and a reload, and the "cold start" quietly runs on the old worker with its index intact. The sign of that is a full list with no `RECOVERED HEADS` line and no `Creating PeerbitCanonicalRuntime` line.

A real cold start on Chromium: stop the worker through the debugging protocol and wait until it is gone before reloading.

- The `ServiceWorker` domain is not available on the browser-level connection here; send `ServiceWorker.enable` and `ServiceWorker.stopWorker({ versionId })` on a page session. Call `ServiceWorker.disable` before `enable`, or the domain does not re-announce its versions. Find the version by its `targetId`, which matches the `service_worker` target of the page's browser context in `Target.getTargets`.
- Wait until that target has disappeared before the reload. A reload that lands while the worker is still stopping attaches the page to the dying worker, or to none; one such start took 78 s and another 115 s.
- Confirm the restart in the worker's lines: `SW: Creating PeerbitCanonicalRuntime...`, then `ACQUIRED ... CHANNELS COUNT NOW: 1`.
- The stop itself is intermittent. Retry until the target is gone.
- In Firefox there is no such access. Close every page of the origin and let the worker's lifetime run out: up to four minutes after the last keep-alive.

With a true restart the recovery ran each time on the un-upgraded packages and brought back one entry more than before the restart. A cold start takes 1 s to 4 s when the program opens quickly, and has taken up to 33 s when the open is slow (see "Opening a stored program can be slow").

### Opening a stored program can be slow

Opening a program the device already holds usually takes 0.1 s. During the 2026-12-30 session it sometimes took 7 s to 26 s, on both the un-upgraded and the upgraded packages, with the time spent inside `peer.open` before anything of ours runs. The wait is in the shared log's own startup, which talks to the network. It got more frequent as the session went on and dozens of test peers had been created from one address, so the relays are the likely cause. The list came back in every case. The page now says the Peerbit host is starting after 10 s.

On the upgraded packages, four true cold starts in a row took 3.5 s each, and the program open inside them 1.0 s to 1.3 s.

### A pending lifetime extension keeps a new worker from activating

The browser will not activate a service worker's successor while the active one holds a pending `waitUntil`, even if the successor called `skipWaiting()`. Measured on 2026-12-31 with a minimal worker on the same browser: with the old worker idle, a new version installed and activated at once; with the old worker holding a `waitUntil`, the new version installed and stayed waiting for good.

The keep-alive used to add a four-minute extension on every message, so while any page was open the active worker always had one pending. A new build's worker therefore installed and waited until every tab had been closed for four minutes. That is why every update check during this work left a worker in the waiting state.

Now only one extension is pending at a time: each keep-alive releases the previous one, and the worker still lives four minutes past its last keep-alive. When a page finds a new worker waiting, it posts `SKIP_WAITING` to that worker and `{ op: "__minder_handover" }` to the old one, which resolves the extension and stops extending. The new worker then activated within half a second, and the page reconnected under two seconds later.

Two details of the registration API that matter here. The page calls `registration.update()` on every load; `register()` alone checks for a new build at most once a day. And when the new worker reaches the "installed" state it has already left `registration.installing` for `registration.waiting`, so a listener must hold on to the worker object it was given at `updatefound`, not read the slot again.

### A page must notice when its worker is gone

A page only checked for a silent worker on returning to the foreground. A page that stayed open never noticed that the browser had given it a different worker, which is what an update does, or stopped the old one. Its channel went quiet: the list stayed as it was, the keep-alive kept the new worker alive with no runtime in it, and nothing was served to other devices. A newcomer then found nobody holding the program.

The page now reconnects on `controllerchange`, and every fifteen seconds asks its worker whether the log holds a hash (`proxy.log.has`), which only succeeds while its own channel and the program are alive. After a worker was stopped under an open page this recovered it in 20 s on the upgraded packages.

The startup needed the same care. Opening a stored program never returns if the channel dies under it, so the call is bounded at 45 s, ends at once when the worker is replaced, and is tried again on a fresh connection. A profile created with Start from Scratch never set the page's program address, so no reconnect could reopen it; the address is now set where every open flow ends.

Calls through the proxy that look free are not all alike. `proxy.log.length` is a getter that returns a number cached in the page. `proxy.log.getHeads()` returns an iterator, not a promise. `proxy.log.has(hash)` and `proxy.log.toArray()` are requests to the worker.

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

### A holder whose worker has run for a while may be unreachable

On 2026-12-30 six newcomers in a row could not open a share URL while a holder was online: for the whole 60 s neither peer ever saw the other. The same newcomer succeeded against the same holder, same program and same relays, right after the holder's worker was restarted: program block at 22 s, connected at 29 s, 52 entries at 36 s. It did not depend on the program (a fresh program on the same holder failed the same way) or on how long the holder had been up (30 s made no difference). What differed was the age of the worker: about half an hour against a few seconds.

A browser peer can only be reached through a relay reservation. `peer.getMultiaddrs()` lists its own addresses, and a reservation shows as a `p2p-circuit` address. The restarted worker reported four. The old worker's addresses were not read, so lost reservations are the suspected cause, not a proven one. Dozens of test peers were created from one address during that session, which is the kind of thing a relay limits. The page's debug request reports `addrs`, `circuit` and `connections` so this can be checked: a page posts `{ op: "__minder_debug" }` to its worker and reads the `DEBUG peer=...` line in the console mirror.

### The page appends through a custom channel message

The adapter sends each append as `[0xff, 0x01, ...payload]` (`www/minder-log-client-adapter.ts`). The SW appends it and broadcasts `[0xff, 0x02, ...payload]` to every open channel (`www/minder-log-host-module.ts`). On `master` nothing acknowledges an append back to its sender, which is why a dropped one cannot be detected.

On `fix/peerbit-append-ack-reconnect` the sender's own broadcast is the acknowledgement, the worker answers a failed append with `[0xff, 0x04, ...message]`, and the adapter rejects an append that hears neither within `APPEND_ACK_TIMEOUT_MS` (5 s). Ops the page could not place are saved in Preferences under `minder-pending-ops` as `{ address, ops }`. Before a resend the log is read once, but only on a channel that is known to be fresh: on a dead channel that read is an RPC to the dead worker and hangs for the transport's 30 s timeout.

### Program address and passphrase

The program id is `sha256("minder:" + passphrase)` (`www/index.ts:93-96`, used at `:249` and `:272`), and the address is a 49-character base58 string. Two devices with the same passphrase open the same program.

### Sync between peers

Peers find each other through relay nodes listed at `https://bootstrap.peerbit.org/bootstrap-5.env`, with a copy on GitHub as fallback. If both sources fail the peer does not start. On 2026-12-24 the list named two nodes on `peerchecker.com`, port 4003.

A fresh receiver stays on "Opening MinderLog" until it has the program block from a peer, then entries arrive. Fetching the program block through the public relays has taken 5 s, 12 s, 22 s, about 31 s and once more than 30 s with the holder online. A real share was therefore reported as not found at 30 s, and the bound is now 60 s with a "still looking" message from 10 s.

**Every device must hold the whole log.** The program used to be opened with `replicate: true`, which makes a peer an adaptive replicator that takes only the share of the log the rebalancer hands it. A newcomer then received part of the history: 8 of 23 entries, and 3 blocks in 76 s on a 25-entry program. Each device now opens the program with a fixed range from 0 to the domain's maximum (`offset: 0, normalized: false, factor: MAX_U64`). Do not use `factor: "all"` for this: in `@peerbit/shared-log` 13.2.15 and 16.0.50 the range code denormalizes the factor before it tests for `"all"`, which gives `NaN`, and the 64-bit conversion throws. With the whole-log range a newcomer received all 52 entries of a program within 7 s of connecting to the holder.

**An entry reaches another open device in a second or two.** Measured on fresh pairs and triples of devices, in both directions, and after a 90 s pause: 0.5 s to 3.5 s from the append to the entry appearing on the other page, and the receiving worker's log grew about a second after the append. Earlier measurements of 45 s to several minutes were wrong about the cause: they read the page, not the worker. The worker had the entry and the page was never told. See "Live updates" below.

The library's event stream from worker to page does deliver on a page that has just loaded, but the events it forwards, `replicator:*` and `replication:change`, do not reliably follow an entry that arrived from another device. This version of the shared log has no `join` or `append` event at all.

## Live updates

### The page is told by a one-second watch in the worker

The worker watches the entry count of each open program once a second. When it moves, it saves the head and sends a `0xff 0x05` notice to every page channel attached to that program; the page's adapter turns it into a `change` event and re-reads the log. The count is a property read, so the watch costs nothing between changes.

This is what makes the list update live. Before it, the page depended on events the proxy forwards, and those do not reliably follow an entry from another device: one device's worker held all three entries while its page showed two.

- An entry appended on one open device appears on another open device in 0.5 s to 3.5 s, in both directions, between two Chromium devices, between three, after a pause, and between Chromium and Firefox.
- Two tabs of one profile share one worker. An append in one shows in the other through the `0xff 0x02` broadcast, in about 2.7 s, most of which is the append itself.
- Elm paints on animation frames, which do not run in a hidden tab. The model is up to date and the list appears when the tab is visible again. Returning to the foreground also reconnects a quiet channel and re-reads the log.
- The page pushes the log to Elm only when it differs from what it last sent.

### A page that has gone away must release its program

A page that reloads or closes cannot tell the worker; its port just stops. Nothing closed the channel, so the program's reference count only grew: ten on a worker that had been up for half a day. A program with no page using it never closed, and every append was broadcast to every dead channel.

The host had the mechanism all along. `new CanonicalHost(runtime, { idleTimeoutMs })` closes a control connection idle for that long, which runs the channels' close handlers, and those release the program. The worker sets it to two minutes: a browser may wake a hidden tab's timers only once a minute, so a shorter time could reap a live page in the background. The page keeps its connection active with the client's own ping, `client.startKeepAlive({ intervalMs: 20_000, closeOnFail: false })`, which the app had never started. The app's worker keep-alive does not travel over that port and does not count.

Measured: three reloads took the reference count from 1 to 4; two minutes later it was back to 1 with three releases logged, and the live page's next append went through.

## Upgrading the Peerbit packages

`upgrade/peerbit` (931cd126) moves from `peerbit` 5.3.12 to 5.4.16, `@peerbit/shared-log` 13.2.15 to 16.0.50, `@peerbit/log` 6.2.10 to 6.2.47, `@peerbit/program` 6.0.40 to 6.0.73 and the canonical packages to `canonical-client` 1.1.76, `canonical-host` 1.0.96, `shared-log-proxy` 2.0.135. No application source changed for three majors of the shared log. The same three workarounds still apply, because the new version behaves the same way: there is still no `join` event, `factor: "all"` still turns into `NaN`, and `replicate: true` still means an adaptive role. The host's `idleTimeoutMs` and the client's `startKeepAlive` exist in both versions.

Two changes were needed for the worker to start at all.

- **Dynamic `import()` in a service worker.** From 5.4.16, `peerbit` creates its indexer with `await import("@peerbit/indexer-sqlite3")`, and browsers forbid dynamic import in a service worker: the page ended on "connectServiceWorker failed: import() is disallowed on ServiceWorkerGlobalScope" and ran without Peerbit. The worker build now sets `inlineDynamicImports` in `vite.config.ts`, inside the PWA plugin's `buildPlugins` hook so that only `sw.js` is affected and the page build keeps its code splitting. The computed imports for optional wasm modules remain, each in a fallback path.
- **The default indexer cannot start in a worker.** `@peerbit/indexer-sqlite3` 3.0.26 loads its Emscripten glue with a computed dynamic import outside any try/catch. Before that version it failed to install its OPFS layer here and fell back to memory anyway, so nothing is lost by using the plain in-memory index: the worker passes `indexer: () => createSimpleIndexer()` from `@peerbit/indexer-simple`, and the host module rebuilds the index from IndexedDB after a restart.

A true cold start of a 70-entry program took 3.5 s on the upgraded packages, against 1 s to 33 s on the old ones during the same session. After `pnpm install` run `pnpm run copy-peerbit-assets` and rebuild, so the wasm and worker assets match the new code.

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
- After a rebuild, unregister the service worker, clear the caches and reload each test page, so it picks up the new `sw.js` instead of waiting for an update. That gets the new build running; it is not a cold start (see "What counts as a cold start now").
- A test harness that opens windows must close them itself, also when a script crashes, and must never close a page it only attached to. Track every page it opened and close them on exit.
- Close every app tab before a test that attaches to "the" app page. A tab left over from an earlier script matches first, and the test then runs on an old build.
- A page that answers no debugging command at all is blocked, almost always by a modal dialog. This page's global error handler calls `alert()` for any uncaught error. Attach with a timeout so a script fails fast instead of hanging, and never let an error escape a handler on this page. A blocked page can be closed through `Target.closeTarget`, which does not need the page's main thread. On `upgrade/peerbit` (9c78939f) the handler logs the error and shows a toast instead, so a page no longer blocks this way.
- A minimal service worker under `dist/` is a quick way to tell the browser's behaviour from the app's. The build empties `dist/`, so recreate it each time, and give a changed worker file a later modification time than the one it replaces, or the server answers "not modified" and nothing installs.
- A navigation to a URL that differs only by fragment does not reload, whether through `navigate_page` or `location.href`. Use `location.reload()`.
- firefox-devtools-mcp 0.10.7:
  - `window.prompt()` returns `null` after about 70 ms, and `accept_dialog` never sees a dialog. Seed the passphrase instead.
  - There is no `restart_firefox` tool, and the debugging protocol is not available. A fresh session starts with an empty profile, so restarting Firefox loses the data. For a cold start, close every page of the origin and let the worker's lifetime run out, four minutes at most after the last keep-alive, then reopen. Confirm it with `SW: Creating PeerbitCanonicalRuntime...` in the console.
  - `evaluate_script` times out after 5 s unless given a longer timeout.
  - The console list includes every open tab, so each SW line appears once per tab.
- chrome-devtools-mcp: the task input appears in snapshots as a `textbox` with no name. `new_page` returns the whole page list, so read the new page's id from the line marked `[selected]`. `isolatedContext` starts a page with fresh storage.
- chrome-devtools-mcp keeps pages active. It opens every page as its own window and calls `emulateFocusedPage(true)` on each page it operates on, so that page always reports `visible` and is never throttled. A background tab cannot be observed or produced through its page tools. To test one, keep that tab away from them: create it with `Target.createTarget` (`newWindow: false`) on the debugging port, hide it by activating another tab of the same window with `Target.activateTarget`, and read it with `Runtime.evaluate`. `Input.insertText` and `Input.dispatchKeyEvent` type into the hidden tab.
- chrome-devtools-mcp `list_console_messages` returns the oldest messages first. A filtered read of the first page never sees new lines. A large listing can also pass the client's 16 MiB limit for one message and drop the connection to the server, which closed the app tab when it came back. Do not list that console on a long-lived page.
- To watch the service worker over time, record its lines in the page. `www/index.ts` forwards them as `postMessage({ type: "sw-debug", msg, level })` on `navigator.serviceWorker`. On Chromium, pass the listener as the `initScript` of `navigate_page` so it is installed before the page's own scripts.
- firefox-devtools-mcp `list_console_messages` returns text unless `format` is `json`. `limit` counts from the start of the `sinceMs` window, so use a short window to see the latest lines.
