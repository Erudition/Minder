declare let self: ServiceWorkerGlobalScope & {
  skipWaiting: () => void
  addEventListener: typeof globalThis.addEventListener
  clients: any
  location: { origin: string; href: string }
}
declare interface ExtendableMessageEvent extends MessageEvent {
  readonly ports: MessagePort[]
  waitUntil: (promise: Promise<any>) => void
}

console.log("SW: Script starting evaluation...");
self.skipWaiting();

import { cleanupOutdatedCaches, precacheAndRoute } from 'workbox-precaching'
import { clientsClaim } from 'workbox-core'

console.log("SW: Imports completed successfully.");

if (typeof (globalThis as any).Worker === 'undefined') {
  (globalThis as any).Worker = class LazyWorker {
    constructor(url: any) {
      // Lazy check at construction time (runtime), not during module import
      throw new Error("ServiceWorker cannot spawn Workers: " + String(url));
    }
  };
}

try {
  cleanupOutdatedCaches()
  precacheAndRoute(self.__WB_MANIFEST)
  clientsClaim()
  console.log("SW: Workbox setup complete.");
} catch(e) {
  console.error("SW: Workbox setup failed:", e);
}

self.addEventListener('error', (e: Event) => console.error('SW Global Error:', e));
self.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => console.error('SW Unhandled Rejection:', e.reason));

import { CanonicalHost, PeerbitCanonicalRuntime } from '@peerbit/canonical-host'
import { create as createSimpleIndexer } from '@peerbit/indexer-simple'
import { describeOpenPrograms, minderLogModule } from './minder-log-host-module.js'
import { IndexedDBStore } from './minder-idb-store.js'

// Storage backends for the Peerbit host. A directory-based peer cannot run
// inside a service worker: @peerbit/any-store's default browser store is
// OPFSStore, whose constructor unconditionally spawns a Worker (blocked in SW
// scope). Inject worker-free IndexedDB stores instead. Each factory ignores
// the directory argument Peerbit passes and uses its own IDB database name.
const idbStoreFactory = (dbName: string) => () => new IndexedDBStore(dbName);

const peerStorageOptions = {
  storeFactory: idbStoreFactory("minder-peerbit-cache"),
  blocksStoreFactory: idbStoreFactory("minder-peerbit-blocks"),
  keychainStoreFactory: idbStoreFactory("minder-peerbit-keychain"),
};

let runtimePromise: Promise<any> | undefined
let hostPromise: Promise<any> | undefined

// The runtime holds the Peerbit peer and is created once per worker. It lives
// in its own promise so a diagnostic request can look at the peer before any
// page has connected.
const getRuntime = () => (runtimePromise ??= (async () => {
	console.log("SW: Creating PeerbitCanonicalRuntime...");
	// The default indexer is backed by sqlite compiled to wasm. It cannot start
	// in a service worker: from @peerbit/indexer-sqlite3 3.0.26 on it loads its
	// glue with a dynamic import(), which browsers forbid here, and before that
	// it failed to install its OPFS layer and fell back to memory anyway. The
	// plain in-memory index gives the same result without the wasm. The host
	// module rebuilds the index from IndexedDB after a restart.
	return new PeerbitCanonicalRuntime({
		peerOptions: { bootstrapRecovery: true, storage: peerStorageOptions, indexer: () => createSimpleIndexer() },
	})
})().catch(async (e) => {
	console.error("SW: runtime creation failed:", e);
	runtimePromise = undefined;
	throw e;
}))

// How long the worker stays alive after a keep-alive message. Browsers cap a
// waitUntil lifetime at five minutes.
const SW_LIFETIME_MS = 4 * 60 * 1000

// A pending lifetime extension keeps this worker's successor from activating,
// even one that called skipWaiting(). So only one extension is pending at a
// time: each keep-alive releases the previous one. And when a page sees a new
// worker waiting, it tells this worker to let go.
let releaseLifetime: (() => void) | undefined
let handingOver = false

