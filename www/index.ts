/// <reference types="vite/client" />
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app'
import { Toast } from '@capacitor/toast'
import { SplashScreen } from '@capacitor/splash-screen';
import { StatusBar, Style } from '@capacitor/status-bar';
import {Clipboard} from '@capacitor/clipboard'
import {LocalNotifications} from '@capacitor/local-notifications'
import { Preferences } from '@capacitor/preferences';
// import {Elm} from '../elm/Main.elm'
import {Elm} from '../.elm-land/src/Main.elm'
import { Dialog } from '@capacitor/dialog';
import { defineCustomElements as loadPwaElements } from '@ionic/pwa-elements/loader';
import { detectDarkMode, toggleDarkTheme } from './darkMode';
//import { defineCustomElements as loadIonicElements } from '@ionic/core/loader'
import './scripts/ionicInit'
import * as TaskPort from 'elm-taskport';
import {registerNotificationTaskPorts, scheduleNotifications} from './scripts/capacitor/notifications'
import {registerPreferencesTaskPorts} from './scripts/capacitor/preferences'
import { native } from '@nativescript/capacitor';
import { minderAsciiLogo } from './scripts/asciiArt';
// import { registerSW } from 'virtual:pwa-register';
import { connectServiceWorker, connectSharedWorker, PeerbitCanonicalClient, type CanonicalOpenOptions } from '@peerbit/canonical-client';
import { CanonicalConnection, CanonicalChannelMessage, CanonicalFrame } from '@peerbit/canonical-transport';
import { deserialize } from '@dao-xyz/borsh';
import { MinderLog } from './minder-log.js';
import { AppendAckTimeoutError, minderLogAdapter, setInboundListener, type MinderLogProxy } from './minder-log-client-adapter.js';
import { registerSW } from 'virtual:pwa-register';

// Monkey patch CanonicalConnection.prototype.onMessage to survive instanceof mismatch across bundler chunks
const origOnMessage = (CanonicalConnection.prototype as any).onMessage;
(CanonicalConnection.prototype as any).onMessage = function (data: Uint8Array) {
  try {
    const frame = deserialize(data, CanonicalFrame) as any;
    if (frame && typeof frame.channelId === "number" && frame.payload instanceof Uint8Array) {
      let state = (this as any).channels.get(frame.channelId);
      if (!state) {
        state = (this as any).channels.values().next().value;
      }
      if (state && !state.closed) {
        for (const handler of state.handlers) {
          console.log("EXECUTING HANDLER FOR PAYLOAD LENGTH:", frame.payload.length, "PREFIX:", frame.payload[0], frame.payload[1]);
          handler(frame.payload);
        }
        return;
      }
    }
  } catch (e) {
    console.error("MONKEY PATCH ERROR:", e);
  }
  return origOnMessage.call(this, data);
};





/* Core CSS required for Ionic components to work properly */
import '@ionic/core/css/core.css';

/* Basic CSS for apps built with Ionic */
import '@ionic/core/css/normalize.css';
import '@ionic/core/css/structure.css';
import '@ionic/core/css/typography.css';

/* Optional CSS utils that can be commented out */
import '@ionic/core/css/padding.css';
import '@ionic/core/css/float-elements.css';
import '@ionic/core/css/text-alignment.css';
import '@ionic/core/css/text-transformation.css';
import '@ionic/core/css/flex-utils.css';
import '@ionic/core/css/display.css';

// Display content under transparent status bar (Android only)
// Fails in browser, suppress error
// StatusBar.setOverlaysWebView({ overlay: true }).catch(e => {return});
// StatusBar.setStyle({}); // set to opposite of current theme
// FIXME: can't underlay status bar because theme switch resets status bar padding 



// An uncaught error is logged and shown as a toast. It used to be shown as a
// modal alert, which blocks the page until it is dismissed: while it is up,
// nothing reconnects, nothing syncs and nothing can be typed. One toast per ten
// seconds, so an error that repeats does not become a stream of them.
let lastErrorToastAt = 0;
const reportPageError = (what: string): void => {
  console.error(what);
  if (Date.now() - lastErrorToastAt < 10_000) return;
  lastErrorToastAt = Date.now();
  void Toast.show({ text: "Something went wrong. The details are in the console.", duration: "long" }).catch(() => undefined);
};
addEventListener("error", (event) =>
  reportPageError(`${event.message}\n filename: ${event.filename}\n line: ${event.lineno}\n column: ${event.colno}\n error: ${String(event.error)}`),
);
addEventListener("unhandledrejection", (event) => reportPageError(`Unhandled rejection: ${String(event.reason)}`));

function updateLoadInfo(message : string) : void {
  const el = document.getElementById("load-info");
  if (el) el.innerText = message;
}
updateLoadInfo("Starting JS");

