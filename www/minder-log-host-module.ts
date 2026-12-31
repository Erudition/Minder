import { bindService } from "@dao-xyz/borsh-rpc";
import {
	type CanonicalChannel,
	type CanonicalContext,
	type CanonicalModule,
	createMessagePortTransport,
} from "@peerbit/canonical-host";
import { Entry } from "@peerbit/log";
import { createSharedLogService } from "@peerbit/shared-log-proxy/host";
import { SharedLogService } from "@peerbit/shared-log-proxy";
import { MAX_U64, type ReplicationOptions } from "@peerbit/shared-log";
import { MinderLog } from "./minder-log.js";
import { IndexedDBStore } from "./minder-idb-store.js";

// Refcount open MinderLog programs by address so concurrent channel opens
// reuse one program instance and only close it once the last channel drops.
// `detach` holds the removal functions for the listeners on the program's
// log. They are attached once per program instance and run on release.
const openPrograms: Map<string, { program: MinderLog; refs: number; channels: Set<CanonicalChannel>; detach: Array<() => void> }> = new Map();

// Every device is to hold the whole log. `replicate: true` makes the peer an
// adaptive replicator, which takes only the share of the log the rebalancer
// hands it. Entries then reached other devices late or not at all. A fixed range
// from 0 to the domain's maximum covers every entry.
// `factor: "all"` would say the same thing, but in @peerbit/shared-log 13.2.15
// it fails: the range code denormalizes the factor before it tests for "all",
// which turns the string into NaN, and the 64-bit conversion then throws.
// The domain only exists once the log is open, and this app's log uses the
// library default, which is 64-bit. The program is opened with that range, and
// corrected afterwards if its domain turns out to be different.
const wholeLogRange = (maxValue: number | bigint): ReplicationOptions => ({
	offset: typeof maxValue === "bigint" ? 0n : 0,
	normalized: false,
	factor: maxValue,
});
const replicateWholeLog = (): ReplicationOptions => wholeLogRange(MAX_U64);
const ensureWholeLogReplication = async (program: MinderLog): Promise<void> => {
	const maxValue: number | bigint | undefined = (program as any).log?.indexableDomain?.numbers?.maxValue;
	if (maxValue === undefined || maxValue === MAX_U64) return;
	await program.log.replicate(wholeLogRange(maxValue) as any, { reset: true } as any);
};

// Head-hash persistence. The service worker cannot install OPFS sqlite3_vfs
// (no COOP/COEP headers → no SharedArrayBuffer/Atomics), so @peerbit's
// sqlite-backed EntryIndex falls back to a memory store and is wiped whenever
// the service worker is restarted. The entries themselves do persist: the log
// writes them to its own storage, a "blocks" sublevel of the program's
// storage (the `minder-peerbit-cache` IndexedDB store, keys ending in
// `!!blocks!<hash>`). `peer.services.blocks` only ever holds program blocks.
// So the log is recoverable as long as we remember the head hashes. We keep
// them in a tiny IDB store keyed by program address and rebuild the index via
// `log.load({ reset: true, heads })` when an acquire finds zero heads.
//
// The head is saved at two points. Right after each append this worker handles
// itself, and from a one-second watch on each open program. The watch is needed
// because this version of @peerbit/shared-log has no append or join event, and
// its replication events do not fire for a local append once another device is
// connected. The watch also tells the pages when the log has grown, which is how
// a page hears about entries that arrived from another device.
const headsStore = new IndexedDBStore("minder-peerbit-heads");
const PROGRAM_WATCH_MS = 1_000;

// Notice to the pages that the log changed. Not an RPC frame: like the append
// and broadcast messages, it starts with 0xff, which RPC never uses.
const LOG_CHANGED = new Uint8Array([0xff, 0x05]);

const lastSavedHeads = new Map<string, string>();

