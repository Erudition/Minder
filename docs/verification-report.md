# Verification report: Peerbit persistence and URL sharing

Run on 2026-12-24 against `master` at `a4a3d6a3`. The app was built with `pnpm run build` and served as static files from `dist/` on `127.0.0.1:8899`. Two browsers ran on one machine: Firefox 149 headless (firefox-devtools-mcp) and Chromium 141 in a headed window with a fresh profile (chrome-devtools-mcp).

This report replaces the earlier version of this file and the "Bug A" and "Bug B" sections of `peerbit-canonical.md`. Those described tests that were never run.

Service worker console lines reach the page as `[SW:log]`, `[SW:warn]` and `[SW:error]`. Every result below comes from the page console plus direct reads of IndexedDB.

## Results

| # | Scenario | Result |
|---|---|---|
| 1 | Add an entry while the SW is live | Appended, broadcast back, head hash saved. |
| 2 | Cold start after adding an entry (unregister SW, reload) | Entry gone. Recovery fails. |
| 3 | Add an entry about 45 s after the SW's last activity | Shown in the page, never appended. Firefox and Chromium. |
| 4 | Fresh browser opens `?program=<addr>`, holder online | Entry arrives. Both directions. |
| 5 | Fresh browser opens `?program=<addr>`, nobody serving it | "Opening MinderLog" for at least 103 s, no error. |
| 6 | Fresh browser opens `?program=` with a malformed address | Same as 5. |
| 7 | Browser with a stored profile opens `?program=<addr>` | Opens its own stored program and ignores the URL. |
| 8 | No stored address, no URL parameter | "No profile found" screen with a Start from Scratch button. |

## Defects

### 1. Recovery reads the wrong store

After a cold start the holder reopens its program and shows an empty list:

```
[SW:log] ACQUIRE: reuse-open RESOLVED for zb2rhnjHVS9ptgKVFXfEzNWrHXv457uYXf7NgDhH7yXoLdSX9
[SW:error] recoverHeadHashes: failed to resolve block zb2rhaJqYZNiuCUdJPazccU4XTghCkaW5aVziZsfM23KxfjEj Error: Failed to resolve block: zb2rhaJqYZNiuCUdJPazccU4XTghCkaW5aVziZsfM23KxfjEj
RELOAD: PROXY LOG TOARRAY LENGTH: 0
```

The entry was on disk the whole time. IndexedDB after two appended entries:

| Database | Records | Content |
|---|---|---|
| `level-js-minder-peerbit-blocks` | 1 | the program block, 71 bytes |
| `level-js-minder-peerbit-cache` | 2 | one entry each, 438 bytes |
| `level-js-minder-peerbit-heads` | 1 | latest head hash as JSON |

The cache keys end in the entry hash: `!4CAgVUvWgTg0JpUCGBfoOuEFmJYPKNX29DqiWGZxJBc=!!blocks!zb2rhaJqYZNiuCUdJPazccU4XTghCkaW5aVziZsfM23KxfjEj`.

`recoverHeadHashes` resolves the hash through `peer.services.blocks` (`www/minder-log-host-module.ts:52-56`). That is the `minder-peerbit-blocks` store (`www/sw.ts:54`, `peerbit/dist/src/peer.js:336-337`), which only receives the program block written by `program.save()`. Log entries go through `peer.storage`, the `minder-peerbit-cache` store (`www/sw.ts:53`, `peer.js:141`).

A fix should resolve entries from the log's own storage. I did not confirm which object holds the `!!blocks!` sublevel; the base log's `_storage` is the likely one.

### 2. A failed recovery erases the saved head hash

`acquireProgram` calls `persistHeadHashes` right after `recoverHeadHashes` (`www/minder-log-host-module.ts:148-149`). When recovery fails the current heads are empty, so the saved hash is replaced with `[]`:

```
[SW:error] recoverHeadHashes: failed to resolve block zb2rhaNJNyFc76LJHNhCtJCWQcwpX66s5T3sFuSAJBryoeHQi ...
[SW:log] PERSISTED HEADS for zb2rhnjHVS9ptgKVFXfEzNWrHXv457uYXf7NgDhH7yXoLdSX9: 0 heads
```