const PROGRAM_ADDRESS_KEY = "minder-peerbit-program-address";
const URL_SHARE_DATA_WAIT_MS = 20_000; // no entry at all within this time: a share URL is treated as not found
// Once entries have started to arrive, keep waiting while their number keeps
// growing. A longer history can take a while to come across, and the old check
// gave up on it while the data was still on its way. The quiet period is short
// because the list keeps updating once it is shown: the worker tells the page
// whenever its log grows.
const URL_SHARE_DATA_IDLE_MS = 5_000; // stop waiting this long after the last new entry
const URL_SHARE_DATA_MAX_WAIT_MS = 3 * 60_000; // never wait longer than this in total
// Upper bound on opening a shared program whose block has to come from a peer.
// Through the public relays that fetch has taken anywhere from 5 seconds to
// over 30, so a shorter bound reported real shares as not found. The page
// enforces this itself: the library's timeout does not cover the time spent
// resolving providers, which is where the open waits when nobody serves the
// program.
const URL_SHARE_OPEN_TIMEOUT_MS = 60_000;
// After this long the page says it is still looking, so the wait is not silent.
const URL_SHARE_STILL_LOOKING_MS = 10_000;
// The worker's host closes a control connection that has been idle for two
// minutes, which is how a page that has gone away releases its program. This
// ping keeps a live page's connection active. It is separate from the worker
// keep-alive, which does not travel over the canonical port. Failures are left
// to the page's own reconnect logic.
const PORT_KEEPALIVE_MS = 20_000;
const startPortKeepAlive = (client: any): void => {
  client?.startKeepAlive?.({ intervalMs: PORT_KEEPALIVE_MS, closeOnFail: false });
};
// The browser stops the service worker after about 30 s without a message
// addressed to it, and the page's channel then leads nowhere. A message posted
// through navigator.serviceWorker.controller keeps it alive, so the page sends
// one regularly, in foreground and background tabs alike.
const SW_KEEPALIVE_MS = 20_000;
const SW_KEEPALIVE_OP = "__minder_keepalive";
// Nothing heard from the service worker for this long suggests it was stopped.
const SW_SILENCE_MS = 40_000;
// How often a page that is open asks its worker whether its channel still works,
// and how long that question may take.
const LIVENESS_CHECK_MS = 15_000;
const LIVENESS_TIMEOUT_MS = 12_000;
// A locally held program usually opens in a second, but the call never returns at
// all if the channel dies under it, so it is bounded and tried again.
const STORED_OPEN_TIMEOUT_MS = 45_000;
// Ops that could not be appended are kept, also across reloads, together with
// the program they belong to.
const PENDING_OPS_KEY = "minder-pending-ops";

async function sha256Bytes(text: string): Promise<Uint8Array> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return new Uint8Array(hashBuffer);
}

// Reject if `promise` has not settled within `ms`. The underlying work keeps
// running; callers must not rely on it being cancelled.
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

async function readPassphraseSilently(): Promise<string | undefined> {
  try {
    const res = await Preferences.get({ key: 'minder-alpha-passphrase' });
    return res.value ?? undefined;
  } catch (error) {
    return undefined;
  }
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] as string));

export function showLoadError(title: string, message: string, buttonLabel: string, onButton: () => void) {
  const loadInfo = document.getElementById("load-info");
  if (loadInfo) {
    loadInfo.innerHTML = `
      <div style="max-width: 400px; margin: 0 auto;">
        <h2 style="margin-bottom: 0.5rem; font-weight: bold;">${escapeHtml(title)}</h2>
        <p style="margin-bottom: 1.5rem; line-height: 1.4;">${escapeHtml(message)}</p>
        <button id="load-error-btn" style="padding: 0.75rem 1.5rem; border-radius: 8px; background: var(--ion-color-primary, #3880ff); color: #fff; border: none; cursor: pointer; font-size: 1rem; margin-top: 1rem;">${escapeHtml(buttonLabel)}</button>
      </div>
    `;
    document.getElementById("load-error-btn")?.addEventListener("click", onButton);
  }
}