const persistHeadHashes = async (addressKey: string, shared: any): Promise<void> => {
	try {
		const lower = shared?.log;
		if (!lower) return;
		const heads = await lower.getHeads(true).all();
		const hashes = heads.map((h: any) => h.hash);
		// An empty index after a cold start is the state we recover from. Writing
		// `[]` here would erase the only pointer to the persisted entries.
		if (hashes.length === 0) return;
		const encoded = JSON.stringify(hashes);
		if (lastSavedHeads.get(addressKey) === encoded) return;
		await headsStore.open();
		await headsStore.put(addressKey, new TextEncoder().encode(encoded));
		lastSavedHeads.set(addressKey, encoded);
		console.log(`PERSISTED HEADS for ${addressKey}: ${hashes.length} heads`);
	} catch (e) {
		console.error("persistHeadHashes failed", e);
	}
};

// Send raw bytes to every page channel attached to an open program.
const sendToProgramChannels = (key: string, msg: Uint8Array): number => {
	const prog = openPrograms.get(key);
	if (!prog) return 0;
	for (const ch of prog.channels) {
		try {
			ch.send(msg);
		} catch (e) {
			console.error("HOST CHANNEL SEND ERROR:", e);
		}
	}
	return prog.channels.size;
};

const recoverHeadHashes = async (_peer: any, addressKey: string, shared: any): Promise<number> => {
	try {
		const lower = shared?.log;
		if (!lower) return 0;
		const existing = await lower.getHeads(true).all();
		if (existing.length > 0) return existing.length; // index already healthy
		await headsStore.open();
		const bytes = await headsStore.get(addressKey);
		if (!bytes) return 0;
		const hashes = JSON.parse(new TextDecoder().decode(bytes));
		if (!Array.isArray(hashes) || hashes.length === 0) return 0;
		// The base log's own store is where its entries live (see the note above
		// headsStore). It is local only, so no remote option is needed.
		const store = lower._storage;
		if (!store) {
			console.error("recoverHeadHashes: log has no storage to read entries from");
			return 0;
		}
		const entries = [];
		for (const hash of hashes) {
			try {
				const entry = await Entry.fromMultihash(store, hash);
				entries.push(entry);
			} catch (e) {
				console.error("recoverHeadHashes: failed to resolve block", hash, e);
			}
		}
		if (entries.length === 0) return 0;
		await lower.load({ reset: true, heads: entries });
		const after = await lower.toArray();
		console.log(`RECOVERED HEADS for ${addressKey}: ${after.length} entries from ${entries.length} persisted heads`);
		return after.length;
	} catch (e) {
		console.error("recoverHeadHashes failed", e);
		return 0;
	}
};

const releaseProgram = async (key: string, port: CanonicalChannel): Promise<void> => {
	const existing = openPrograms.get(key);
	if (!existing) return;
	// Each channel counts once, whether it is released explicitly or by closing.
	if (!existing.channels.delete(port)) return;
	existing.refs -= 1;
	console.log(`RELEASED PROGRAM PORT FOR KEY ${key}. REMAINING CHANNELS: ${existing.channels.size}`);
	if (existing.refs > 0) return;
	openPrograms.delete(key);
	console.log(`CLOSED PROGRAM ${key}: no page is using it`);
	// The program instance is going away. Take its listeners off the log first,
	// so that reopening the program does not leave the old ones behind.
	for (const off of existing.detach) {
		try {
			off();
		} catch (e) {
			console.error(`Failed to detach a listener while releasing ${key}`, e);
		}
	}
	await existing.program.close();
};

// Diagnostic snapshot of the open programs, for the worker's debug request.
export const describeOpenPrograms = async (): Promise<unknown[]> => {
	const out: unknown[] = [];
	for (const [key, entry] of openPrograms) {
		const shared = (entry.program as any).log;
		let replicators: unknown = "n/a";
		try {
			const set = await shared?.getReplicators?.();
			replicators = set ? [...set].map((p: any) => "…" + String(p).slice(-6)) : [];
		} catch (e) {
			replicators = "error";
		}
		let heads = -1;
		let length = -1;
		try {
			heads = (await shared.log.getHeads(true).all()).length;
			length = (await shared.log.toArray()).length;
		} catch (e) {}
		out.push({ key: "…" + key.slice(-8), refs: entry.refs, heads, length, replicators });
	}
	return out;
};

