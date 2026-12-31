# Agent Notes

## Running Playwright on Guix

The default Playwright/MCP setup tries to download browser binaries and expects Chrome at `/opt/google/chrome/chrome`. On Guix, downloaded binaries often fail because of FHS/dependency mismatches, and the Google Chrome path is not present.

Use the system Chromium installed via Guix instead:

- Install: `guix install chromium`
- Typical binary location: `/home/adroit/.guix-profile/bin/chromium`
- Launch Playwright with `executablePath` pointing at that binary:

```javascript
import { chromium } from 'playwright';

const browser = await chromium.launch({
  headless: false, // or true
  executablePath: '/home/adroit/.guix-profile/bin/chromium',
});
```

Notes:
- The Playwright MCP plugin (`/playwright`) may still look for the default Chrome path; for ad-hoc QA use a standalone Node script with `playwright` directly.
- `headless: true` works with the system Chromium for simple DOM inspection, but some Ionic/custom-element interactions may behave differently than in a headed run. Use headed mode when debugging shadow-DOM or custom-element inputs.
- Keep a temporary directory such as `/tmp/playwright-qa/` for throwaway scripts and screenshots.

## Peerbit Persistence in Browser

- The browser build of `@peerbit/any-store` defaults to `MemoryStore` unless `directory` is passed to `Peerbit.create`.
- Pass a directory string (e.g., `directory: "minder-peerbit"`) to switch to `OPFSStore` and survive page reloads.
- When using a directory, copy the OPFS worker asset from `@peerbit/any-store-opfs/dist/assets/opfs/` into `www/vite-extra-assets/peerbit/opfs/` so Vite serves it at `/peerbit/opfs/opfs.worker.min.js`.

## Peerbit Program Addressing

- A program address that comes from a `?program=` URL parameter or from stored preferences implies existing data. If that data cannot be found through peering, show an explicit "not found" error. Never create a program implicitly and never show an empty list in its place.
- The only time a program may be created from scratch is an explicit "Start from Scratch" action.
- An entry the user has added must survive a service worker cold start (a browser restart, or the browser stopping an idle SW) and must never be dropped without an error.
- Every device holds the whole log: the program is opened with a fixed replication range from 0 to the domain's maximum. Do not open it with `replicate: true`, which gives each device only a share, or with `factor: "all"`, which fails in the current packages.

## List Freshness

- The task list must show entries replicated from other devices without the tab being in the foreground, and without a reload.
- If the platform makes that impossible (a hidden or frozen tab), returning to the foreground must trigger a check of the log and an update of the list.
- The worker tells its pages when a program's log changes: a one-second watch on the entry count, and a `0xff 0x05` notice on which the page re-reads the log. Do not rely on the proxy's replication events for this. They do not reliably follow an entry from another device, and the shared log has no join or append event.
- When testing a cold start, make sure the worker was really stopped. Unregistering it and reloading the page no longer does that. The procedure is in `docs/peerbit-learnings.md`.
- A page must notice when the browser replaces or stops its worker, and reconnect. It reconnects on `controllerchange` and checks its channel every fifteen seconds. Do not remove either.
- The worker must not hold more than one pending `waitUntil`, and must release it when a page reports a waiting successor. A pending lifetime extension keeps a new build's worker from activating.
- A handler in `www/index.ts` must never let an error escape. On `master` and the fix branches an uncaught error becomes a modal alert that blocks everything until it is dismissed. `upgrade/peerbit` shows a toast instead.
