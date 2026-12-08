// Farero (ADES.md, Farero): an Electron Desktop in front of a local service. The service is two launchd jobs,
// com.farero.app.<id> (the app host) and com.farero.runtime.<id> (the runtime that runs the agents), both under
// ~/Library/Application Support/farero/runtime, with KeepAlive.
//
// A plain quit (Cmd-Q, the quit Apple event) closes Desktop only; the service keeps running and keeps farero.db open.
// Only the tray's "Quit Farero" stops it, through the host's own `service stop`. reset() therefore runs that same
// command after Desktop has quit, waits until no process runs from the managed runtime, and only then lets the profile
// reset move the benchmark state aside. Desktop's next launch runs `service ensure`, which starts both jobs again, so
// they start after launch() set the block's replay variables in launchd.
//
// The managed install (runtime/), its identity files and the login stay where they are: they are not benchmark state.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Adapter, AdapterContext } from "../core/contracts.ts";
import { click, isRealRun, killPids, mainPid, moveAside, pause, pidsFor, press, quitApp, runTool, waitForText, waitGone } from "./macos.ts";
import { profileAdapter } from "./profile.ts";

const DATA_DIR = "~/Library/Application Support/farero";
const RUNTIME_DIR = `${DATA_DIR}/runtime`;
const DESKTOP_APP = "/Applications/Farero.app";
const QUIT_TIMEOUT_MS = 15_000;
const SERVICE_STOP_TIMEOUT_MS = 60_000;

const base = profileAdapter({
  id: "farero",
  name: "Farero",
  family: "EL-SDK",
  agents: ["claude"],
  appName: "Farero",
  bundleId: "ai.farero.desktop",
  drive: "keys",
  dataDirs: [],
  launchAgents: [],
  vendorDirs: [RUNTIME_DIR],
  teamId: "3RC6Y6V9VU",
  timed: {
    launch: [{ kind: "open", bundleId: "ai.farero.desktop" }],
    newThread: [{ kind: "keys", combo: "cmd+t" }],
    send: [{ kind: "enter" }],
  },
});

function expand(path: string, home: string): string {
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

// The host's own CLI, resolved the way Desktop resolves it (packages/desktop/src/managed-controller.ts in Farero):
// the active app version from runtime/installation.json, its runtime id from the release receipt.
function hostCommand(home: string): { node: string; entry: string; dataDir: string } {
  const dataDir = expand(DATA_DIR, home);
  const root = join(dataDir, "runtime");
  const installation = JSON.parse(readFileSync(join(root, "installation.json"), "utf8")) as {
    activeApp?: { version?: string };
  };
  const version = installation.activeApp?.version;
  if (version === undefined || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Farero: no active app version");
  const receipt = JSON.parse(readFileSync(join(root, "releases", version, "release.json"), "utf8")) as {
    runtime?: { id?: string };
  };
  const runtimeId = receipt.runtime?.id;
  if (runtimeId === undefined || !/^[a-f0-9]{16}$/.test(runtimeId)) throw new Error("Farero: no runtime id");
  return {
    node: join(root, "runtimes", runtimeId, "host.noindex", "Farero.app", "Contents", "MacOS", "Farero"),
    entry: join(root, "releases", version, "farero", "bin", "cli.js"),
    dataDir,
  };
}

// The service stops first. `service stop` records the stop intent, so while it is down Desktop's reconnect (`service
// ensure`) starts nothing and the app host's supervisor is gone, so nothing relaunches Desktop in tray mode
// (2026-11-23: with Desktop quit first, the supervisor relaunched it as a hidden `--tray` process within seconds, and
// the next quit Apple event failed with -600). A hidden tray Desktop does not answer the quit event, so what is left
// gets TERM, which Farero treats as an outside end. The harness's next `open -b` runs Desktop's explicit open, which
// records the start intent and starts both jobs.
// The service is what launchd started from the managed runtime (ppid 1) and everything under it. A `farero` CLI a
// person runs (2026-11-23: `farero nosleep 4h` held its window in the foreground) also executes from the runtime
// folder but is not the service, and waiting for it stopped two blocks.
function servicePids(ctx: AdapterContext): number[] {
  const runtime = expand(RUNTIME_DIR, ctx.home);
  const rows = runTool(ctx, ["ps", "-axo", "pid=,ppid=,command="])
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! }));
  const parent = new Map(rows.map((row) => [row.pid, row.ppid]));
  const roots = new Set(rows.filter((row) => row.ppid === 1 && row.command.startsWith(runtime)).map((row) => row.pid));
  const underRoot = (pid: number): boolean => {
    for (let current: number | undefined = pid, depth = 0; current !== undefined && current > 1 && depth < 64; depth++) {
      if (roots.has(current)) return true;
      current = parent.get(current);
    }
    return false;
  };
  return rows.filter((row) => underRoot(row.pid)).map((row) => row.pid);
}

async function stopService(ctx: AdapterContext): Promise<void> {
  if (ctx.dryRun) {
    runTool(ctx, ["<farero host>", "service", "stop", "--data-dir", DATA_DIR]);
  } else {
    const host = hostCommand(ctx.home);
    runTool(ctx, [host.node, host.entry, "service", "stop", "--data-dir", host.dataDir]);
    const serviceLeft = await waitGone(ctx, servicePids(ctx), SERVICE_STOP_TIMEOUT_MS);
    if (serviceLeft.length > 0) throw new Error(`Farero service did not stop: pids ${serviceLeft.join(",")}`);
  }
  const running = await pidsFor(ctx, { bundlePaths: [DESKTOP_APP] });
  if (running.length === 0) return;
  try {
    quitApp(ctx, DESKTOP_APP);
  } catch (error) {
    ctx.log(`farero: quit event not taken (${error instanceof Error ? error.message : String(error)}); sending TERM`);
  }
  await closeDesktop(ctx, running);
}

