# Peerbit Canonical SW-Host: Architecture, Data-Integrity Bug, and Fix

> Technical record of how Minder's Peerbit persistence actually works, the silent
> data-clobbering bug found in it, and the fix that landed. Covers the canonical
> client/host/module/adapter model, the mode protocol, error propagation, and the
> environment quirks discovered along the way.

---

## TL;DR

The app previously **silently created a fresh, empty MinderLog program and clobbered
persisted data** whenever a stored/shared program address failed to load. The cause:
the SW host module had an auto-create fallback that made `peer.open()` *succeed*
instead of failing, so the client's error screen never triggered.

**Fixed** by giving the channel payload a mode: **reuse-only** (default, fails loudly)
vs **create-allowed** (explicit fresh-profile flows only). Reuse failures now throw and
surface as an error screen with a "Start from Scratch" button.

---

## Architecture

### The model: page ↔ SW host via canonical channels

Minder runs Peerbit's canonical model with the **Service Worker as the host**:

```
┌────────────────────────── Page ──────────────────────────┐
│ PeerbitCanonicalClient                                   │
│   minderLogAdapter (www/minder-log-client-adapter.ts)    │
│   openPort("minder-log", payload) ───────────────┐       │
└──────────────────────────────────────────────────┼───────┘
                                                   ▼
┌────────────────────────── SW Host ─────────────────────────┐
│ CanonicalHost                                            │
│   minderLogModule (www/minder-log-host-module.ts)         │
│     acquireProgram → real MinderLog program               │
│     exposes its SharedLog via SharedLogService RPC        │
└────────────────────────────────────────────────────────────┘
```

- **Client adapter** (`minder-log-client-adapter.ts`): translates "open this MinderLog"
  into opening a canonical channel named `"minder-log"`, carrying the program id
  (32 bytes) as the payload. Builds a `SharedLogProxy` over the channel.
- **Host module** (`minder-log-host-module.ts`): handles `"minder-log"` channels.
  Opens (or reuses) the real `MinderLog` program, binds its `SharedLog` to the channel
  via `createSharedLogService`/`bindService`, and broadcasts append ops back to all
  open channels for that program.
- **Program refcounting**: `openPrograms` map (keyed by address) tracks live program
  instances + channel sets so concurrent tabs share one program and it only closes
  when the last channel drops.

### Two open flows

1. `peer.open(addressString)` — canonical load path:
   `loadProgram` on host → `blocks.get(address)` → returns stored payload → client
   deserializes → adapter → `openPort("minder-log", idBytes)` → host `acquireProgram`.
2. `peer.open(new MinderLog({ id }))` — skips `loadProgram`, goes straight to the
   adapter → `openPort(...)` → host `acquireProgram`.

Both end at `acquireProgram`; only flow 1 reads the blockstore first.

### Error propagation (verified by reading source)

```
host module open throws
  → canonical-host index.js ~263 catch
  → sendResponse({ id, ok: false, error: String(e) })
  → canonical-client client.js:664-665: entry.reject(new Error(message.error ?? "Unknown error"))
  → openPort rejects
  → peer.open rejects
  → www/index.ts:280-289 catch → showLoadError(...)
```

---

## The Bug

### Symptom

App receives a program address (from URL `?program=...` or `localStorage`) — an address
that *implies prior data exists* — and the load fails for whatever reason (block never
saved, storage cleared, network). Old behavior: the host **silently created a fresh,
empty MinderLog**, saved it, and the client stored the *new* address. The old profile
data was effectively orphaned/clobbered. No error ever appeared.

### Root cause

`acquireProgram` had a fallback:

```ts
try {
  program = await peer.open(addressKey, { existing: "reuse", ... });
} catch (e) {
  // OLD: always fall through and create fresh
  program = await peer.open(new MinderLog({ id }), ...);
  await program.save();
}
```

The fallback made `peer.open()` **succeed**, so the client's catch block at
`www/index.ts:280-289` was never reached. Silent success, no error screen. The stealth
was the problem, not the error itself.