self.addEventListener('message', (event: any) => {
	// A page that finds this worker waiting asks it to take over, in case the
	// skipWaiting() at the top did not take.
	if (event.data === 'SKIP_WAITING') {
		self.skipWaiting()
		return
	}
	// The keep-alive and the diagnostic request are housekeeping; keep them out of the log.
	if (event.data?.op !== '__minder_keepalive' && event.data?.op !== '__minder_debug') console.log("SW Message Received:", event.data);
	// Stay alive for a while after each keep-alive. A page in a background tab
	// has its timers throttled and may send only once a minute, which is longer
	// than the idle timeout, so the message alone is not enough to keep this
	// worker running between two of them.
	if (event.data?.op === '__minder_handover') {
		console.log("SW: a new worker is waiting; letting go")
		handingOver = true
		releaseLifetime?.()
		releaseLifetime = undefined
		return
	}
	if (event.data?.op === '__minder_keepalive' && typeof event.waitUntil === 'function') {
		if (handingOver) return
		releaseLifetime?.()
		event.waitUntil(
			new Promise<void>((resolve) => {
				releaseLifetime = resolve
				setTimeout(resolve, SW_LIFETIME_MS)
			}),
		)
	}
	// Diagnostic: report this worker's peer, its open connections, and what each
	// open program sees as replicators. The answer goes out through the console
	// mirror, so the page that asked can read it.
	if (event.data?.op === '__minder_debug') {
		event.waitUntil((async () => {
			if (!runtimePromise) {
				console.log("DEBUG no runtime in this worker yet");
				return
			}
			try {
				const peer = await (await runtimePromise).peer()
				const connections = peer.libp2p?.getConnections?.() ?? []
				const short = (p: any) => '…' + String(p).slice(-6)
				// A browser peer can only be reached through a relay reservation, which
				// shows up as a circuit address among its own addresses.
				const addrs: string[] = (peer.getMultiaddrs?.() ?? []).map((a: any) => String(a))
				console.log(`DEBUG peer=${short(peer.peerId)} addrs=${addrs.length} circuit=${addrs.filter((a) => a.includes('p2p-circuit')).length} connections=${connections.length} ` + connections.map((c: any) => `${short(c.remotePeer)}(${c.direction})`).join(' '))
				console.log(`DEBUG programs=` + JSON.stringify(await describeOpenPrograms()))
			} catch (e: any) {
				console.log("DEBUG error " + String(e?.message || e))
			}
		})())
		return
	}
	if (
		event.data?.op === '__peerbit_canonical_connect__' ||
		event.data?.__peerbit_canonical_connect__ === true
	) {
		const port = event.ports?.[0]
		if (!port) return

		event.waitUntil(
			(async () => {
				try {
					if (!hostPromise) {
						hostPromise = (async () => {
							const runtime = await getRuntime()
							console.log("SW: Creating CanonicalHost...");
							// A page that has gone away cannot say so: its port just stops.
							// The host closes a control connection that has been idle this
							// long, which releases the page's program. Two minutes, because
							// a browser may wake a hidden tab's timers only once a minute.
							const host = new CanonicalHost(runtime, { idleTimeoutMs: 2 * 60_000 })
							console.log("SW: Registering module...");
							host.registerModule(minderLogModule)
							console.log("SW: Host created, registering module done");
							return host
						})().catch(async (e) => {
              console.error("SW: hostPromise failed:", e);
              // Let the next connect start over instead of inheriting the failure.
              hostPromise = undefined;
              try {
                const allClients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
                for (const c of allClients) {
                  c.postMessage({ type: 'sw-debug', msg: 'hostPromise FAILED: ' + String(e?.message || e) });
                }
              } catch {}
              port.postMessage({ __peerbit_canonical_ready__: false, error: String(e.message || e) });
              throw e;
            });
					}
					const host = await hostPromise
					host.attachControlPort(port)
					try {
						port.postMessage({ __peerbit_canonical_ready__: true })
					} catch {}
          console.log("SW: canonical connect success");
          // Forward debug to all client tabs so it's visible in page console
          try {
            const allClients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
            for (const c of allClients) {
              c.postMessage({ type: 'sw-debug', msg: 'canonical connect success, host attached' });
            }
          } catch {}
				} catch (err: any) {
					console.error('SW canonical connect failed:', err)
					try {
						port.postMessage({
							__peerbit_canonical_ready__: false,
							error: String(err?.message || err),
						})
					} catch {}
				}
			})(),
		)
	}
})
console.log("SW: Script finished evaluation successfully!");