// START ELM
async function startElmApp() {
    console.log("startElmApp ENTERED");
    updateLoadInfo("Installing TaskPorts");
    await installTaskPorts();
    console.log("installTaskPorts DONE");
    updateLoadInfo("Loading stored data");
    const storedRon = await Preferences.get({ key: 'appData' });
    console.log("Preferences.get DONE");
    updateLoadInfo("Loading program address");
    let storedProgramAddress: string | undefined;
    let programAddressFromUrl = false;
    try {
        const storedProgramAddressResult = await Preferences.get({ key: PROGRAM_ADDRESS_KEY });
        storedProgramAddress = storedProgramAddressResult.value ?? undefined;
        if (storedProgramAddress === "") {
            storedProgramAddress = undefined;
        }
    } catch (error) {
        console.error("Failed to read stored program address; continuing without one.", error);
    }
    // Cross-browser sync: allow sharing a program address via ?program=<address>.
    // An address in the URL takes precedence over a stored one: whoever opened
    // this link asked for that program. It is also what makes the open bounded
    // and the empty-data wait apply. continueAfterOpen stores the opened
    // address, so the shared program replaces the stored one.
    const urlProgramAddress = new URLSearchParams(window.location.search).get('program');
    if (urlProgramAddress) {
        storedProgramAddress = urlProgramAddress;
        programAddressFromUrl = true;
        console.log("RELOAD DEBUG: Using program address from URL param:", storedProgramAddress);
    }
    updateLoadInfo("Connecting Peerbit host");
    let client: Awaited<ReturnType<typeof connectServiceWorker>> | null = null;
    if (navigator.serviceWorker) {
      // Print SW-debug messages (forwarded from the SW's console) in the page
      // console so host lifecycle/Peerbit logs are visible during debugging.
      navigator.serviceWorker.addEventListener('message', (e: MessageEvent) => {
        const d = e.data;
        if (d && d.type === 'sw-debug') {
          console.log(`[SW:${d.level ?? 'log'}]`, d.msg);
        }
      });
      const base = import.meta.env.BASE_URL.endsWith('/') ? import.meta.env.BASE_URL : `${import.meta.env.BASE_URL}/`;
      // Dev SW is served at dev-sw.js?dev-sw (sw.js would hit the SPA fallback as text/html)
      const swUrl = import.meta.env.DEV ? `${base}dev-sw.js?dev-sw` : `${base}sw.js`;
      const registration = await navigator.serviceWorker.register(swUrl, { scope: base, type: 'module' }).catch((e) => {
        console.error("SW registration failed:", e);
        return undefined;
      });
      // Pick up a new build on every load. A worker that has installed but is
      // waiting for the old one's pages to go away is told to take over; the
      // page reconnects when the browser hands it to the new worker.
      if (registration) {
        // The old worker must also let go: a pending lifetime extension of its
        // own keeps the new one from activating.
        const takeOver = (): void => {
          registration.waiting?.postMessage("SKIP_WAITING");
          navigator.serviceWorker.controller?.postMessage({ op: "__minder_handover" });
        };
        registration.addEventListener("updatefound", () => {
          // Keep the worker itself: once it is installed it has left the
          // registration's `installing` slot for its `waiting` one.
          const worker = registration.installing;
          worker?.addEventListener("statechange", () => {
            if (worker.state === "installed") takeOver();
          });
        });
        takeOver();
        void registration.update().catch(() => undefined);
      }
      const swReady = await Promise.race([
        navigator.serviceWorker.ready.catch((e) => {
          console.error("navigator.serviceWorker.ready failed:", e);
          return undefined;
        }),
        new Promise<ServiceWorkerRegistration | undefined>((resolve) => setTimeout(() => resolve(undefined), 10_000)),
      ]);
      const swTarget = swReady?.active || navigator.serviceWorker.controller || registration?.active;
      if (swTarget) {
        if (swTarget.state !== 'activated') {
          console.log("RELOAD DEBUG: SW is activating, waiting for activated state...", swTarget.state);
          await new Promise<void>((resolve) => {
            const onStateChange = () => {
              console.log("RELOAD DEBUG: SW state changed to:", swTarget.state);
              if (swTarget.state === 'activated') {
                swTarget.removeEventListener('statechange', onStateChange);
                resolve();
              }
            };
            swTarget.addEventListener('statechange', onStateChange);
          });
        }
        
        console.log("RELOAD DEBUG: Sending test ping to SW...");
        const channel = new MessageChannel();
        channel.port1.onmessage = (e) => console.log("RELOAD DEBUG: SW PING REPLY:", e.data);
        swTarget.postMessage("TEST_PING", [channel.port2]);

        console.log("RELOAD DEBUG: Calling connectServiceWorker with target SW...", swTarget.state);
        client = await connectServiceWorker({ serviceWorker: swTarget, timeoutMs: 30_000 }).catch((e) => {
          console.error("connectServiceWorker failed:", e);
          return null;
        });
        console.log("RELOAD DEBUG: connectServiceWorker returned client:", !!client);
      } else {
        console.error("Service worker ready but target worker is missing");
      }
    }
    if (!client) {
      console.warn("Could not connect to service worker, running without Peerbit sync.");
      let fallbackApp = Elm.Main.init({ flags: 
        { storedRonMaybe : null
        , darkTheme: window.matchMedia('(prefers-color-scheme: dark)').matches
        , notifPermission : await LocalNotifications.checkPermissions()
        , launchTime : Date.now()
        }
      });
      elmStarted(fallbackApp);
      updateLoadInfo("App loaded (offline mode)");
      // Remove the pre-js class so the app becomes visible
      document.body.classList.remove("pre-js");
      const loadInfo = document.getElementById("load-info");
      if (loadInfo) loadInfo.style.display = "none";
      return;
    }
    let peer = await PeerbitCanonicalClient.create(client, { adapters: [minderLogAdapter] });
    startPortKeepAlive(client);
    updateLoadInfo("Opening MinderLog");
    let proxy: MinderLogProxy | undefined;
    let result: any;
    console.log("RELOAD DEBUG: storedProgramAddress is:", storedProgramAddress);

    // ---- Appends, acknowledgement and reconnect -------------------------------
    // An append only counts as stored once the service worker broadcasts it
    // back. If that does not happen, the browser has probably stopped the
    // worker; the page reconnects, reopens the program and sends the op again.
    // Ops that still cannot be appended are kept and reported, never dropped.
    let app: any;
    let lastHeardFromSw = Date.now();
    let reconnecting: Promise<void> | undefined;
    let flushing: Promise<void> | undefined;
    const pending: { address?: string; ops: string[] } = { ops: [] };
    const encoder = new TextEncoder();

    setInboundListener(() => { lastHeardFromSw = Date.now(); });

    const loadPendingOps = async (): Promise<void> => {
      try {
        const res = await Preferences.get({ key: PENDING_OPS_KEY });
        const parsed = res.value ? JSON.parse(res.value) : undefined;
        if (parsed && typeof parsed.address === "string" && Array.isArray(parsed.ops)) {
          pending.address = parsed.address;
          pending.ops = parsed.ops.filter((op: unknown) => typeof op === "string" && op.length > 0);
        }
      } catch (error) {
        console.error("Could not read pending ops; continuing without them.", error);
      }
    };
    // Only removes the stored record when it belongs to the current program, so
    // ops saved for another program stay in storage for that program.
    const savePendingOps = async (): Promise<void> => {
      try {
        if (pending.ops.length > 0) {
          await Preferences.set({ key: PENDING_OPS_KEY, value: JSON.stringify(pending) });
          return;
        }
        const res = await Preferences.get({ key: PENDING_OPS_KEY });
        const parsed = res.value ? JSON.parse(res.value) : undefined;
        if (parsed && parsed.address === pending.address) {
          await Preferences.remove({ key: PENDING_OPS_KEY });
        }
      } catch (error) {
        console.error("Could not save pending ops.", error);
      }
    };
    const opsInLog = async (): Promise<string[]> => {
      if (!proxy) return [];
      const decoder = new TextDecoder();
      const ops: string[] = [];
      for (const entry of await proxy.log.toArray()) {
        const value = await Promise.resolve(entry.getPayloadValue());
        if (value instanceof Uint8Array) ops.push(decoder.decode(value));
        else if (typeof value === "string") ops.push(value);
      }
      return ops;
    };

    // Reconnect to the service worker and reopen the current program. The
    // connect message starts the worker if the browser has stopped it.
    const openHost = async (): Promise<void> => {
      const oldProxy = proxy;
      proxy = undefined;
      // Closing talks to the worker, which may be gone. Do not wait on that.
      await withTimeout(Promise.resolve(oldProxy?.close()), 1_000, "close timed out")
        .catch(() => console.warn("The old channel did not close within 1 s. The service worker was probably stopped."));
      const registration = await navigator.serviceWorker.getRegistration();
      const swTarget = navigator.serviceWorker.controller || registration?.active;
      if (!swTarget) throw new Error("No service worker to connect to");
      const nextClient = await connectServiceWorker({ serviceWorker: swTarget, timeoutMs: 30_000 });
      if (!nextClient) throw new Error("Connecting to the service worker failed");
      client = nextClient;
      peer = await PeerbitCanonicalClient.create(client, { adapters: [minderLogAdapter] });
      startPortKeepAlive(client);
      if (!storedProgramAddress) throw new Error("No program address to reopen");
      const reopened = await peer.open(storedProgramAddress);
      proxy = reopened?.proxy || reopened;
      lastHeardFromSw = Date.now();
      attachSyncListener();
    };

    // The ops text last handed to Elm, so that an unchanged log is not sent again.
    let lastSentOps = "";
    let refreshing: Promise<void> | undefined;
    let refreshQueued = false;
    // Bring the list up to date from the log. One read runs at a time, and events
    // that arrive during a read collapse into a single later read.
    const refreshFromLog = async (): Promise<void> => {
      if (refreshing) {
        refreshQueued = true;
        return refreshing;
      }
      refreshing = (async () => {
        do {
          refreshQueued = false;
          const opText = (await opsInLog()).join("❃");
          if (opText === lastSentOps) continue;
          lastSentOps = opText;
          if (opText && app?.ports.replicatorIn) {
            console.log("SENDING LOG TO ELM:", opText.length);
            app.ports.replicatorIn.send(opText);
          }
        } while (refreshQueued);
      })().finally(() => {
        refreshing = undefined;
      });
      return refreshing;
    };
    // Runs on the proxy's events. "change" is our own broadcast of an append made
    // through this page. "join" is the worker reporting that entries were joined
    // into the log, which is what another device's entries look like.
    // "replication:change" fires many times while replication is in progress.
    const onSyncChange = (): void => {
      void refreshFromLog().catch((error) => console.warn("Could not refresh the list from the log.", error));
    };
    // Attached again after every reconnect, to the proxy that is current then.
    const attachSyncListener = (): void => {
      if (!proxy) return;
      proxy.events.addEventListener("change", onSyncChange);
      proxy.events.addEventListener("join", onSyncChange);
      proxy.events.addEventListener("replication:change", onSyncChange);
    };

    // Three attempts: at once, after 1 s and after 3 s.
    const reconnect = (): Promise<void> => {
      if (!reconnecting) {
        reconnecting = (async () => {
          for (const delayMs of [0, 1_000, 3_000]) {
            if (delayMs > 0) {
              await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
            }
            try {
              await openHost();
              console.log("Reconnected to the service worker");
              return;
            } catch (error) {
              console.error("Reconnecting to the service worker failed:", error);
            }
          }
          throw new Error("Could not reconnect to the service worker");
        })().finally(() => {
          reconnecting = undefined;
        });
      }
      return reconnecting;
    };

    // Set when the log must be read before the next append: after a reconnect,
    // or at startup with ops saved by an earlier session. An append that timed
    // out may have landed after all, and resending it would duplicate it. The
    // log is not read at other times, because on a channel whose worker is gone
    // that read would itself hang.
    let needsLogRead = false;

    // Send the queued ops in order. One flush runs at a time.
    const flushPendingOps = (): Promise<void> => {
      if (!flushing) {
        flushing = (async () => {
          let known: Set<string> | undefined;
          let reconnects = 0;
          while (pending.ops.length > 0) {
            const op = pending.ops[0];
            try {
              if (!proxy) {
                await reconnect();
                needsLogRead = true;
              }
              if (needsLogRead) {
                known = new Set(await opsInLog());
                needsLogRead = false;
              }
              if (!known || !known.has(op)) {
                const appendFn = proxy ? (proxy as any).append : undefined;
                if (!appendFn) throw new Error("No path to append to the log");
                await appendFn(encoder.encode(op));
                known?.add(op);
              }
              pending.ops.shift();
            } catch (error) {
              if (error instanceof AppendAckTimeoutError && reconnects < 3) {
                reconnects += 1;
                await reconnect();
                needsLogRead = true;
                continue;
              }
              throw error;
            } finally {
              await savePendingOps();
            }
          }
        })().finally(() => {
          flushing = undefined;
        });
      }
      return flushing;
    };

    const sendOps = async (ops: string[]): Promise<void> => {
      pending.ops.push(...ops);
      await savePendingOps();
      do {
        await flushPendingOps();
      } while (pending.ops.length > 0);
    };

    const reportAppendFailure = (error: unknown): void => {
      const entry = pending.ops.length === 1 ? "entry" : "entries";
      const kept = pending.ops.length === 1 ? "It is" : "They are";
      console.error(`Could not save ${pending.ops.length} ${entry} to the log. ${kept} kept and will be retried.`, error);
      try {
        app?.ports.toastPort?.send(`Could not save ${pending.ops.length === 1 ? "an" : pending.ops.length} ${entry}. ${kept} kept and will be retried.`);
      } catch {
        // The toast port is optional.
      }
    };

    // A message posted through the controller resets the service worker's idle
    // timer, unlike messages on the page's channel. It is sent while the tab is
    // hidden too, so a tab in the background stays reachable for other devices.
    // The worker extends its own lifetime on each message, because timers in a
    // hidden tab are throttled and may fire only once a minute.
    const keepServiceWorkerAlive = (): void => {
      navigator.serviceWorker?.controller?.postMessage({ op: SW_KEEPALIVE_OP });
    };

    await loadPendingOps();
    if (pending.ops.length > 0) needsLogRead = true;
    setInterval(keepServiceWorkerAlive, SW_KEEPALIVE_MS);

    // A page that stays open has no other way to notice that the browser gave it
    // a different worker, which is what an update does, or stopped the old one.
    // Its channel just goes quiet: the list stays as it was, the keep-alive keeps
    // the new worker alive with no program in it, and nothing is served to other
    // devices. The page would only find out on its next append or on returning
    // to the foreground.
    // The browser reports a change of controller. And every thirty seconds the
    // page asks its worker for the log's length, which only works while this
    // page's channel and the program are alive. Either one means reconnect.
    let hadController = Boolean(navigator.serviceWorker.controller);
    // True until the program has been opened for the first time. The startup
    // handles a dead channel itself, by bounding its open and reconnecting.
    // A worker replacement during the startup ends that wait at once.
    let startupOpen = true;
    let endStartupWait: (() => void) | undefined;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      // The first controller of a page is the one it just connected to.
      if (!hadController) {
        hadController = true;
        return;
      }
      if (startupOpen) {
        console.log("The service worker was replaced during startup; the startup will reconnect.");
        endStartupWait?.();
        return;
      }
      console.log("The service worker was replaced; reconnecting.");
      void reconnect().then(() => refreshFromLog()).catch(reportAppendFailure);
    });
    // Nothing in here may throw: an uncaught error on this page is shown as a
    // modal alert, which blocks everything until it is dismissed.
    setInterval(() => {
      if (!proxy || reconnecting) return;
      void (async () => {
        try {
          // Whether the log holds a given hash. The address is a well-formed
          // hash the log will not have as an entry, so the answer is a plain
          // false after a round trip that only succeeds while the channel works.
          const answer = storedProgramAddress ? proxy.log.has(storedProgramAddress) : proxy.log.toArray();
          await withTimeout(answer, LIVENESS_TIMEOUT_MS, "No answer from the service worker");
          lastHeardFromSw = Date.now();
        } catch (error) {
          console.warn("The service worker did not answer; reconnecting.", error);
          await reconnect();
          await refreshFromLog();
        }
      })().catch(reportAppendFailure);
    }, LIVENESS_CHECK_MS);
    // Coming back to the foreground is the one moment the page can count on
    // after it has been hidden or frozen: reconnect if the channel went quiet,
    // send anything still pending, then bring the list up to date.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      void (async () => {
        if (Date.now() - lastHeardFromSw >= SW_SILENCE_MS) {
          console.log("Nothing heard from the service worker for a while; reconnecting.");
          await reconnect();
        }
        if (pending.ops.length > 0) await flushPendingOps();
        await refreshFromLog();
      })().catch(reportAppendFailure);
    });
    
    async function startFromScratch() {
      updateLoadInfo("Starting from scratch...");
      await Preferences.remove({ key: PROGRAM_ADDRESS_KEY }).catch(() => {});
      await Preferences.remove({ key: 'appData' }).catch(() => {});
      await Preferences.remove({ key: 'minder-alpha-passphrase' }).catch(() => {});
      storedProgramAddress = undefined;
      programAddressFromUrl = false;
      const dialogRes = await Dialog.prompt({ 
        title: 'New Profile', 
        message: 'Choose a secret passphrase for your new Minder profile. Use the same passphrase on your other devices to sync.' 
      });
      const value = dialogRes.value;
      const cancelled = dialogRes.cancelled;
      if (cancelled || !value || value.trim() === "") {
        showLoadError("No profile found", "You don't have a Minder profile yet. Create one to start saving your tasks.", "Start from Scratch", startFromScratch);
        return;
      }
      await Preferences.set({ key: 'minder-alpha-passphrase', value });
      const programId = await sha256Bytes("minder:" + value);
      try {
        result = await peer.open(new MinderLog({ id: programId }), { create: true } as CanonicalOpenOptions<MinderLog> & { create?: boolean });
        continueAfterOpen(result);
      } catch (err) {
        console.error("Peerbit host open fresh MinderLog failed:", err);
        showLoadError("Could not load your profile", "Minder could not open the saved program. This can happen if it was never saved, or after storage was cleared.", "Start from Scratch", startFromScratch);
      }
    }

    try {
      if (storedProgramAddress) {
        console.log("RELOAD DEBUG: Opening stored address:", storedProgramAddress);
        if (programAddressFromUrl) {
          // A shared address has no local copy to fall back on, and the remote
          // block fetch can wait indefinitely when nobody is serving the
          // program. Bound the whole open here and report it as not found.
          const stillLooking = setTimeout(() => {
            updateLoadInfo("Still looking for the shared program. The other device has to be online.");
          }, URL_SHARE_STILL_LOOKING_MS);
          try {
            result = await withTimeout(
              peer.open(storedProgramAddress, { timeout: URL_SHARE_OPEN_TIMEOUT_MS }),
              URL_SHARE_OPEN_TIMEOUT_MS,
              `Timed out opening shared program ${storedProgramAddress}`,
            );
          } finally {
            clearTimeout(stillLooking);
          }
        } else {
          // Opening a locally held program usually takes a second or two, but it
          // talks to the network and has taken half a minute. Say so after 10 s.
          // The call never returns at all if the channel dies under it, which is
          // what a worker replacement does, so it is bounded and, if it fails,
          // tried again on a fresh connection.
          for (let attempt = 1; ; attempt += 1) {
            const stillStarting = setTimeout(() => {
              updateLoadInfo("Starting the Peerbit host. This can take a moment on a slow connection.");
            }, URL_SHARE_STILL_LOOKING_MS);
            // Ends early if the worker is replaced under it.
            const replaced = new Promise<never>((_, reject) => {
              endStartupWait = () => reject(new Error("The service worker was replaced"));
            });
            try {
              result = await withTimeout(
                Promise.race([peer.open(storedProgramAddress), replaced]),
                STORED_OPEN_TIMEOUT_MS,
                `Timed out opening the stored program ${storedProgramAddress}`,
              );
              break;
            } catch (error) {
              if (attempt >= 3) throw error;
              console.warn("Opening the stored program failed; reconnecting to try again.", error);
              await reconnect();
              // The reconnect has opened the program on the new connection.
              result = proxy;
              break;
            } finally {
              endStartupWait = undefined;
              clearTimeout(stillStarting);
            }
          }
        }
        console.log("RELOAD DEBUG: Opened stored address result:", result);
      } else if (programAddressFromUrl) {
        console.log("RELOAD DEBUG: Opening URL address:", storedProgramAddress);
        result = await peer.open(storedProgramAddress as string);
        console.log("RELOAD DEBUG: Opened URL address result:", result);
      } else {
        const passphrase = await readPassphraseSilently();
        if (passphrase) {
          console.log("RELOAD DEBUG: Opening new MinderLog derived from passphrase");
          const programId = await sha256Bytes("minder:" + passphrase);
          console.log("RELOAD DEBUG: programId derived from passphrase:", programId);
          result = await peer.open(new MinderLog({ id: programId }), { create: true } as CanonicalOpenOptions<MinderLog> & { create?: boolean });
          console.log("RELOAD DEBUG: Opened new MinderLog result:", result);
        } else {
          console.log("RELOAD DEBUG: No profile found, showing start screen");
          showLoadError("No profile found", "You don't have a Minder profile yet. Create one to start saving your tasks.", "Start from Scratch", startFromScratch);
          return;
        }
      }
      continueAfterOpen(result);
    } catch (e: any) {
      if (programAddressFromUrl) {
        console.error("Failed to open program address from URL:", storedProgramAddress, e?.stack || e);
        showLoadError("Could not open shared program", `The program ${storedProgramAddress} could not be loaded from the other browser. Is it online? Reload to retry.`, "Start from Scratch", startFromScratch);
        return;
      }
      console.warn("Failed to open stored program address", e?.stack || e);
      showLoadError("Could not load your profile", "Minder could not open the saved program. This can happen if it was never saved, or after storage was cleared.", "Start from Scratch", startFromScratch);
      return;
    }
    
    async function continueAfterOpen(result: any) {
      if (result?.address) {
        const programAddress = result.address.toString();
        await Preferences.set({ key: PROGRAM_ADDRESS_KEY, value: programAddress }).catch(() => {});
        // Remember it for this page too, so a reconnect can reopen the program.
        // A profile created with Start from Scratch never set it before.
        storedProgramAddress = programAddress;
        console.log("RELOAD DEBUG: Program address is:", programAddress);
        // Surface the program address so it can be shared with another browser
        // via ?program=<address> (cross-browser sync).
        const shareUrl = `${window.location.origin}${window.location.pathname}?program=${encodeURIComponent(programAddress)}${window.location.hash}`;
        updateLoadInfo(`Peerbit host ready — program: ${programAddress}`);
        console.log("RELOAD DEBUG: Share URL for other browser:", shareUrl);
      }
      proxy = result?.proxy || result;
      startupOpen = false;
      lastHeardFromSw = Date.now();

      // Ops saved for a different program stay in storage for that program.
      const openedAddress = result?.address ? result.address.toString() : storedProgramAddress;
      if (pending.address !== openedAddress) {
        pending.address = openedAddress;
        pending.ops = [];
      }
      try {
        await flushPendingOps();
      } catch (error) {
        reportAppendFailure(error);
      }

      // URL-share (cross-browser): the program address must actually deliver its
      // data via peering. If nothing at all arrives, the address effectively does
      // not exist: show the error instead of a silently blank list, which would
      // look like an implicit fresh program. Once entries have started to arrive,
      // keep waiting while their number keeps growing. Whatever has arrived when
      // the wait ends is shown; later arrivals are picked up by the join listener.
      if (programAddressFromUrl && proxy) {
        const startedAt = Date.now();
        const latestAt = startedAt + URL_SHARE_DATA_MAX_WAIT_MS;
        let waitUntil = startedAt + URL_SHARE_DATA_WAIT_MS;
        let entries = await proxy.log.toArray();
        while (Date.now() < Math.min(waitUntil, latestAt)) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          const next = await proxy.log.toArray();
          if (next.length > entries.length) {
            waitUntil = Date.now() + URL_SHARE_DATA_IDLE_MS;
          }
          entries = next;
          console.log("URL-SHARE: waiting for replicated data, entries:", entries.length);
          updateLoadInfo(
            entries.length === 0
              ? "Found the shared program. Waiting for its entries."
              : `Received ${entries.length} ${entries.length === 1 ? "entry" : "entries"} of the shared program so far. Still receiving.`,
          );
        }
        if (entries.length === 0) {
          console.warn("URL-SHARE: no data within", URL_SHARE_DATA_WAIT_MS, "ms; program address does not exist from the receiver's perspective");
          showLoadError("Could not open shared program", `The program ${storedProgramAddress} could not be loaded from the other browser. Is it online? Reload to retry.`, "Start from Scratch", startFromScratch);
          return;
        }
      }

      let allOpsText: string | undefined;
      if (proxy) {
        const entries = await proxy.log.toArray();
        console.log("RELOAD: PROXY LOG TOARRAY LENGTH:", entries.length);
        const decoder = new TextDecoder();
        const ops: string[] = [];
        for (const entry of entries) {
          const value = await Promise.resolve(entry.getPayloadValue());
          if (value instanceof Uint8Array) ops.push(decoder.decode(value));
          else if (typeof value === "string") ops.push(value);
        }
        allOpsText = ops.join("❃");
        lastSentOps = allOpsText;
        console.log("RELOAD: ALL OPS TEXT LENGTH:", allOpsText.length, "OPS COUNT:", ops.length, "PREVIEW:", allOpsText.slice(0, 100));
        updateLoadInfo("Peerbit host ready");
      }

      updateLoadInfo("Starting Elm app");
      app = Elm.Main.init({ flags: 
          { storedRonMaybe : null // Phase 1: do not migrate old Preferences data; Peerbit is the source of truth
          , darkTheme: window.matchMedia('(prefers-color-scheme: dark)').matches
          , notifPermission : await LocalNotifications.checkPermissions()
          , launchTime : Date.now()
          }
      });
      (window as any).app = app;

      if (app.ports.replicatorOut) {
        app.ports.replicatorOut.subscribe(function(data: string) {
          console.log("REPLICATOR OUT RECEIVED:", data);
          const ops = data.split("❃").filter((op: string) => op.length > 0);
          // sendOps waits for each append to be acknowledged and reconnects
          // when one is not. Ops it cannot place are kept and reported.
          void sendOps(ops).catch(reportAppendFailure);
        });
      }

      if (proxy) {
        if (allOpsText && app.ports.replicatorIn) {
          const opsToSend = allOpsText;
          setTimeout(() => {
            // Skip it if a refresh has already sent something newer in the meantime.
            if (app.ports.replicatorIn && lastSentOps === opsToSend) {
              console.log("SENDING INITIAL STORED OPS TO ELM:", opsToSend.slice(0, 50));
              app.ports.replicatorIn.send(opsToSend);
            }
          }, 100);
        }
        // Live cross-tab & replication sync
        attachSyncListener();
      }

      elmStarted(app);
      document.body.classList.remove("pre-js");
      const loadInfo = document.getElementById("load-info");
      if (loadInfo) loadInfo.style.display = "none";
    }

}
startElmApp();

