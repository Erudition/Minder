# Upstream Peerbit issue drafts

Three separate problems, each written so it can be posted on its own. None of this has been posted. Versions are the ones this project used on 2026-12-30 and 31: `peerbit` 5.4.16, `@peerbit/shared-log` 13.2.15 and 16.0.50, `@peerbit/program` 6.0.73, `@peerbit/indexer-sqlite3` 3.0.26, `@peerbit/canonical-host` 1.0.96.

Not in here, because it is the browser's behaviour and not the library's: a pending `waitUntil` on an active service worker keeps its successor from activating, `skipWaiting` or not. It is in `peerbit-learnings.md`.

---

## 1. `peerbit` 5.4.16 and `@peerbit/indexer-sqlite3` 3.0.26 cannot start in a service worker

**What happens.** A Peerbit node created inside a service worker fails to create its peer. The page sees `connectServiceWorker failed: Error: import() is disallowed on ServiceWorkerGlobalScope by the HTML specification`. With `peerbit` 5.3.12 the same code ran.

**Where.** Two places.

- `peerbit/dist/src/peer.js:181` creates the default indexer with `await import("@peerbit/indexer-sqlite3")`.
- `@peerbit/indexer-sqlite3/dist/src/sqlite3.wasm.js:146` loads the Emscripten glue with `import(moduleUrl)`, computed from `globalThis.location.href`, outside any try/catch.

**Why it matters.** `@peerbit/canonical-host` ships `installServiceWorkerHost`, so the service worker is a supported place to run the host.

**Reproduction.** `Peerbit.create()` with default options in a module service worker, Chrome 141.

**Workaround we use.** Build the worker bundle with Rollup's `inlineDynamicImports`, and pass the plain in-memory index instead of the default: `indexer: () => createSimpleIndexer()` from `@peerbit/indexer-simple`. For us that loses nothing, because the sqlite index had already been falling back to memory in the worker: it cannot install its OPFS layer without COOP and COEP headers.

**Ask.** Either make the default indexer loadable in a service worker, or document the `indexer` option as required there.

---

## 2. `@peerbit/shared-log`: `factor: "all"` throws at runtime

**What happens.** Opening a program with `replicate: { factor: "all" }` fails with `TypeError: The number NaN cannot be converted to a BigInt because it is not an integer`. The type `FixedReplicationOptions` allows `factor: number | bigint | "all" | "right"`.

**Where.** `@peerbit/shared-log/dist/src/index.js`, 13.2.15 at line 4599 and 16.0.50 at line 5447. The range code denormalizes the factor before it tests for `"all"`:

```js
let factor = rangeArg.factor;
let factorDenormalized = !normalized ? factor : this.indexableDomain.numbers.denormalize(factor);
// ... later
width: (factor === "all" ? fullWidth : ...
```

`denormalize("all")` is `NaN`, and the 64-bit conversion of `NaN` throws before the `"all"` branch is reached.

**Reproduction.** `new SharedLog({ id })` opened with `replicate: { factor: "all" }` on the default 64-bit domain.

**Workaround we use.** A fixed range of full width instead: `{ offset: 0n, normalized: false, factor: MAX_U64 }`, with `MAX_U64` imported from `@peerbit/shared-log`.

**Ask.** Either test for `"all"` before the conversion, or remove it from the type.

---

## 3. `@peerbit/shared-log` has no event for an entry joining the log

**What happens.** A host cannot tell a client that the log grew. `SharedLog` dispatches only `replication:change`, `replicator:join`, `replicator:leave` and `replicator:mature`. There is no `join` or `append` event.

In a two-device setup over `@peerbit/shared-log-proxy`, with both devices open:

- After a local append with another device already connected, neither `replication:change` nor `replicator:join` fired. A listener that saves the log's heads on those events never saw the append.
- An entry arriving from the other device reached the receiving device's log within about a second, but the events forwarded to the page did not reliably follow it. One device's log held all three entries while its page, listening only to the forwarded events, still showed two.

**Measured.** In ten deliveries between open devices, the receiving log grew 1 s after the append. The page was told promptly in some cases and not in others.

**Workaround we use.** The host polls `log.length` once a second and notifies its clients itself when it changes.

**Ask.** An event that fires whenever an entry is joined, for a local append or a remote one, so hosts and proxies do not have to poll.

---

## Related, already reported

Fetches of a program block through the public relays have taken 5 s to over 30 s for us, with the holder online. This is close to #776, where the maintainers measure 89 s of discovery latency over the public relay, so it is not drafted again here.