### Why it only creates when it shouldn't

The only time a *fresh* program should be created is an explicit "Start from Scratch"
(or equivalent fresh-profile) flow. A stored/shared address must never auto-create.

---

## The Fix: mode protocol

### Channel payload now encodes intent

- **32-byte payload** (`idBytes` only) → **reuse-only**. If the program can't be
  loaded, the host **throws** — the error propagates to the client error screen.
- **33-byte payload** (`[0x01, ...idBytes]`) → **create-allowed**. Reuse is tried
  first; a fresh program is created **only if reuse fails**. Used exclusively by the
  explicit fresh-profile flows.

### Files changed

**`www/minder-log-host-module.ts`**
- `acquireProgram(ctx, address, port, id, mode)` — new `mode: "reuse" | "create"` param.
- `mode === "reuse"` failure → throws:
  `"MinderLog program not found or could not be loaded at address ${addressKey}. Start from Scratch to create a new profile."`
- `mode === "create"` failure → original fallback (`peer.open(new MinderLog({ id }))` + `save()`).
- Module `open` parses payload: 33-byte `[0x01, ...]` → create; 32-byte → reuse; anything
  else → throw.

**`www/minder-log-client-adapter.ts`**
- `openMinderLog({ ..., create?: boolean })`.
- `payload = create ? new Uint8Array([0x01, ...idBytes]) : idBytes`.
- Adapter `open` handler: `create: options?.create === true`.

**`www/index.ts`**
- Both fresh-profile call sites pass `{ create: true }`:
  - `startFromScratch()` (explicit Start from Scratch)
  - passphrase-derived open (`peer.open(new MinderLog({ id: programId }), { create: true })`)
- Typed as `CanonicalOpenOptions<MinderLog> & { create?: boolean }` — **not `as any`**.
- `www/index.ts:280-289` catch already existed and renders the not-found screen with a
  "Start from Scratch" button; the fix makes it reachable.

---

## Verification

### Build gates

| Gate | Result |
|---|---|
| `tsc -p tsconfig.sw.json` | clean |
| `tsc -p tsconfig.peerbit-host.json` (covers minder-log.ts, host-module, adapter) | clean |
| `vite build` | exit 0 (dist regenerated, fix present in `dist/sw.js`) |

### Live repro (localhost:8899, python3 static server serving `dist/`)

| Scenario | Result |
|---|---|
| Stored address + no data in blockstore | ✅ Error screen "Could not load your profile"; no fresh create; stored address unchanged; block count stays 0 |
| Corrupted block (exists but unopenable — the old clobber trigger) | ✅ Error screen; address unchanged; no new block written (count stays 1, entry still the corrupted bytes) |
| Explicit create (passphrase flow, `create: true`) | ✅ Fresh program created, block stored, address saved |
| Valid stored address reload (reuse path) | ✅ Existing program opens, Elm app starts |

---

## Peerbit version pins (pnpm virtual store)

| Package | Version |
|---|---|
| `@peerbit/canonical-client` | 1.1.43 |
| `@peerbit/canonical-host` | 1.0.53 (react-native@0.86.0 peer) |
| `@peerbit/blocks` | 4.2.7 |
| `@peerbit/program` | 6.0.40 |
| `@peerbit/shared-log` | 13.2.15 |

---

## Type-safety learnings

- `peer.open` signature (canonical-client):
  `open<S extends Program<any>>(storeOrAddress: S | Address, openOptions?: CanonicalOpenOptions<S>)`.
- `CanonicalOpenOptions<S> = Omit<OpenOptions<S>, "parent"> & { parent?: unknown }`
  (auto.d.ts). Custom adapter options like `create` are **not** part of it, so pass a
  typed intersection assertion:
  `{ create: true } as CanonicalOpenOptions<MinderLog> & { create?: boolean }`.
- Adapter `open` context (auto.d.ts): `{ program: S; options: OpenOptions<S>; peer: ProgramClient; client: CanonicalClient }` — custom flags ride through `options`.

