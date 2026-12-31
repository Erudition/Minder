import { createProxyFromService } from "@dao-xyz/borsh-rpc";
import {
	type CanonicalClient,
	createMessagePortTransport,
	createVariantAdapter,
} from "@peerbit/canonical-client";
import type { Address } from "@peerbit/program";
import {
	createSharedLogProxyFromService,
	type SharedLogProxy,
} from "@peerbit/shared-log-proxy/client";
import { SharedLogService } from "@peerbit/shared-log-proxy";
import type { MinderLog } from "./minder-log.js";

export type MinderLogProxy = SharedLogProxy;

/**
 * How long an append waits for the service worker to broadcast it back before
 * the page treats the channel as dead.
 */
export const APPEND_ACK_TIMEOUT_MS = 5_000;

/** The service worker did not confirm an append in time. The channel is treated as dead. */
export class AppendAckTimeoutError extends Error {
	constructor() {
		super("The service worker did not confirm the append");
		this.name = "AppendAckTimeoutError";
	}
}

// Called for every message that arrives from the service worker, so the page
// can tell whether its channel is still alive.
let inboundListener: (() => void) | undefined;
export const setInboundListener = (listener: (() => void) | undefined): void => {
	inboundListener = listener;
};

/**
 * Open a MinderLog program over the canonical "minder-log" channel. The
 * 32-byte program id (the SharedLog Log id, serialized with the program)
 * travels as the channel payload; the host module derives the deterministic
 * program address from it and opens (or reuses) the underlying MinderLog,
 * exposing its SharedLog through the same SharedLogService RPC used by
 * @peerbit/shared-log-proxy.
 */
export const openMinderLog = async (properties: {
	client: CanonicalClient;
	address: Address;
	program: MinderLog;
	create?: boolean;
}): Promise<MinderLogProxy> => {
	const idBytes = (properties.program as any).log?.log?.id;
	if (!(idBytes instanceof Uint8Array) || idBytes.length !== 32) {
		throw new Error("MinderLog program has no valid 32-byte id");
	}
	
	const payload = properties.create ? new Uint8Array([0x01, ...idBytes]) : idBytes;
	const channel = await properties.client.openPort("minder-log", payload);

	const proxyRef: { current: MinderLogProxy | undefined } = { current: undefined };

	// An append only counts as stored once the service worker broadcasts it
	// back. That broadcast is the acknowledgement. Without it, an append posted
	// to a worker the browser has stopped would be lost without any signal.
	const pendingAppends = new Map<
		string,
		{ resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
	>();
	const keyOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
	const settle = (key: string, error?: Error): void => {
		const waiter = pendingAppends.get(key);
		if (!waiter) return;
		clearTimeout(waiter.timer);
		pendingAppends.delete(key);
		if (error) waiter.reject(error);
		else waiter.resolve();
	};

	const customChannel: typeof channel = {
		send: channel.send.bind(channel),
		onMessage: (handler: (data: Uint8Array) => void) => {
			return channel.onMessage((data) => {
				try {
					inboundListener?.();
				} catch {
					// A listener must not break message handling.
				}
				console.log("CLIENT CHANNEL RECEIVED MSG LENGTH:", data.length, "PREFIX:", data[0], data[1]);
				if (data.length >= 2 && data[0] === 0xff && data[1] === 0x02) {
					// The sender's own broadcast acknowledges its append.
					settle(keyOf(data.subarray(2)));
					console.log("CLIENT RECEIVED 0xff 0x02 BROADCAST OP! proxyRef exists:", !!proxyRef.current);
					const opBytes = data.subarray(2);
					if (proxyRef.current) {
						console.log("DISPATCHING CHANGE EVENT ON PROXY EVENTS TARGET!");
						proxyRef.current.events.dispatchEvent(new CustomEvent("change", { detail: opBytes }));
						proxyRef.current.events.dispatchEvent(new CustomEvent("replication:change", { detail: opBytes }));
					}
					return;
				}
				if (data.length >= 2 && data[0] === 0xff && data[1] === 0x05) {
					// The worker's log changed, usually because an entry arrived from
					// another device. There is no payload: the page re-reads the log.
					console.log("CLIENT RECEIVED 0xff 0x05 LOG CHANGED!");
					proxyRef.current?.events.dispatchEvent(new CustomEvent("change"));
					return;
				}
				if (data.length >= 2 && data[0] === 0xff && data[1] === 0x04) {
					// The service worker rejected the append it was sent. Appends
					// are sent one at a time, so it is the oldest pending one.
					const message = new TextDecoder().decode(data.subarray(2));
					const firstKey = pendingAppends.keys().next();
					if (!firstKey.done) {
						settle(firstKey.value, new Error(message || "The service worker could not append the entry"));
					}
					return;
				}
				handler(data);
			});
		},
		close: channel.close?.bind(channel),
		onClose: channel.onClose?.bind(channel),
	};

	const transport = createMessagePortTransport(customChannel, {
		requestTimeoutMs: (method) => {
			if (method === "waitForReplicator" || method === "waitForReplicators") {
				return undefined;
			}
			return 30_000;
		},
	});

	const raw = createProxyFromService(
		SharedLogService,
		transport,
	) as unknown as SharedLogService;

	const proxy = await createSharedLogProxyFromService(raw);
	proxyRef.current = proxy;

	const appendFn = async (bytes: Uint8Array): Promise<void> => {
		const key = keyOf(bytes);
		const msg = new Uint8Array(2 + bytes.length);
		msg[0] = 0xff;
		msg[1] = 0x01;
		msg.set(bytes, 2);
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => settle(key, new AppendAckTimeoutError()), APPEND_ACK_TIMEOUT_MS);
			pendingAppends.set(key, { resolve, reject, timer });
			try {
				channel.send(msg);
			} catch (e) {
				settle(key, e instanceof Error ? e : new Error(String(e)));
			}
		});
	};
	(proxy as any).append = appendFn;
	(proxy.log as any).append = appendFn;

	const rawClose = proxy.close.bind(proxy);
	proxy.close = async () => {
		for (const key of [...pendingAppends.keys()]) {
			settle(key, new Error("The channel to the service worker was closed"));
		}
		try {
			await rawClose();
		} finally {
			channel.close?.();
		}
	};
	return proxy;
};
  export const minderLogAdapter = createVariantAdapter<MinderLog, MinderLogProxy>({
	name: "minder-log",
	variant: "minder-log",
	open: async ({ program, address, client, options }: any) => {
		const targetAddress = address || (program ? (await program.calculateAddress()).address : "");
		const proxy = await openMinderLog({ client, address: targetAddress, program, create: options?.create === true });
		return { proxy, address: targetAddress };
	},
});
