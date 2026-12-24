# Peerbit in the service worker: what is unintuitive

Measured on `a4a3d6a3` in Firefox 149 and Chromium 141. Each item cites the code or the log line it came from. Items taken from reading source and not exercised are marked.

## Storage

### Log entries are in the "cache" store, not the "blocks" store

`www/sw.ts:52-55` injects three IndexedDB stores. `storeFactory` becomes `minder-peerbit-cache`, which is `peer.storage` (`node_modules/peerbit/dist/src/peer.js:141`). `blocksStoreFactory` becomes `minder-peerbit-blocks`, which is `peer.services.blocks` (`peer.js:336-337`).

The program block is written to the blocks store by `program.save()`. Appended entries are written to the cache store under string keys of the form `<prefix>!!blocks!<entry hash>`. A one-line entry is a 438-byte value.

`reuse-open RESOLVED` after a restart therefore says nothing about entries. Check `level-js-minder-peerbit-cache`.

### The entry index does not survive a cold start

The SW logs this on every start:

```
Ignoring inability to install OPFS sqlite3_vfs: Cannot install OPFS: Missing SharedArrayBuffer and/or Atomics. The server must emit the COOP/COEP response headers to enable those.
```

Without those headers the index starts empty and `toArray()` returns 0 until something reloads it. The static test server sends no such headers, and GitHub Pages cannot be configured to send them.

### Head hashes are saved on local appends

`persistHeadHashes` runs on `replication:change` and `replicator:join`, and a local append fires `replication:change`. The write lands a few seconds after the append. At 1.5 s the heads store still held the old value. By 8 s it held the new hash.

## Service worker lifetime

### The SW stops when idle, and the page's channel dies with it

The Peerbit node, the open programs and the log index all live in the SW. It was alive at 12 s after its last activity and gone by about 45 s, in both browsers. The page's `postMessage` still succeeds, so later appends vanish without an error.

When testing, keep holder and receiver actions in one script. The delay between two tool calls is longer than the idle timeout.

### Frames for a closed channel are dropped without a log

`CanonicalConnection.onMessage` returns when a frame's channel is missing or closed (`node_modules/@peerbit/canonical-transport/dist/src/index.js:191-194`).

## Program opening and sharing

### `peer.open(address)` from the page has no timeout by default

`loadProgram` forwards `timeoutMs` only if the caller set it (`node_modules/@peerbit/canonical-client/dist/src/client.js:569-570`). The host's own 10 s reuse timeout in `acquireProgram` applies afterwards and cannot help.

### `?program=` is used only when no address is stored

`www/index.ts:146-151`.

### The page appends through a custom channel message

The adapter sends each append as `[0xff, 0x01, ...payload]` (`www/minder-log-client-adapter.ts:80-86`). The SW appends it and broadcasts `[0xff, 0x02, ...payload]` to every open channel (`www/minder-log-host-module.ts:279-304`).

### Program address and passphrase

The program id is `sha256("minder:" + passphrase)` (`www/index.ts:93-96`, used at `:249` and `:272`), and the address is a 49-character base58 string. Two devices with the same passphrase open the same program.

### Sync when both sides are live

A receiver stays on "Opening MinderLog" until it has the program block from a peer: about 22 s in one run, under a few seconds in another. The entry then arrived within the first poll, in each direction.

## Capacitor on the web

- `Dialog.prompt` calls `window.prompt(message, inputText)` (`node_modules/@capacitor/dialog/dist/esm/web.js:6-12`). Start from Scratch uses it for the passphrase.
- Preferences stores plain strings under `CapacitorStorage.<key>`, with no JSON (`node_modules/@capacitor/preferences/dist/esm/web.js:12-18`). Setting `CapacitorStorage.minder-alpha-passphrase` before load makes the app open the matching program without a prompt.

## Package manager

`@peerbit/log` is a transitive dependency. Under pnpm's default layout the app can import it only after it is listed in `package.json`.

## From source, not exercised

- `log.load({ reset: true, heads })` prunes heads with `opts.heads.map(x => x.hash)`, so it needs `Entry` objects. Hash strings would remove every head.
- `Entry.fromMultihash(store, hash, options)` calls `store.get(hash, options)`.

## Running this test with browser automation

- Build and serve: `pnpm run build`, then `python3 -m http.server 8899 --bind 127.0.0.1 --directory dist`. Only the static build was tested.
- Launch Chromium as a background process: `chromium --remote-debugging-port=9222 --user-data-dir=<new directory> about:blank`. A headed window starts on this Wayland session without `--no-sandbox`. A launch inside a foreground shell call is killed when that call hits its timeout.
- firefox-devtools-mcp 0.10.7:
  - `window.prompt()` returns `null` after about 70 ms, and `accept_dialog` never sees a dialog. Seed the passphrase instead.
  - There is no `restart_firefox` tool. Unregister the SW and reload for a cold start.
  - `navigate_page` to a URL that differs only by fragment does not reload.
  - `evaluate_script` times out after 5 s unless given a longer timeout.
  - The console list includes every open tab, so each SW line appears once per tab.
- chrome-devtools-mcp: the task input appears in snapshots as a `textbox` with no name. `new_page` returns the page list. `isolatedContext` starts a page with fresh storage.