The heads store then reads `[]`. The entry block stays in the cache store with nothing pointing at it. The persist should be skipped when heads are empty and recovery did not restore anything.

### 3. Entries added after the SW idles out are dropped

The browser terminates the service worker after a period without activity. The page keeps its message port, and `postMessage` succeeds, but nothing receives.

Same page, same channel, Firefox:

- Append within a second of load: `SW RECEIVED 0xff 0x01 APPEND OP FROM CLIENT!`, then `PERSISTED HEADS ... 1 heads`.
- Wait 40 s, append again: the page prints `REPLICATOR OUT RECEIVED` and `APPEND TARGET IS`, the entry appears in the UI, and `cache` and `heads` are unchanged.

Chromium behaves the same when the append comes 46 s after the SW's last activity.

That the SW had been restarted is visible on the next connect, which logs `SW: Creating PeerbitCanonicalRuntime...` again. That line runs once per SW instance (`www/sw.ts:72-74`).

The SW was alive at 12 s (a diagnostic timer fired) and gone by about 45 s. I did not measure the exact timeout.

### 4. A stored profile ignores `?program=`

```ts
const urlProgramAddress = new URLSearchParams(window.location.search).get('program');
if (!storedProgramAddress && urlProgramAddress) { ... programAddressFromUrl = true; }
```

(`www/index.ts:146-151`.) A Firefox profile that already had program #1 opened `?program=<#2>` and logged `storedProgramAddress is: <#1>` and `Opening stored address: <#1>`. It rendered an empty list, because of defect 1, with no wait and no error. After the stored address was removed the same URL worked.

### 5. A share URL with the holder offline never errors

`peer.open(storedProgramAddress)` at `www/index.ts:262` passes no options. The client's `loadProgram` sends a timeout only when the caller gives one (`@peerbit/canonical-client/dist/src/client.js:569-570`), so the host runs `blocks.get(address, { remote: { timeout: undefined } })` (`@peerbit/canonical-host/dist/src/index.js:176-178`) and waits.

Two fresh isolated Chromium contexts, one with a valid address nobody served and one with `zb2rhfakefakefakefakefakefakefakefakefakefakefake`, both sat on "Opening MinderLog" for 103 s. The last console line in each was `RELOAD DEBUG: Opening stored address: ...`. The 20 s wait at `www/index.ts:311` starts only after the open resolves, so it never ran.

With the holder online the same step took about 22 s once (Firefox receiving from Chromium) and under a few seconds another time.

## What this changes from earlier notes

- Cross-browser sync works on this build. The August note about endless churn with no data arriving did not reproduce. In those sessions the holder's SW had restarted and lost its index, so it had no entry to send. That is an inference from the old logs, not something re-run.
- Only the program block is in the blocks store. The earlier statement that "blocks persist in `minder-peerbit-blocks`" came from `reuse-open RESOLVED`, which shows the program block was found and nothing more.
- The client-side 20 s wait cannot help when the holder is offline.
- The claims that headless Firefox could not load the app and that Chromium was unstable were wrong. Both came from how the test was run. See `peerbit-learnings.md`.

## Not tested

- A real browser restart. The cold start was simulated by unregistering the SW and reloading.
- The exact idle timeout that ends the SW.
- RPC calls such as `toArray` after the SW is gone.
- The case where the open succeeds, no entry arrives, and the 20 s wait expires. The receiver stores the shared address before that wait (`www/index.ts:297`), so a later load without the parameter would open it with no wait. Read from the code, not observed.
- More than one entry per program, and machines on different networks.

## Proposed fixes

None of these are applied.

1. In `recoverHeadHashes`, resolve entries from the log's storage.
2. Do not overwrite saved heads with an empty list.
3. Bound `peer.open(address)` for share URLs with a timeout, show "Could not open shared program" when it expires, and reject malformed addresses before opening.
4. Let `?program=` take precedence over the stored address, or ask which one to open, and apply the empty-data check to any supplied address.
5. Keep the SW alive while a page holds a channel, or detect the dead channel and tell the user.