---

## Environment quirks (Guix workstation)

### Dev server (vite dev) is broken; production build is fine

- `pnpm run start` (vite dev) fails pre-bundling:
  `Failed to resolve import "@peerbit/shared-log-rust"`.
- `@peerbit/shared-log-rust` is an **optional peer dep** of `@peerbit/shared-log` and
  is **not installed**. In shared-log source the import is `/* @vite-ignore */` +
  try/catch-guarded with a TypeScript fallback, so production (rollup) is fine. Vite's
  dev-mode esbuild pre-bundling chokes on it.
- `vite.config.ts` already lists it under `optimizeDeps.exclude`; the failure comes from
  a pre-bundled chunk, so exclude alone doesn't help.
- **Workarounds**: `pnpm add @peerbit/shared-log-rust@0.1.3` (match peer range), or
  add a `resolve.alias` stub. Do **not** rely on `vite dev` until fixed.

### elm binary wrapper is broken globally

- `/home/adroit/.local/bin/elm` is a broken pnpm-global wrapper (points to a missing
  `share/pnpm/global/5/...` path).
- The project-local `node_modules/.bin/elm` works (0.19.1).
- **Build with**: `PATH="/home/adroit/Projects/Minder/node_modules/.bin:$PATH" pnpm run build`
  (or the full `build-ci`).

### Serving for live testing

- `localhost:8899` is a `python3 -m http.server` serving `dist/` (already running).
  Rebuild `dist` via `vite build`, then just reload the page.
- "Update on reload" (DevTools → Application → Service Workers) works on
  `http://localhost:8899` and the GitHub Pages origin.

### IndexedDB storage layout

- IDBs: `level-js-minder-peerbit-blocks`, `-cache`, `-keychain` (same-origin, one object
  store each).
- **All keys are byte-keyed (ArrayBuffer)**, normalized via `www/minder-idb-store.ts`
  (base58). This is why earlier "local vs localStore" wiring theories were dead ends —
  `@peerbit/blocks` `libp2p.js:74` confirms `localStore` **is** consumed as `local`.
- Test data is disposable (user-confirmed); tabs were throwaway. Clearing an IDB via
  DevTools/`indexedDB.deleteDatabase` is the reset path.
- Measured 2026-12-24: `minder-peerbit-cache` holds the appended entries, under string
  keys ending in `!!blocks!<hash>`. `minder-peerbit-blocks` holds only the program
  block. `minder-peerbit-heads` holds saved head hashes. See "Peerbit details" below.

---

## Remaining / known issues

- **Dev server**: `@peerbit/shared-log-rust` pre-bundling blocker (see above).
- **Byte-keyed IDB writes** (minder-idb-store.ts writing byte keys directly) are a
  separate concern from the clobber bug; the canonical adapter/host now routes through
  the proper channel protocol.
- The full-session SW update on the **GitHub Pages** origin picks up the fix once the
  rebuilt `dist/` is deployed there.

---

## Cold start: the log index is not persisted

The service worker cannot install the OPFS sqlite VFS and logs this on every start:

```
Ignoring inability to install OPFS sqlite3_vfs: Cannot install OPFS: Missing SharedArrayBuffer and/or Atomics. The server must emit the COOP/COEP response headers to enable those.
```

The entry index therefore starts empty after a cold start, whether from a browser restart or from the browser stopping an idle SW. The program block, the appended entries and the saved head hashes are still in IndexedDB.

`www/minder-log-host-module.ts` saves head hashes to `minder-peerbit-heads` on every `replication:change`, which a local append fires. `recoverHeadHashes` then tries to rebuild the index on the next open. It resolves each hash through `peer.services.blocks` (`:52-56`), the `minder-peerbit-blocks` store, which only holds the program block. Entries are written by `peer.storage` to `minder-peerbit-cache`, under keys ending in `!!blocks!<hash>`. The lookup fails, and the `persistHeadHashes` call that follows (`:148-149`) overwrites the saved hash with `[]`.