// ---- Wasm / worker asset URL rewrite --------------------------------------
// Peerbit's host runtime loads wasm and sqlite/riblt/opfs workers through URLs
// that break once the module graph is bundled into a single sw.js served from a
// deployment subpath:
//   - absolute "/peerbit/<pkg>/<file>"  (loaders assume deployment at domain root)
//   - package-relative "../wasm/*.wasm" / "../../wasm/*.wasm" (resolve against
//     sw.js's own URL and escape the deployment root)
//   - sqlite3's emscripten locateFile builds URLs dynamically at runtime
//   - vite-hashed asset refs like "/assets/<name>-<hash>.wasm"
// All those files actually live under the deployment root (publicDir copies in
// peerbit/<pkg>/, and vite hashed assets in assets/). Map by basename and
// resolve against self.location so the same sw.js works for master, branch,
// and PR preview deployments without knowing the base path.
//
// CRITICAL: requests made BY the service worker are sent with `service-workers
// mode: 'none'`, so the SW's own fetch event handler never fires for them. The
// wasm loads happen inside the SW host runtime, therefore globalThis.fetch is
// wrapped to rewrite them. The fetch event handler below additionally covers
// requests from controlled pages (the page bundle also references peerbit
// assets via absolute /assets/ and /peerbit/ URLs).
const PEERBIT_ASSET_ROOTS: Record<string, string> = {
  // un-hashed copies emitted by copy-peerbit-assets.js
  'shared_log_rust_bg.wasm': 'peerbit/wasm/',
  'shared_log_rust.js': 'peerbit/wasm/',
  'native_backbone_bg.wasm': 'peerbit/wasm/',
  'native_backbone.js': 'peerbit/wasm/',
  // publicDir copies (www/vite-extra-assets/peerbit/<pkg>)
  'rateless_iblt_bg.wasm': 'peerbit/riblt/',
  'sqlite3.wasm': 'peerbit/sqlite3/',
  'sqlite3.js': 'peerbit/sqlite3/',
  'sqlite3.mjs': 'peerbit/sqlite3/',
  'sqlite3-worker1.js': 'peerbit/sqlite3/',
  'sqlite3-worker1.mjs': 'peerbit/sqlite3/',
  'sqlite3-worker1-promiser.js': 'peerbit/sqlite3/',
  'sqlite3-worker1-promiser.mjs': 'peerbit/sqlite3/',
  'sqlite3-worker1-promiser-bundler-friendly.mjs': 'peerbit/sqlite3/',
  'sqlite3-worker1-bundler-friendly.mjs': 'peerbit/sqlite3/',
  'sqlite3.worker.min.js': 'peerbit/sqlite3/',
  'sqlite3-opfs-async-proxy.js': 'peerbit/sqlite3/',
  'opfs.worker.min.js': 'peerbit/opfs/',
};

// vite-hashed variants of the peerbit assets (live under assets/<name>).
const PEERBIT_HASHED_ASSET_PREFIXES = [
  'native_backbone_bg-',
  'shared_log_rust_bg-',
  'rateless_iblt_bg-',
  'sqlite3-',
];

function rewritePeerbitAssetUrl(url: URL): URL | null {
  if (url.origin !== self.location.origin) return null;
  const name = url.pathname.split('/').pop() ?? '';
  let root = PEERBIT_ASSET_ROOTS[name];
  if (!root) {
    const hashed = PEERBIT_HASHED_ASSET_PREFIXES.find(
      (p) => name.startsWith(p) && (name.endsWith('.wasm') || name.endsWith('.js')),
    );
    if (hashed) root = 'assets/';
  }
  if (!root) return null;
  const target = new URL(root + name, self.location.href);
  // Guard against rewriting the same URL again (idempotence / no recursion).
  if (target.href === url.href) return null;
  return target;
}

function swDebug(msg: string) {
  console.log("SW:", msg);
  try {
    self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then((all: any[]) => {
      for (const c of all) c.postMessage({ type: 'sw-debug', msg });
    });
  } catch {}
}

// ---- Debug: mirror ALL SW console output to window clients ----------------
// The page cannot see the SW's devtools console. Forward every log/warn/error
// so the host runtime's full flow (Peerbit's internal logger included) is
// visible in the page console during hang debugging.
const _origConsoleLog = console.log.bind(console);
const _origConsoleWarn = console.warn.bind(console);
const _origConsoleError = console.error.bind(console);
const forwardToWindowClients = (level: string, args: unknown[]) => {
  try {
    const msg = args
      .map((a) => {
        try {
          if (a instanceof Error) return `${a.name}: ${a.message}`;
          if (typeof a === 'string') return a;
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(' ');
    self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then((all: any[]) => {
      for (const c of all) c.postMessage({ type: 'sw-debug', level, msg });
    });
  } catch {}
};
console.log = (...args: unknown[]) => {
  forwardToWindowClients('log', args);
  _origConsoleLog(...args);
};
console.warn = (...args: unknown[]) => {
  forwardToWindowClients('warn', args);
  _origConsoleWarn(...args);
};
console.error = (...args: unknown[]) => {
  forwardToWindowClients('error', args);
  _origConsoleError(...args);
};

// 1) Wrap fetch so SW-internal requests (wasm loads inside the host runtime)
// are rewritten. globalThis.fetch is rebound before the host ever runs.
const originalFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
  const requestUrl =
    typeof input === 'string'
      ? new URL(input, self.location.href)
      : input instanceof URL
        ? input
        : new URL(input.url, self.location.href);
  const target = rewritePeerbitAssetUrl(requestUrl);
  if (target) {
    swDebug(`asset rewrite (sw fetch): ${requestUrl.href} -> ${target.href}`);
    if (typeof input === 'string') {
      return originalFetch(target.href, init);
    }
    return originalFetch(new Request(target.href, input instanceof Request ? input : init));
  }
  return originalFetch(input as RequestInfo, init);
}) as typeof fetch;

// 2) Fetch event: cover requests from controlled pages.
self.addEventListener('fetch', (event: any) => {
  const url = new URL(event.request.url);
  const target = rewritePeerbitAssetUrl(url);
  if (!target) return;
  swDebug(`asset rewrite (page fetch): ${url.href} -> ${target.href}`);
  event.respondWith(fetch(target, { credentials: 'same-origin' }));
});