async function closeDesktop(ctx: AdapterContext, pids?: number[]): Promise<void> {
  const running = pids ?? (await pidsFor(ctx, { bundlePaths: [DESKTOP_APP] }));
  let left = await waitGone(ctx, running, QUIT_TIMEOUT_MS);
  if (left.length > 0) {
    try {
      runTool(ctx, ["kill", "-TERM", ...left.map(String)]);
    } catch {
      // A helper can exit with its main process between the read and the signal; the wait below decides.
    }
    left = await waitGone(ctx, left, QUIT_TIMEOUT_MS);
  }
  if (left.length > 0) killPids(ctx, left);
}

// The session log ends a moment before Farero settles the turn. A prompt pasted into a new chat while Farero settles
// another chat's turn can be dropped (2026-11-23, Farero 1.241.0: seed thread 2/2 never reached Farero in three smoke
// runs; by hand 1 of 12 sends was lost when it landed about 2 s after the previous send). waitDone() therefore also
// waits until Farero's own store shows no turn in flight, read-only, then lets the window redraw. Untimed: A3 step 5
// and the seeds only.
const SETTLE_TIMEOUT_MS = 20_000;
const SETTLE_REDRAW_MS = 1_500;
const RELAUNCH_DRAIN_TIMEOUT_MS = 240_000;

async function waitFareroIdle(ctx: AdapterContext, timeoutMs = SETTLE_TIMEOUT_MS): Promise<string> {
  const { Database } = await import("bun:sqlite");
  const db = new Database(join(expand(DATA_DIR, ctx.home), "farero.db"), { readonly: true });
  try {
    const busy = db.query(
      "SELECT count(*) AS n FROM turns WHERE outcome IN ('reserved','running')",
    );
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      if ((busy.get() as { n: number }).n === 0) {
        await new Promise((done) => setTimeout(done, SETTLE_REDRAW_MS));
        return `farero settled in ${Date.now() - startedAt} ms`;
      }
      await new Promise((done) => setTimeout(done, 250));
    }
    return `farero still busy after ${timeoutMs} ms`;
  } finally {
    db.close();
  }
}

// Object.assign keeps the profile adapter itself (its registration and its profile getters), as claude-desktop.ts does.
const profileReset = base.reset.bind(base);
const profileQuit = base.quit.bind(base);
const profileBeforeQuit = base.beforeQuit?.bind(base);
const profileWaitDone = base.waitDone.bind(base);
// Setup only (seeds, A4, A7, A10). The stopwatch runs timed.newThread itself. Right after a turn, Cmd+T took over a
// second to draw the new chat (smoke frames 2026-11-23, 20:00:12 to 20:00:13), so a fixed click landed in the old chat
// and the seed paste reached no field. Here the click waits for the new chat's empty transcript.
const THREAD_RECT = { x: 345, y: 140, w: 1180, h: 760 };
const COMPOSER_POINT = { x: 720, y: 940 };
export const farero: Adapter = Object.assign(base, {
  async newThread(ctx: AdapterContext): Promise<void> {
    isRealRun(ctx);
    const pid = ctx.dryRun ? 0 : ((await mainPid(ctx, { bundlePaths: [DESKTOP_APP] })) ?? 0);
    await press(ctx, pid, "cmd+t");
    // The workspace's first chat is empty too, so its text alone does not prove the new tab is drawn.
    await pause(ctx, 1_500);
    if (!(await waitForText(ctx, pid, THREAD_RECT, "No messages yet", 15))) {
      throw new Error("farero: the new chat did not show within 15 s");
    }
    await click(ctx, pid, COMPOSER_POINT);
    await pause(ctx, 500);
  },
  async waitDone(ctx: AdapterContext, timeoutMs: number): Promise<{ done: boolean; reason: string }> {
    const result = await profileWaitDone(ctx, timeoutMs);
    if (!result.done || ctx.dryRun) return result;
    const settled = await waitFareroIdle(ctx);
    ctx.log(`waitDone: ${settled}`);
    return result;
  },
  // A quit closes Desktop only, as Cmd-Q does. While the service runs, its supervisor can have relaunched Desktop as a
  // hidden tray process, which answers the quit Apple event with -600; TERM closes it the same way.
  async quit(ctx: AdapterContext): Promise<void> {
    try {
      await profileQuit(ctx);
    } catch (error) {
      ctx.log(`farero: quit event not taken (${error instanceof Error ? error.message : String(error)}); sending TERM`);
      await closeDesktop(ctx);
    }
  },
  async beforeQuit(ctx: AdapterContext, reason: "relaunch" | "cold"): Promise<void> {
    isRealRun(ctx);
    const relaunch = reason === "relaunch" && !ctx.dryRun;
    if (relaunch) {
      ctx.log(await waitFareroIdle(ctx, RELAUNCH_DRAIN_TIMEOUT_MS));
      if (!(await mainPid(ctx, { bundlePaths: [DESKTOP_APP] }))) await base.launch(ctx);
    }
    await profileBeforeQuit?.(ctx, reason);
  },
  async reset(ctx: AdapterContext): Promise<void> {
    isRealRun(ctx);
    await stopService(ctx);
    const dataDirectory = expand(DATA_DIR, ctx.home);
    const canonical = ctx.dryRun ? dataDirectory : realpathSync(dataDirectory);
    const profile = createHash("sha256").update(canonical).digest("hex").slice(0, 12);
    // The saved route can point to a workspace that disappears when the seed is restored.
    moveAside(ctx, "farero", [`~/Library/Application Support/Farero-${profile}/last-route.json`]);
    await profileReset(ctx);
  },
});