const acquireProgram = async (
	ctx: CanonicalContext,
	address: string | { toString(): string },
	port: CanonicalChannel,
	id: Uint8Array,
	mode: "reuse" | "create",
): Promise<{ program: MinderLog; key: string; release: () => Promise<void> }> => {
	// openPrograms is keyed by the address string; normalize the (possibly
	// Address-object) input so the cache lookup actually matches.
	const addressKey = address.toString();
	console.log(`ACQUIRE: calling ctx.peer() for ${addressKey}`);
	const peer = await ctx.peer();
	console.log(`ACQUIRE: ctx.peer() resolved, peerId=${peer.peerId.toString()}`);
	let program: MinderLog;
	// Fast path: the program for this address is already open in this SW
	// (opened by an earlier tab) → reuse the live instance. This is what makes
	// new tabs attach to the existing host instantly: no blockstore read, no
	// fresh open, just the cached program.
	const cached = openPrograms.get(addressKey);
	if (cached) {
		program = cached.program;
	} else {
		// The block is persisted (or arrives via replication for ?program= shares) → open it.
		try {
			console.log(`ACQUIRE: reuse-open attempt for ${addressKey}`);
			program = await peer.open<MinderLog>(addressKey, {
				args: { replicate: replicateWholeLog() },
				existing: "reuse",
				timeout: 10_000,
			});
			console.log(`ACQUIRE: reuse-open RESOLVED for ${addressKey}`);
		} catch (e) {
			if (mode === "reuse") {
				console.warn(`ACQUIRE: reuse-open FAILED for ${addressKey} (mode=reuse), propagating: `, e);
				throw new Error(`MinderLog program not found or could not be loaded at address ${addressKey}. Start from Scratch to create a new profile.`);
			}
			console.warn(`Failed to open program at address ${addressKey} (mode=create), creating new MinderLog:`, e);
			console.log(`ACQUIRE: creating new MinderLog, id=${id.length} bytes`);
			program = await peer.open<MinderLog>(new MinderLog({ id }), {
				args: { replicate: replicateWholeLog() },
			});
			console.log(`ACQUIRE: new MinderLog open RESOLVED, saving...`);
			await program.save();
			console.log(`ACQUIRE: SAVED PROGRAM ${program.address.toString()}, blocks.has: ${await peer.services.blocks.has(program.address.toString())}`);
		}
	}
	await ensureWholeLogReplication(program);
	const storedKey = program.address.toString();
	let entry = openPrograms.get(storedKey);
	// Listeners and timers go on the program once per program instance, not per
	// acquire. A worker that stays alive sees a new acquire on every page load
	// and reconnect, and ones added each time would pile up.
	const newInstance = !entry;
	if (!entry) {
		entry = { program, refs: 0, channels: new Set(), detach: [] };
		openPrograms.set(storedKey, entry);
	}
	entry.refs += 1;
	entry.channels.add(port);
	console.log(`ACQUIRED CANONICAL PROGRAM ${storedKey}. CHANNELS COUNT NOW: ${entry.channels.size}`);

	{
		const shared = (program as any).log as
			| {
					events?: EventTarget;
					getReplicators?(): Promise<Set<string>>;
					log?: { getHeads(gid?: any): { all(): Promise<any[]> }; toArray(): Promise<any[]>; length: number };
			  }
			| undefined;
		const lower = shared?.log;
		const evts = shared?.events;
		if (lower) {
			// A service worker restart wipes the (memory-backed, no-OPFS) entry index
			// while the entries stay in IDB. Rebuild the index from the persisted
			// head hashes when it is empty. The save that follows is a no-op while
			// the index is still empty, so a failed recovery keeps the saved hashes.
			await recoverHeadHashes(peer, storedKey, shared as any);
			await persistHeadHashes(storedKey, shared);
			if (newInstance && evts) {
				// Watch the entry count. When it moves, the head is saved and the
				// pages are told. Between two ticks a page can miss nothing that
				// matters: an empty read is retried on the next tick.
				let lastLength = -1;
				let checking = false;
				const watch = setInterval(() => {
					if (checking) return;
					checking = true;
					void (async () => {
						try {
							const length: number | undefined = lower.length;
							if (length === undefined || length === lastLength) return;
							const grew = lastLength >= 0 && length > lastLength;
							lastLength = length;
							await persistHeadHashes(storedKey, shared as any);
							if (grew) sendToProgramChannels(storedKey, LOG_CHANGED);
						} catch (e) {
							console.error(`PROGRAM WATCH error for ${storedKey}`, e);
						} finally {
							checking = false;
						}
					})();
				}, PROGRAM_WATCH_MS);
				entry.detach.push(() => clearInterval(watch));
			}
			// One status line per acquire.
			try {
				const heads = await lower.getHeads(true).all();
				const arr = await lower.toArray();
				const repSet = await shared?.getReplicators?.().catch(() => undefined);
				console.log(`PROGRAM STATE heads=${heads.length} toArray=${arr.length} replicators=${repSet ? repSet.size : "n/a"}`);
			} catch (e) {
				console.error("PROGRAM STATE error", e);
			}
		}
	}

	return {
		program,
		key: storedKey,
		release: async () => releaseProgram(storedKey, port),
	};
};