async function installTaskPorts() {
  
  TaskPort.install({ logCallErrors: true, logInteropErrors: false });
  await attachODDElmLibrary();
  registerPreferencesTaskPorts();
  registerNotificationTaskPorts();
  TaskPort.register("changePassphrase", () => getPassphrase(true));
  TaskPort.register("requestNotificationPermission", LocalNotifications.requestPermissions)
  TaskPort.register("ionInputSetFocus", (id : string) => document?.getElementById(id)!.setFocus())
  TaskPort.register("dialogPrompt", Dialog.prompt)
}

function elmStarted(app) {
    console.log(minderAsciiLogo);
    // hide the splash screen
    SplashScreen.hide().catch((err) => {
        console.log("No Capacitor splash screen to hide.");
    });

    // Try to make storage persistent
    if (navigator.storage && navigator.storage.persist)
    navigator.storage.persist().then(granted => {
      if (granted)
        console.log("Storage will not be cleared except by explicit user action");
      else
        console.log("Storage may be cleared by the UA under storage pressure.");
    });


    // FLASH OR TOAST
    app.ports.toastPort.subscribe(function(data) {

        // Workaround for https://github.com/ionic-team/pwa-elements/issues/34
        // (Line breaks are ignored and replaced with spaces)
        //let reformatted = data.replace(/(?:\r\n|\r|\n)/g, " — ");

        try {
          Toast.show({ text: data, duration: "short"}).then();
        //console.log("Toast: "+data)
        } catch (e) {
          console.error("Failed to show Toast!", e)
        }
        
    });

    app.ports.ns_notify.subscribe(scheduleNotifications);


      // Clipboard.write({
      //   string: "Hello, Moto"
      // });

      App.addListener('appStateChange', ({ isActive }) => {
        detectDarkMode();
        Toast.show({ text: ("App became " + (isActive ? "active!" : "inactive.")), duration: "short"}).then();
      });
      
      App.addListener('appUrlOpen', data => {
        console.log('App opened with URL:', data);
      });
      
      App.addListener('appRestoredResult', data => {
        console.log('Restored state:', data);
      });
      
      const checkAppLaunchUrl = async () => {
        const url = await App.getLaunchUrl();
      
        console.log('App opened with URL: ' + url);
      };
      Toast.show({ text: window.location.href, duration: "short"}).then();
      try {
        //attachOrbit(app);
        //attachODDManual(app);
      } catch (problemWithOrbit)
      {
        console.error("Failed to attach Orbit to Elm!", problemWithOrbit)
      }

}  
//loadIonicElements(window);
loadPwaElements(window);