A task added before a cold start is gone afterwards on `master`. Measured on 2026-12-24; see `verification-report.md`, defects 1 and 2.

`fix/peerbit-cold-start-recovery` changes both points. `recoverHeadHashes` reads each entry from the log's own storage, and `persistHeadHashes` leaves the saved hashes alone while the index is empty. On that branch, entries survived a simulated cold start in both browsers and a real Chromium restart.

## URL sharing with `?program=`

- The URL parameter is used only when no address is stored (`www/index.ts:146-151`). A browser that already has a profile ignores it and opens its own program.
- With the holder online, a fresh browser receives the program and its entries. Measured in both directions between Firefox and Chromium.
- With nobody serving the address, `peer.open(storedProgramAddress)` (`:262`) never resolves, because it is given no timeout. The page stays on "Opening MinderLog" with no error. The 20 s wait at `:311` starts only after the open resolves.
- A share URL opens in reuse-only mode. The adapter sends the 32-byte payload (`www/minder-log-client-adapter.ts:36`), and the host throws instead of creating a program when reuse fails.
- `fix/peerbit-share-url` makes the URL parameter take precedence over a stored address and bounds the open on the page with a 30 s timeout. On that branch a share URL that nobody serves ends on "Could not open shared program" after about 40 s in a fresh profile.

## Service worker idle termination

The browser stops the SW after a period without activity. Measured from the moment the page became ready, it was alive at 22 to 24 s and gone by 33 to 36 s, in both browsers. Messages on the page's port do not extend that. The page keeps sending on a port nobody holds, so an entry added after that appears in the page and is never appended or stored. No branch fixes this yet. The options are in `verification-report.md`.

## Peerbit details

- Program block: `minder-peerbit-blocks`. Entries: `minder-peerbit-cache`. Both are IndexedDB stores created in `www/sw.ts:52-55`.
- `peer.open(address)` from the page can wait forever. Passing `timeoutMs` does not bound it, because the remote read's timer starts only after provider resolution. The page has to time out around the open.
- The channel drops frames for a closed channel without logging (`node_modules/@peerbit/canonical-transport/dist/src/index.js:191-194`).
- `@peerbit/log` must be a direct dependency for the app to import it under pnpm.
- From source, not exercised: `log.load({ reset: true, heads })` needs `Entry` objects, because it prunes with `opts.heads.map(x => x.hash)`.

---

## Update, 2026-12-30 and 31

The sections above describe the branches of 2026-12-24. Since then, on `fix/peerbit-live-updates` and `upgrade/peerbit`:

- The URL parameter always takes precedence over a stored address. A shared program gets 60 s to open, and the page keeps waiting while its entries keep arriving. A stored program is opened without a bound.
- Every device replicates the whole log, with a fixed range from 0 to the domain's maximum. `replicate: true` gave each device only a share of the log.
- The head is saved right after every append, and a one-second watch on each open program saves it again whenever the log grows and tells the pages. The page re-reads the log on that notice, `0xff 0x05`. This is what makes the list update live between devices.
- The worker stays alive while its page is open, in the foreground or not. The page keeps the connection active with the client's ping, and the host closes an idle connection after two minutes, which releases a program whose page is gone.
- The custom messages on the channel are `0xff 0x01` (append), `0xff 0x02` (broadcast of a stored append), `0xff 0x04` (rejection), `0xff 0x05` (the log changed).
- A page can post `{ op: "__minder_debug" }` to its worker. The worker answers in the console mirror with its peer, its own addresses and how many are relay addresses, its connections, and the state of each open program.

Versions on `upgrade/peerbit`: `@peerbit/canonical-client` 1.1.76, `@peerbit/canonical-host` 1.0.96, `@peerbit/program` 6.0.73, `@peerbit/shared-log` 16.0.50, `@peerbit/log` 6.2.47, `peerbit` 5.4.16, plus `@peerbit/indexer-simple` 1.3.2 for the worker's index. What the upgrade needed is in `peerbit-learnings.md`. Measurements are in `verification-report.md`.