export const minderLogModule: CanonicalModule = {
	name: "minder-log",
	open: async (
		ctx: CanonicalContext,
		port: CanonicalChannel,
		payload: Uint8Array,
	): Promise<void> => {
		// Payload is the 32-byte program id; a 33-byte payload with leading 0x01
		// additionally signals create-allowed mode (client explicitly opted in
		// via Start from Scratch / fresh passphrase flow). Reuse-only opens never
		// auto-create a fresh program: a load failure must surface to the client.
		let mode: "reuse" | "create" = "reuse";
		let id: Uint8Array;
		if (payload.length === 33 && payload[0] === 0x01) {
			mode = "create";
			id = payload.subarray(1);
		} else if (payload.length === 32) {
			id = payload;
		} else {
			throw new Error("MinderLog host module expects a 32-byte id payload or a 33-byte create payload");
		}
		if (id.length !== 32) {
			throw new Error("MinderLog host module expects a 32-byte program id");
		}
		const probe = new MinderLog({ id });
		const address = (await probe.calculateAddress()).address;

		const acquired = await acquireProgram(ctx, address, port, id, mode);

		const customPort: CanonicalChannel = {
			send: port.send,
			onMessage: (handler: (data: Uint8Array) => void) => {
				return port.onMessage((data) => {
					// Magic prefix [0xff, 0x01] indicates a custom appendOp payload
					if (data.length >= 2 && data[0] === 0xff && data[1] === 0x01) {
						console.log("SW RECEIVED 0xff 0x01 APPEND OP FROM CLIENT!");
						const opBytes = data.subarray(2);
						acquired.program.log.append(opBytes).then(async () => {
							// The head just moved. Save it before anything else: no event
							// can be relied on to report a local append.
							await persistHeadHashes(acquired.key, (acquired.program as any).log);
							const broadcastMsg = new Uint8Array(2 + opBytes.length);
							broadcastMsg[0] = 0xff;
							broadcastMsg[1] = 0x02;
							broadcastMsg.set(opBytes, 2);
							const reached = sendToProgramChannels(acquired.key, broadcastMsg);
							console.log(`HOST BROADCASTING OP TO ${reached} CHANNELS`);
						}).catch((err) => {
							console.error("SW PROGRAM LOG APPEND FAILED:", err);
							// Tell the sender, so the page reports the failure instead of
							// losing the op. [0xff, 0x04] is the append rejection prefix.
							const message = new TextEncoder().encode(String((err as Error)?.message ?? err));
							const rejection = new Uint8Array(2 + message.length);
							rejection[0] = 0xff;
							rejection[1] = 0x04;
							rejection.set(message, 2);
							try {
								port.send(rejection);
							} catch (e) {
								console.error("SW APPEND REJECTION SEND FAILED:", e);
							}
						});
						return;
					}
					handler(data);
				});
			},
			close: port.close,
			onClose: port.onClose,
		};

		const transport = createMessagePortTransport(customPort);
		const service = createSharedLogService(acquired.program.log, {
			onClose: async () => {
				unbind?.();
				await acquired.release();
			},
		});

		let unbind: (() => void) | undefined;
		unbind = bindService(SharedLogService, transport, service);

		port.onClose?.(() => {
			void service.close();
		});
	},
};