async function getPassphrase(shouldReset) {
    const getPassphraseResult = await Preferences.get({ key: 'minder-alpha-passphrase' });
    var storedPassphrase = getPassphraseResult.value;

    const notPreviouslySet = storedPassphrase == null || storedPassphrase == ""

    if (notPreviouslySet || shouldReset) {
        const fallbackPassphrase = storedPassphrase ? ("tester" + Math.floor(Math.random()*1000)) : storedPassphrase

        const { value, cancelled } = await Dialog.prompt({
          title: 'New Device',
          message: "Enter a secret account passphrase to begin storing your data. If you've already got data in Minder on some other device, be sure to use the same passphrase here, and it will eventually sync over.",
        });

        const newPassphrase = cancelled ? fallbackPassphrase : value

        storedPassphrase = newPassphrase ? newPassphrase : fallbackPassphrase;
        Toast.show({ text: `Storing new passphrase: ${storedPassphrase}`, duration: "short"}).then();
        await Preferences.set({
          key: 'minder-alpha-passphrase',
          value: storedPassphrase,
        });
        return storedPassphrase;
    } else {
      Toast.show({ text: `Loading account: ${storedPassphrase}`, duration: "short"}).then();
      return storedPassphrase;
    }
}

async function attachOrbit(elmApp) {
    // OrbitDB/IPFS integration is defunct — stubbed out
    console.log("OrbitDB: skipped (defunct)")
}


async function attachODDManual(elmApp) {
  // ODD SDK (Fission) is defunct — stubbed out
  console.log("ODD SDK: skipped (Fission is defunct)")
}

async function attachODDElmLibrary() {
  // Fission/webnative is defunct — stubbed out
  console.log("webnative-elm: skipped (Fission is defunct)")
}

// FLIP ANIMATIONS
// Requires patch to ~/.elm/0.19.1/packages/elm/browser/1.0.2/src/Elm/Kernel/Browser.js
// in function _Browser_makeAnimator(model, draw)
// only in nested function updateIfNeeded(), change this line:
// : ( _Browser_requestAnimationFrame(updateIfNeeded), flipDraw(model), __4_EXTRA_REQUEST );
// and add function flipDraw(modelIn) {window.flipping.read();draw(modelIn);window.afterDraw();}
//import Flipping from 'flipping/lib/adapters/web';
//compare to:
import Flipping from 'flipping/lib/adapters/css';

(window as any).flipping = new Flipping({duration:300});

(window as any).afterDraw = async () => {
  
  //for normal updates
  (window as any).flipping.flip()
  
  //for delayed updates
  //requestAnimationFrame(async () => await (window as any).flipping.flip());
}

