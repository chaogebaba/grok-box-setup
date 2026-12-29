// run.ts — cmd_reconcile port (main:2526-2616), the whole tick (D12/F4).
//
// Order: argparse (--apply/--dry-run/unknown⇒rc2) is done by the CLI BEFORE the
// lock. This function runs AFTER the lock is held (P3/F4: reconcile takes the
// lock UNCONDITIONALLY; lock-held⇒rc0 is the CLI's mapping). Steps:
//   1. RECONCILE_READONLY=0 (RunContext); D4/F5 backoff check → devices GET.
//   2. non-2xx / malformed 200 ⇒ record api failure + latch + devs="".
//   3. target boxes (parseEnrolled / FLEET_BOXES); none ⇒ rc 0.
//   4. per-box loop (SERIAL, F12): inputs → decide → dispatch. Any reconcile_one
//      failure ⇒ run rc 1.
//   5. rollout once (F8) over the collected drifted set.
//   6. config pass (rc LOGGED, never folded — D6c).
//   7. identity pass (log-only).
//   8. `reconcile: done (<MODE>)`; return rc.
// H1: reconcile mode token is UPPERCASE (DRY-RUN/APPLY). H2: the WOULD line's
// `read-only ` prefix is UNCONDITIONAL (bash bug preserved — see the comment).

import type { Runner } from "../runner.ts";
import type { Env } from "../env.ts";
import type { RolloutConfig } from "../config.ts";
import type { NotifyLevel } from "../notify.ts";
import { tunnelUp, tunnelSsh, makeWarnOnce, type TunnelDeps } from "../tunnel.ts";
import { isHostKeyMismatch, knownHostsFile } from "../hostkey.ts";
import { boxIndex, portFor } from "../boxes.ts";
import { CHECK_COMMAND, STATUS_COMMAND } from "../remote.ts";
import { parseCheck, parseStatusLine, toReport, type BoxReport } from "../status.ts";
import type { ReconcileStateApi } from "./state.ts";
import { RunContext, TailscaleKeys } from "./tailscale-keys.ts";
import { decide } from "./decide.ts";
import { devFields, daysUntil } from "./inputs.ts";
import {
  alertAsleep,
  alertIncoherent,
  alertBoxConditions,
  INCIDENT_KINDS,
  INCIDENT_OBSERVED_BY,
  INCIDENT_RENOTIFY_SECS,
} from "./alerts.ts";
import { identityPass } from "./identity.ts";
import { mintKey, mintWindowValid, type MintDeps } from "../actions/mint.ts";
import { rotate } from "../actions/rotate.ts";
import { dedup } from "../actions/dedup.ts";
import { runRolloutOnce, type DriftedBox } from "../actions/rollout.ts";
import { configPass, type ConfigPassDeps } from "../actions/config-pass.ts";
import type { ManagedSource } from "../actions/config-push.ts";
import type { UpgradeDeps } from "../upgrade.ts";
import { log } from "../log.ts";
import type { SnapshotBox, SnapshotLine } from "../history/schema.ts";
import { DiscoverRun, type DiscoverDeps, type DiscoverSummary } from "./discover.ts";
import type { Store } from "../store/db.ts";
import type { StoreState } from "../store/state.ts";
import { checkDivergence } from "../store/divergence.ts";
import { dailyMaintenance } from "../store/backup.ts";
import { AUDIT_RETENTION_DAYS, SNAPSHOT_RETENTION_DAYS, LEASE_RETENTION_DAYS } from "../store/schema.ts";
import { pruneSnapshots } from "../store/snapshots.ts";
import { pruneLeases } from "../store/leases.ts";
import { jobsAvailable, pruneJobs } from "../store/jobs.ts";
import { observe, type Observed } from "./observe.ts";
import type { DeferringLease, LeaseTickApi } from "./lease-tick.ts";
import type { JobTickApi } from "./job-tick.ts";

const CHECK_TIMEOUT_MS = 20_000;
const STATUS_TIMEOUT_MS = 20_000;
const BOX_ROOT = "/workspace/box-setup";
const STALE_SECS = 600;
const BACKOFF_CAP_SECS = 1200; // 20-min cap (main:2750-2754); beyond ⇒ implausible (F5)

/**
 * D11(c): every decision-table action that WRITES over a box's tunnel. The gate
 * is a property of the TUNNEL, not a list of action names that happens to be
 * complete today — row a seeds a key, row c rotates (the same mint code), row d
 * scps a tarball and row b renames over it. Read-only calls (check, status) are
 * deliberately absent: they run BEFORE this point and their result is what makes
 * the observation in the first place.
 */
export const TUNNEL_WRITING_ACTIONS = new Set(["mint", "rotate", "rollout", "delete-then-rename"]);

/**
 * lease-api L3: the decision-table actions a LEASE defers. `rollout` only —
 * `mint` and `rotate` still run, because key expiry does not wait for a
 * caller's CI job, and `delete-then-rename` is a tailnet-side dedup that does
 * not touch the box's workload. `config-push` is not a loop action; the config
 * pass defers it (actions/config-pass.ts).
 *
 * Mutant (l2) adds `mint` to this set and the tick test fails.
 */
export const LEASE_DEFERRED_ACTIONS = new Set(["rollout"]);

/** The log label each of those uses (the seed path logs as `mint-key`). */
export function actionLabel(a: string): string {
  return a === "mint" ? "mint-key" : a;
}

export interface ReconcileDeps {
  runner: Runner;
  env: Env;
  rollout: RolloutConfig;
  state: ReconcileStateApi;
  keys: TailscaleKeys;
  /**
   * state-store D7 Phase A: the open store, when the tick runs against one
   * (production from 5.8.0). Omitted ⇒ no integrity halt, no divergence check,
   * no audit retention and no daily backup — which is exactly what keeps the
   * existing box-free runReconcile tests hermetic against a fake file state.
   */
  store?: Store;
  /**
   * The same object as `state` when it is store-backed. Kept as its own field so
   * the tick can drain the EXPORT errors (D6) without narrowing `state`.
   */
  storeState?: StoreState;
  /**
   * state-store D4: names the store holds as `retired` or `enrolling`, read once
   * per tick with membership and handed to `selectCandidates` so neither is
   * adoptable and neither spends the mutation slot.
   */
  excluded?: Map<string, "retired" | "enrolling">;
  /**
   * state-store D5: the resume pass's view of the `enrolling` rows and the
   * enrol-stuck alert. Omitted ⇒ no resume pass, which is the 5.8.0 behaviour
   * and what keeps the box-free discover tests hermetic.
   */
  enrol?: import("./discover.ts").EnrolSurface;
  ctx: RunContext;
  notify: (level: NotifyLevel, msg: string) => Promise<void> | void;
  targetBoxes: string[];
  configCanary: string | undefined;
  managedSource: ManagedSource;
  managedFilesPresent: boolean;
  /** upgrade engine deps for auto-rollout (F8). */
  upgradeDeps: UpgradeDeps;
  /** target sha for drift (F8 best-effort); undefined ⇒ drift unknown. */
  targetSha: string | undefined;
  targetVersion: string | undefined;
  apply: boolean;
  /** injected clock (seconds) for deterministic tests. */
  nowSec?: number;
  keyExpirySecs?: number;
  /**
   * TUI-D4 snapshot hook — ONE snapshot per tick. Injected so the production
   * tick (assembleTickDeps) writes the three `snapshots` tables and the box-free
   * tests can assert the line WITHOUT touching disk. Omitted ⇒ no snapshot is
   * written (the default keeps existing runReconcile tests hermetic). Runs on
   * EVERY return path (early-return ticks still record, R2-A4); the writer
   * itself must never throw (best-effort).
   *
   * state-store D3/D4 (Phase B): the hook also receives the tick ordinal (the
   * snapshot's primary key) and the per-box `observed` label, neither of which
   * is part of the `SnapshotLine` wire shape — `GET /v1/fleet` and
   * `GET /v1/history` reassemble that shape byte for byte.
   */
  history?: (line: SnapshotLine, ctx: { tick: number; observed: Map<string, Observed> }) => void;
  /**
   * Zero-touch join (5.6.0). Present ⇒ the tick discovers, adopts and repairs;
   * omitted ⇒ no discovery at all, which is what keeps the existing box-free
   * runReconcile tests hermetic AND what D6(e) requires when FLEET_BOXES is set
   * (an explicit membership seam must not be second-guessed by discovery).
   */
  discover?: DiscoverDeps;
  /** monotonic clock (ms) for the discover budget; injected for tests. */
  nowMsFn?: () => number;
  /**
   * lease-api L3: the lease layer for this tick. Omitted ⇒ no leases at all,
   * which is the 5.10.0 behaviour and what keeps the box-free runReconcile
   * tests hermetic.
   */
  leases?: LeaseTickApi;
  jobs?: JobTickApi;
  /**
   * jobs J12 (D3): the log-mirror sink for the retention pass. Omitted ⇒ the
   * pass prunes ROWS ONLY and logs `… (log files not reachable)`, which is what
   * keeps box-free `runReconcile` tests hermetic. Production supplies the SAME
   * `nodeJobLogs` instance the job tick uses (assembleTickDeps).
   */
  jobLogs?: import("../jobs.ts").JobLogSink;
  /**
   * jobs J12 (D3): the terminal-job retention window in days (resolved from
   * `[jobs] retain_days`, default 30; 0 disables). Omitted ⇒ 30, so a tick that
   * did not resolve config still prunes at the default. Threaded here rather
   * than through a tick object because `pruneJobs` is a free function called at
   * the prune site, exactly like `pruneSnapshots`.
   */
  jobRetentionDays?: number;
}

export interface ReconcileResult {
  /**
   * 0 ok, 1 a verified per-box failure, 3 the store declared itself corrupt and
   * the tick refused (state-store D8), 7 every write committed but the legacy
   * export lagged (D6/r6-B2 — `grokfleet-reconcile.service` treats 7 as success).
   */
  rc: number;
}

function now(deps: ReconcileDeps): number {
  return deps.nowSec ?? Math.floor(Date.now() / 1000);
}

/**
 * The tick's store epilogue (state-store D6/D8): the once-a-day backup step and
 * the export-lag verdict.
 *
 * A lagging export is NOT a failure of the tick: the store write committed, so
 * the mutation succeeded and the store is authoritative. rc 7 says exactly that
 * — "recorded; export failed" — and `grokfleet-reconcile.service` carries
 * `SuccessExitStatus=7` so it does not park the oneshot unit in `failed` every
 * five minutes. The notify is the signal; the next tick's divergence check
 * reports the lag until it clears.
 *
 * A per-box failure (rc 1) OUTRANKS the export lag: it is the more serious
 * verdict and the operator must not see it downgraded to a success code.
 */
function finishStore(deps: ReconcileDeps, rc: number): number {
  if (deps.store === undefined) return rc;
  const r = dailyMaintenance(deps.store, { fleetState: deps.env.FLEET_STATE, at: now(deps) });
  if (r.integrityFailed !== undefined) {
    void deps.notify(
      "warn",
      `state store: quick_check FAILED (${r.integrityFailed}) — the next tick will refuse; run 'grokfleet state check'`,
    );
    // The tick that DISCOVERS the corruption reports it too, so the signal does
    // not depend on the flag having been writable on a damaged file.
    return 3;
  }
  if (r.backupError !== undefined) {
    void deps.notify("warn", `state store: the daily backup failed (${r.backupError}) — the store itself is unaffected`);
  }
  const errs = deps.storeState?.takeExportErrors() ?? [];
  if (errs.length === 0) return rc;
  log(`reconcile: ${errs.length} legacy export failure(s) this tick — the store is authoritative; first: ${errs[0]}`);
  void deps.notify("warn", `state store: recorded, but the legacy export failed: ${errs[0]}`);
  return rc === 0 ? 7 : rc;
}

/** devices_json_valid: parses AND has a `.devices` array. */
function devicesValid(body: string): boolean {
  try {
    return Array.isArray((JSON.parse(body) as { devices?: unknown }).devices);
  } catch {
    return false;
  }
}

/** Run the tick AFTER the lock is held. */
export async function runReconcile(deps: ReconcileDeps): Promise<ReconcileResult> {
  const mode = deps.apply ? "APPLY" : "DRY-RUN"; // H1: UPPERCASE
  log(`reconcile: start (${mode})`);

  // --- state-store D8 halt rule ---
  // The flag says a `quick_check` declared this file corrupt. A tick that cannot
  // trust its own state must not write to it, so it refuses BEFORE the tick
  // ordinal is bumped: one log line, no writes, and NO backup step (the seven
  // existing backups are the recovery material). The flag is cleared only by a
  // passing `grokfleet state check` or by `grokfleet state restore <file>`.
  if (deps.store !== undefined) {
    const flagged = deps.store.integrityFailedAt();
    if (flagged !== undefined) {
      log(
        `reconcile: REFUSING — the state store failed quick_check at ` +
          `${new Date(flagged * 1000).toISOString()}; run 'grokfleet state check' or ` +
          `'grokfleet state restore <backup>' (no writes this tick)`,
      );
      return { rc: 3 };
    }
  }

  // D5: one tick ordinal per run, bumped BEFORE anything reads it, so
  // `repair_pending_runs` freshness ("the immediately preceding tick" / "the
  // current tick") is a total order with no holes — early-return ticks bump it
  // too.
  const tick = deps.state.bumpTick();

  // --- state-store D6 divergence check (ADVISORY, tick-only) ---
  // After membership is read (the caller resolved `targetBoxes` from the store)
  // and BEFORE any action. It never writes membership: it records findings and
  // notifies, and `grokfleet state reconcile-files` is how an operator resolves
  // one. A missing or unreadable file is "cannot compare" and is INERT.
  if (deps.store !== undefined) {
    const div = checkDivergence(deps.store, { enrolledPath: `${deps.env.FLEET_STATE}/enrolled.tsv`, now: now(deps) });
    for (const n of div.notifications) await deps.notify(n.level, n.msg);
    // D3 retention: 92 days of `audit`, once per tick. `audit.log` the FILE is
    // untouched and stays unbounded (operator logrotate).
    const pruned = deps.store.pruneAudit(AUDIT_RETENTION_DAYS, now(deps));
    if (pruned > 0) log(`reconcile: pruned ${pruned} audit row(s) older than ${AUDIT_RETENTION_DAYS} days`);
    // D3 (v2): the same 92-day window for `snapshots`, once per tick. The child
    // rows cascade, so this one DELETE is the whole retention rule — and it
    // replaces the daily-file pruning the jsonl reader used to do lazily.
    if (deps.store.userVersion() >= 2) {
      const old = pruneSnapshots(deps.store, SNAPSHOT_RETENTION_DAYS, now(deps));
      if (old > 0) log(`reconcile: pruned ${old} snapshot(s) older than ${SNAPSHOT_RETENTION_DAYS} days`);
    }
    // jobs J12 (D3): terminal-job retention, once per tick, next to the audit
    // and snapshot prunes. Guarded by `jobsAvailable` (NOT a bare
    // `userVersion() >= 4`) so a v3 store ticks without throwing. `retain_days`
    // 0 disables it (pruneJobs returns 0 before any query). The log line fires
    // only when N > 0; its second form names the sink-absent (rows-only) path.
    if (jobsAvailable(deps.store)) {
      const retainDays = deps.jobRetentionDays ?? 30;
      const n = pruneJobs(deps.store, retainDays, now(deps), deps.jobLogs);
      if (n > 0) {
        log(
          deps.jobLogs === undefined
            ? `jobs: pruned ${n} terminal row(s) older than ${retainDays}d (log files not reachable)`
            : `jobs: pruned ${n} terminal row(s) and ${n} log file(s) older than ${retainDays}d`,
        );
      }
    }
    // F7 (VPS audit r3): the same 30-day window for RELEASED leases — never
    // pruned before, and `released_at IS NULL` (the live/deferring set) is
    // untouched no matter its age (pruneLeases itself guards that). AFTER the job
    // prune, never before: `jobs.lease_id` references `leases`, so a job and its
    // lease that age out together both go in this tick.
    const oldLeases = pruneLeases(deps.store, LEASE_RETENTION_DAYS, now(deps));
    if (oldLeases > 0) log(`reconcile: pruned ${oldLeases} released lease(s) older than ${LEASE_RETENTION_DAYS} days`);
  }

  // --- devices GET with D4/F5 backoff ---
  let devs = "";
  const nextRetry = deps.state.nextRetry();
  const nowS = now(deps);
  let backoffActive = false;
  if (nextRetry !== undefined && nextRetry > nowS) {
    if (nextRetry - nowS > BACKOFF_CAP_SECS) {
      // F5 self-heal: an implausible marker (beyond the 20-min cap) is ignored.
      log(`reconcile: api.next_retry implausible (${nextRetry - nowS}s ahead) — ignoring backoff`);
    } else {
      backoffActive = true;
    }
  }

  if (backoffActive) {
    // READ-ONLY exactly as a failed GET: devs="", latch, no api.fails bump (D4).
    const fails = deps.state.nextRetry(); // informational
    void fails;
    log(
      `reconcile: api backoff active until ${new Date((nextRetry ?? 0) * 1000).toISOString()} — read-only run`,
    );
    deps.ctx.latch();
    devs = "";
  } else {
    const g = await deps.keys.getDevices();
    if (g.code < 200 || g.code >= 300) {
      const { n, mins } = deps.state.recordApiFailure(nowS);
      log(`reconcile: device list HTTP ${g.code} — READ-ONLY run (no mint/delete/rename)`);
      deps.ctx.latch();
      devs = "";
      if (n >= 3) await deps.notify("warn", `Tailscale API failing: ${n} consecutive non-2xx (backoff ${mins}m)`);
    } else if (!devicesValid(g.body)) {
      const { n, mins } = deps.state.recordApiFailure(nowS);
      log(`reconcile: device list HTTP 200 but body malformed/partial — READ-ONLY run (no mint/delete/rename)`);
      deps.ctx.latch();
      devs = "";
      if (n >= 3) await deps.notify("warn", `Tailscale API failing: ${n} consecutive non-2xx (backoff ${mins}m)`);
    } else {
      deps.state.resetApiFailure();
      devs = g.body;
    }
  }

  // --- discovery: ADOPT (D1 placement) ---
  // Before the membership loop AND before the empty-membership early return: a
  // brand-new VPS with an empty enrolled.tsv must still adopt. Constructed here
  // and not earlier because ctx.readonly is only final after the devices GET.
  const drun =
    deps.discover === undefined
      ? undefined
      : new DiscoverRun(deps.discover, {
          state: deps.state,
          tick,
          readonly: deps.ctx.readonly,
          apply: deps.apply,
          membership: deps.targetBoxes,
          excluded: deps.excluded,
          enrol: deps.enrol,
          nowSec: nowS,
          nowMs: deps.nowMsFn ?? (() => Date.now()),
        });
  await drun?.adoptPass();

  // --- target boxes ---
  if (deps.targetBoxes.length === 0) {
    log("reconcile: no enrolled boxes");
    // state-store D5: an empty membership is exactly the fleet that can have
    // `enrolling` rows waiting (a brand-new VPS whose first adoption failed
    // mid-saga), so the resume pass runs BEFORE the early return.
    await drun?.repairPass();
    drun?.finish();
    // R2-A4: an early-return tick still records a snapshot (empty boxes) so the
    // tick_age freshness signal / STALE banner works even for an empty fleet.
    writeSnapshot(deps, tick, [], new Map(), null, drun?.summary);
    return { rc: finishStore(deps, 0) };
  }

  // --- lease-api L3: expiry + grace sweeps, BEFORE the action loop ---
  // A lease acquired since the last tick is honoured from here on: the map is
  // read ONCE and every deferral decision in this tick uses it, so a lease that
  // lands mid-tick cannot half-apply.
  const deferring: Map<string, DeferringLease> = deps.leases?.begin(nowS) ?? new Map();

  // --- per-box loop (SERIAL) ---
  let rc: 0 | 1 = 0;
  const drifted: DriftedBox[] = [];
  const snapshots: SnapshotBox[] = [];
  /** D4: the liveness label per box, named once inside the loop. */
  const observed = new Map<string, Observed>();
  // D11(c)/r12 note 2: `tunnelUp` may report an unverifiable listener owner
  // many times in one tick (once per box in the loop, again per box in the
  // config pass). tunnel.ts holds no module state, so the dedup lives HERE, for
  // exactly the scope of one tick.
  const tunnelDeps: TunnelDeps = { warnOnce: makeWarnOnce() };
  for (const box of deps.targetBoxes) {
    const r = await reconcileOne(box, devs, deps, drifted, snapshots, observed, tick, tunnelDeps, deferring);
    if (r === 1) rc = 1;
  }

  // --- discovery: REPAIR (D1 placement) ---
  // After the loop, because its trigger is THIS tick's row-e outcome, which the
  // loop has just stamped into `repair_pending_runs`.
  await drun?.repairPass();
  drun?.finish();

  // --- rollout once (F8), BEFORE the config pass ---
  // lease-api L3 canary rule (rollout engine): the ROLLOUT canary is FIXED
  // (`[rollout].canary`) — there is no dynamic choice in the phase-1 engine — so
  // when it holds a deferring lease the pass is SKIPPED, never run canary-less
  // (mutant l6). A pass that had nothing to do is neither a skip nor a run.
  const rolloutCanaryLease = deferring.get(deps.rollout.canary);
  if (drifted.length > 0 && rolloutCanaryLease !== undefined) {
    log(`rollout: canary ${deps.rollout.canary} leased by ${rolloutCanaryLease.holder} — pass skipped`);
    await deps.leases?.canarySkip("rollout-canary-leased", deps.rollout.canary, nowS);
  } else {
    if (drifted.length > 0) deps.leases?.canaryRan("rollout-canary-leased", deps.rollout.canary);
    await runRolloutOnce(drifted, {
      rollout: deps.rollout,
      targetSha: deps.targetSha,
      targetVersion: deps.targetVersion,
      upgradeDeps: deps.upgradeDeps,
    });
  }

  // --- config pass (rc LOGGED, never folded — D6c) ---
  const cpDeps: ConfigPassDeps = {
    runner: deps.runner,
    env: deps.env,
    source: deps.managedSource,
    state: deps.state,
    notify: deps.notify,
    targetBoxes: deps.targetBoxes,
    configCanary: deps.configCanary,
    managedFilesPresent: deps.managedFilesPresent,
    apply: deps.apply,
    // lease-api L3: the config pass defers pushes to leased boxes and refuses to
    // run without canary protection when its canary is leased.
    leases: deferring,
  };
  const cpRes = await configPass(cpDeps);
  if (cpRes.canaryLeased !== undefined) {
    await deps.leases?.canarySkip("config-canary-leased", cpRes.canaryLeased, nowS);
  } else if (cpRes.canary !== undefined) {
    deps.leases?.canaryRan("config-canary-leased", cpRes.canary);
  }

  // --- identity pass (log-only) ---
  identityPass({ devs, targetBoxes: deps.targetBoxes, state: deps.state });

  // lease-api L3: mid-run box loss, from THIS tick's `observed` labels. It runs
  // after the loop (the labels are only complete now) and before the snapshot
  // write, so the two-consecutive-tick reading of `unhealthy` compares the
  // in-memory label against the row at `tick - 1`.
  await deps.leases?.detectLoss(observed, tick, nowS);

  // jobs J5: poll after the lease pass, because a job's lease may have just
  // been lost and the job's own terminal handling must see the current row.
  //
  // The POLLABLE set is not "every box": a job on an asleep box is FROZEN, not
  // lost — the box is suspended, the process is intact, and it resumes with the
  // box — so those jobs are skipped entirely rather than polled and misread.
  // `observed` names exactly the boxes this tick found reachable and coherent.
  //
  // Pollable is derived from THE TUNNEL, not from the `observed` label. The
  // tunnel is the channel a poll actually uses, and the two disagree in both
  // directions: `api_unknown` shadows a perfectly reachable box whenever the
  // Tailscale API is down (which has nothing to do with the tunnel), and
  // `unhealthy` covers both a failing `boxup check` — reachable, poll it — and
  // a dead tunnel — unreachable, do not spend 20 s learning that again. Only a
  // host-key mismatch overrides an up tunnel, because then the machine
  // answering is not known to be ours.
  await deps.jobs?.poll(
    new Set(
      snapshots
        .filter((sb) => sb.tunnel === "up" && observed.get(sb.name) !== "hostkey_mismatch")
        .map((sb) => sb.name),
    ),
    new Set(deps.targetBoxes),
    nowS,
  );

  // TUI-D4: fold the config-pass verdict into the per-box snapshot + record the
  // config-pass canary, then append the snapshot line (finally-path).
  for (const sb of snapshots) {
    sb.config = deps.managedFilesPresent ? (cpRes.perBox.get(sb.name) ?? null) : null;
  }
  writeSnapshot(
    deps,
    tick,
    snapshots,
    observed,
    deps.managedFilesPresent ? (cpRes.canary ?? null) : null,
    drun?.summary,
  );

  log(`reconcile: done (${mode})`);
  return { rc: finishStore(deps, rc) };
}

/**
 * Build + emit the TUI-D4 snapshot line (best-effort). Runs on EVERY return
 * path of runReconcile so an early-return tick still appends (R2-A4). The
 * `history` writer is injected; omitted ⇒ no-op.
 */
function writeSnapshot(
  deps: ReconcileDeps,
  tick: number,
  boxes: SnapshotBox[],
  observed: Map<string, Observed>,
  canary: string | null,
  discover?: DiscoverSummary,
): void {
  if (deps.history === undefined) return;
  const line: SnapshotLine = {
    v: 1,
    ts: new Date((deps.nowSec ?? Math.floor(Date.now() / 1000)) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    apply: deps.apply,
    canary,
    boxes,
    // D7: OPTIONAL and absent when the tick ran no discovery — no `v` bump, and
    // every reader tolerates its absence.
    ...(discover === undefined ? {} : { discover }),
  };
  try {
    deps.history(line, { tick, observed });
  } catch {
    /* the writer is best-effort; a snapshot failure never fails the tick */
  }
}

/** reconcile_one (main:2784-2898). Returns 0 ok / 1 on a decision-execute or
 *  box-index-parse failure. Records drifted boxes into `drifted` (F8). */
async function reconcileOne(
  box: string,
  devs: string,
  deps: ReconcileDeps,
  drifted: DriftedBox[],
  snapshots: SnapshotBox[],
  observedBy: Map<string, Observed>,
  tick: number,
  tunnelDeps: TunnelDeps = {},
  deferring: Map<string, DeferringLease> = new Map(),
): Promise<0 | 1> {
  if (boxIndex(box) === undefined) return 1; // box_index fail ⇒ rc 1
  let rcOne: 0 | 1 = 0;
  const nowS = now(deps);

  // Inputs from the device list (unknown/0/no on a read-only run).
  const f =
    devs.trim() !== ""
      ? devFields(devs, box, { nowSec: nowS, staleSecs: STALE_SECS })
      : { online: "no" as const, fresh: "no" as const, dupcount: 0, bothOnline: "no" as const, staleId: "", liveId: "" };
  const online = devs.trim() !== "" ? f.online : ("unknown" as const);
  const lastseenFresh = devs.trim() !== "" ? f.fresh : ("unknown" as const);

  // Tunnel + check inputs.
  const tunnel = (await tunnelUp(deps.runner, box, tunnelDeps)) ? "up" : "down";
  let checkfail: "yes" | "no" = "no";
  let checkfailRuns = 0;
  let checkSha = "unknown";
  let checkVersion = "unknown"; // TUI-D4: the human version (splitVersion.version)
  let checkHealthy = false; // TUI-D4: true iff `boxup check` returned OK
  // D11(c): did ANY of this tick's tunnel calls meet the banner? A tunnel-down
  // tick makes no call at all and therefore reads false, which is what clears
  // the marker below.
  let hostkeyMismatch = false;
  // D1b: the typed box report for THIS tick, set only when the box is
  // status-seen — it printed a status line we actually read. `undefined` ⇒ not
  // status-seen ⇒ the box-condition pass does not run for this box, so nothing
  // raises and nothing clears (a condition survives a box being unreachable).
  let report: BoxReport | undefined;
  if (tunnel === "up") {
    const chk = await tunnelSsh(deps.runner, box, deps.env.FLEET_BOX_KEY, CHECK_COMMAND, {
      timeoutMs: CHECK_TIMEOUT_MS,
      knownHosts: knownHostsFile(deps.env),
    });
    if (isHostKeyMismatch(chk)) hostkeyMismatch = true;
    const parsed = parseCheck(chk.code, chk.stdout + (chk.stderr ? "\n" + chk.stderr : ""));
    if (!parsed.ok) {
      checkfail = "yes";
      checkfailRuns = deps.state.bumpCheckfail(box);
      // F8 drift probe on unhealthy: second boxup status to still compute drift.
      const st = await tunnelSsh(deps.runner, box, deps.env.FLEET_BOX_KEY, STATUS_COMMAND, {
        timeoutMs: STATUS_TIMEOUT_MS,
        knownHosts: knownHostsFile(deps.env),
      });
      if (isHostKeyMismatch(st)) hostkeyMismatch = true;
      const sl = parseStatusLine(st.stdout);
      checkSha = sl.sha;
      checkVersion = sl.version;
      // D1b: status-seen on the unhealthy branch ONLY when the re-probe rc is 0
      // AND the parsed line carries a `v=` token. `parseStatusLine` never throws
      // and returns an all-defaulted object for ""/garbage — a defaulted report
      // reads as tickwedge 0, disk unknown, keepawake null, indistinguishable
      // from healthy, and would CLEAR every condition on a box the brain could
      // not reach. That is the fail-open violation the guard exists to prevent.
      // Note the box is `unhealthy` here (a disk=…/fail flips check to FAIL), so
      // this branch is exactly where condition:disk-fail must still be seen.
      if (st.code === 0 && sl.version !== "unknown") report = toReport(sl);
    } else {
      deps.state.resetCheckfail(box);
      checkHealthy = true;
      checkSha = parsed.status?.sha ?? "unknown";
      checkVersion = parsed.status?.version ?? "unknown";
      // D1b: the healthy branch always has a real status line (rc-0 boxup check
      // output is `check=OK ` + the line), so it is always status-seen.
      if (parsed.status !== undefined) report = toReport(parsed.status);
    }
  }

  // Expiry (days) from the brain-recorded per-box .expires.
  let expiryDays: number | "unknown" = "unknown";
  const d = deps.state.readExpiresDate(box);
  if (d !== undefined) expiryDays = daysUntil(d, nowS);

  // Drift (D5): tunnel up && target VERSION resolved ⇒ box boxup VERSION vs
  // target VERSION. NOT the stamped repo sha: every grokfleet-only commit to main
  // (release pins, docs, fleet/ code) moves the target sha without changing the
  // box payload, and a sha comparison therefore marked the WHOLE fleet drifted
  // and — with auto=true — re-installed boxup everywhere after every grokfleet
  // release. That is a fleet-wide write for a no-op (empirical r1 FAIL).
  //
  // Tri-state is unchanged: either side unknown ⇒ "unknown", and unknown never
  // rolls. Direction is irrelevant — a box AHEAD of target (a hand-installed
  // build) is drifted and converges back; target is the authority.
  //
  // `checkSha` stays informational (status/TUI/snapshot/lastUpgrade) and the
  // post-deploy verify in upgrade.ts still requires sha === target.sha: a fresh
  // deploy stamps the target sha, so sha equality is the right proof that THIS
  // deploy landed.
  let drift: "yes" | "no" | "unknown" = "unknown";
  const targetVersionKnown =
    deps.targetVersion !== undefined && deps.targetVersion !== "unknown" && deps.targetVersion !== "";
  const boxVersionKnown =
    checkVersion !== "unknown" && checkVersion !== "-" && checkVersion !== "?" && checkVersion !== "";
  if (tunnel === "up" && targetVersionKnown && boxVersionKnown) {
    drift = checkVersion === deps.targetVersion ? "no" : "yes";
    // D5: ONE debug line when the versions agree but the stamped shas do not —
    // the case that used to force a pointless rollout. 5.14.3 (D5-noise): emit
    // it ONCE per (box, checkSha, targetSha) transition — the first tick a given
    // pair is observed for the box — then stay silent until either sha changes
    // (a rollout, a new main commit, a box re-image). The pair is persisted in
    // the state store beside the other per-box markers so the memory survives
    // the fresh process every tick. If the store cannot record the pair,
    // `driftPair` reads null next tick and the line fires again — the deliberate
    // fall-back to today's log-every-tick behaviour, never a silent suppression.
    // The snapshot's drift/version fields below are UNCHANGED.
    if (
      drift === "no" &&
      deps.targetSha !== undefined &&
      checkSha !== "unknown" &&
      checkSha !== "-" &&
      checkSha !== "?" &&
      checkSha !== deps.targetSha
    ) {
      const pair = `${checkSha}|${deps.targetSha}`;
      if (deps.state.driftPair(box) !== pair) {
        log(
          `drift: ${box} same VERSION ${checkVersion}, sha ${checkSha}≠${deps.targetSha} — content drift ignored (D5)`,
        );
        deps.state.setDriftPair(box, pair);
      }
    }
  }

  // TUI-D4 snapshot mirror for this box. `check`: OK when healthy, FAIL when the
  // check failed, "-" when the tunnel is down (never probed — fleet-status
  // semantics). `ver`: the human version (splitVersion), "-" when unknown.
  // `config` is filled in by the caller after the config pass. `checkfail`/
  // `asleep` mirror the live markers at this instant (GET /v1/fleet lets the
  // live markers override). `expiry_days` null when unknown.
  const check: "OK" | "FAIL" | "-" =
    tunnel === "down" ? "-" : checkHealthy ? "OK" : "FAIL";
  const ver = checkVersion !== "unknown" && checkVersion !== "" ? checkVersion : "-";

  const actions = decide({
    online,
    lastseenFresh,
    dupcount: f.dupcount,
    bothOnlineDup: f.bothOnline,
    tunnel,
    checkfail,
    expiryDays,
    drift,
    checkfailRuns,
  });

  // D5 hysteresis marker, written HERE — at the row-e evaluation, inside the
  // loop — so `repair` (which runs after the loop) sees a CURRENT-tick stamp and
  // `adopt` (which ran before it) could only have seen the preceding tick's. The
  // marker is DISTINCT from `<box>.incoherent`, whose reset semantics differ.
  // Reset to 0 on ANY tick where the condition does not hold, which the row-e
  // test covers by construction: tunnel up, box asleep, an API outage or a
  // read-only run (online "unknown") and a box absent from the API all fail to
  // emit the token.
  //
  // D11(c) folds the host-key observation in at the SAME site: the marker is
  // written (or cleared) from this tick's tunnel results, and the D5 predicate
  // becomes `rowE || hostkeyMismatch`. The two are disjoint in practice — a
  // mismatch tick reads tunnel = up, which row e cannot — so EITHER alone bumps
  // the counter, and alternation between them still accumulates.
  if (hostkeyMismatch) deps.state.setHostkeyMismatch(box);
  else deps.state.clearHostkeyMismatch(box);

  const rowE = actions.includes("alert-incident:incoherent-both-dead");
  const incoherent = rowE || hostkeyMismatch;

  // state-store D4: name this box's liveness ONCE, from the tuple the tick has
  // just finished computing, and record it beside the snapshot row. The push
  // sits HERE — after `decide`, before the action loop — because `rowE` and
  // `alert-asleep` are decision-table verdicts, and because the counters the
  // row mirrors (`checkfail`, `asleep`) are not written until the loop runs.
  // `observed` is a LABEL: nothing below branches on it.
  observedBy.set(
    box,
    observe({
      hostkeyMismatch,
      incoherent: rowE,
      asleep: actions.includes("alert-asleep"),
      online,
      tunnel,
      check,
      drift,
    }),
  );
  // Row-e marker hygiene, hoisted OUT of the action loop below and placed
  // ABOVE the snapshot push. Both timers belong to row e, so ANY tick that does
  // not emit a row-e alert must clear them — including a `noop` tick, which is
  // the ordinary healthy case and which the loop's `continue` used to skip.
  // That skip leaked: a box that slept once kept its `<box>.asleep` marker for
  // good, and every display that mirrors the marker (this row, and
  // `GET /v1/fleet`'s live override) greyed a healthy box as `☾` until some
  // unrelated action happened to reset it. Clearing HERE also means the row
  // mirrors THIS tick, not the preceding one.
  const rowEAlert =
    actions.includes("alert-asleep") || actions.includes("alert-incident:incoherent-both-dead");
  // Memo SHOULD 1: a devices-GET failure sets `online = "unknown"` (above,
  // devs.trim() === "" branch), under which row e cannot fire (decide.ts) even
  // though the box may still be asleep — it is unobserved, not recovered. Gate
  // the reset on `online !== "unknown"` so that tick does not restart the 2h
  // first-alert timer / daily digest for a box the tick had no opinion about.
  //
  // Gate memo r1 SHOULD 2: `online !== "unknown"` alone also blocks the reset
  // for a box that IS observed a different way — tunnel up, status-seen,
  // healthy — purely because the fleet-wide devices GET failed on this tick.
  // Such a box is definitively not asleep, and the marker feeds a display
  // (`readAsleep` → the snapshot row and both API surfaces), so leaving it set
  // greys a recovered box for the duration of an unrelated Tailscale API
  // outage — a narrower echo of the 5.11.2 marker-leak shape. Widen the gate
  // to `(online !== "unknown" || report !== undefined)` so a status-seen tick
  // still resets even when the device list could not be read.
  if (!rowEAlert && (online !== "unknown" || report !== undefined)) {
    deps.state.resetAsleep(box);
    deps.state.resetIncoherent(box);
  }

  // Alert-dedup re-arming, and it lives HERE for the same reason the block above
  // does: it must run on EVERY tick including a `noop` one, and the action loop
  // below `continue`s past `noop`. An incident that clears has to clear its
  // throttle row too, or the recurrence an hour later is swallowed by a window
  // opened for the incident that already ended.
  //
  // Derived from THIS tick's verdict rather than from a separate probe, so the
  // set that fires and the set that re-arms cannot disagree.
  const raised = new Set(
    actions.filter((a) => a.startsWith("alert-")).map((a) => a.slice("alert-".length)),
  );
  // S1 (memo B2 amended): per-kind re-arm, gated on whether THIS tick could
  // observe the thing the kind is about — not on status-seen for all three.
  // `statusSeen` gates the two tunnel-derived kinds; `devicesSeen` gates
  // duplicate-both-online, whose only input is the Tailscale device list and
  // which a failed devices GET (devs="") must leave untouched.
  const statusSeen = report !== undefined;
  const devicesSeen = devs.trim() !== "";
  for (const kind of INCIDENT_KINDS) {
    if (raised.has(kind)) continue;
    const seen = INCIDENT_OBSERVED_BY[kind] === "status" ? statusSeen : devicesSeen;
    if (seen) deps.state.alertClear(box, kind);
  }

  // Box-reported conditions (5.13.0 D2/D3a): a POST-VERDICT pass, run HERE — for
  // the same reason the re-arm above is hoisted out of the action loop — for
  // every STATUS-SEEN box (D1b), after the incident re-arm and BEFORE the
  // snapshot push, which needs `conditions`. A box that is NOT status-seen
  // (tunnel down, or an unhealthy re-probe that returned rc≠0 / no `v=`) skips
  // the pass entirely: nothing raises, nothing clears, no streak/delta moves,
  // and the snapshot omits both `report` and `conditions` (D3b) rather than
  // carrying a stale set forward. `alertBoxConditions` clears each kind that did
  // not fire this tick itself, so CONDITION_KINDS needs no entry in the loop
  // above.
  let conditions: string[] | undefined;
  if (report !== undefined) {
    conditions = await alertBoxConditions(box, report, {
      state: deps.state,
      notify: deps.notify,
      nowSec: nowS,
    });
  }

  snapshots.push({
    name: box,
    tunnel,
    check,
    ver,
    drift,
    config: null,
    checkfail: deps.state.checkfailCount(box) > 0,
    asleep: deps.state.readAsleep(box) !== undefined,
    expiry_days: expiryDays === "unknown" ? null : expiryDays,
    // D3b: OPTIONAL, absent when the box was not status-seen. `SnapshotLine.v`
    // stays 1 — the precedent is `SnapshotDiscover` (absence tolerated, no bump).
    ...(report === undefined ? {} : { report }),
    ...(conditions === undefined ? {} : { conditions }),
  });

  let repairRuns = 0;
  if (incoherent) repairRuns = deps.state.bumpRepairPending(box, tick);
  else deps.state.resetRepairPending(box, tick);

  if (hostkeyMismatch) {
    // The journal line IS the operator's signal for these ticks: row e does not
    // emit while the tunnel reads up, so no alert fires during the two mismatch
    // ticks. If the heal never completes, `checkfail` accumulates and row N-1
    // (`reachable-cannot-converge`) alerts past three runs anyway.
    log(
      `hostkey: ${box} host key changed on [127.0.0.1]:${portFor(box) ?? "?"} — refusing until repair re-binds (n=${repairRuns})`,
    );
  }

  for (const a of actions) {
    if (a === "noop") continue;
    if (a === "alert-asleep") {
      await alertAsleep(box, { state: deps.state, notify: deps.notify, nowSec: nowS });
      continue;
    }
    if (a === "alert-incident:incoherent-both-dead") {
      await alertIncoherent(box, { state: deps.state, notify: deps.notify, nowSec: nowS });
      continue;
    }
    if (a.startsWith("alert-")) {
      // The other incidents: first occurrence fires immediately, then at most
      // once per INCIDENT_RENOTIFY_SECS while the condition persists. The
      // re-arm for the ones NOT raised this tick happened above, together with
      // the row-e timers.
      const kind = a.slice("alert-".length);
      if (deps.state.alertDue(box, kind, INCIDENT_RENOTIFY_SECS, nowS)) {
        await deps.notify("warn", `${box}: ${kind}`);
      }
      continue;
    }

    // D11(c) tunnel-write gate. While the marker is set, EVERY action that
    // writes over this box's tunnel is deferred — including row d, which is
    // gated ABOVE the `drifted.push` below rather than at the execute call, or
    // the rollout pass would scp into the banner after the loop. So a rotation
    // can never cause the mint-seed-fail-revoke of empirical r2, on any row.
    if (hostkeyMismatch && TUNNEL_WRITING_ACTIONS.has(a)) {
      log(`${actionLabel(a)}: ${box} deferred — host key mismatch`);
      continue;
    }

    // lease-api L3 lease gate, at the SAME site and for the same reason: the
    // box is in use, so the actions that would write its workload are deferred.
    // Placed ABOVE the `drifted.push` below, or the rollout pass after the loop
    // would scp into a box someone is building on. `mint`/`rotate` deliberately
    // fall through — key expiry does not wait.
    const lease = deferring.get(box);
    if (lease !== undefined && LEASE_DEFERRED_ACTIONS.has(a)) {
      log(`${actionLabel(a)}: ${box} deferred — leased by ${lease.holder} (${lease.purpose})`);
      continue;
    }

    // row d: record the drift, the actual pass runs once after the loop (F8).
    // D5: `cur` is the box's boxup VERSION (the drift key), not its sha.
    if (a === "rollout") {
      drifted.push({ box, cur: checkVersion });
    }

    // mint-window guard (P1-1).
    if (a === "mint" && mintWindowValid(box, { state: deps.state, nowSec: nowS })) {
      log(`reconcile: ${box} mint SKIPPED — a valid key was already seeded this window (mint-window guard)`);
      continue;
    }

    // Mutation gate (main:2871-2874). D4/F3 fix (phase 3): the `read-only `
    // prefix is CONDITIONAL on the run-wide latch (ctx.readonly), NOT on
    // dry-run. A healthy dry-run (no latch) prints `(dry-run/no-apply)`; a
    // latched run (e.g. a fake-401 API failure) prints
    // `(read-only dry-run/no-apply)`. This is the ONE line the fix touches
    // (main:2872 / run.ts:286) — the config-pass and rollout WOULD lines carry
    // no prefix and MUST NOT gain one (F3). Kills m9 (unconditional again).
    if (deps.ctx.readonly || !deps.apply) {
      const prefix = deps.ctx.readonly ? "read-only " : "";
      log(`reconcile: ${box} WOULD ${a} (${prefix}dry-run/no-apply)`);
      continue;
    }

    // Execute (apply mode, not read-only). rollout is handled once after the loop.
    if (a === "rollout") continue;
    const okExec = await execute(box, a, deps);
    if (!okExec) {
      log(`reconcile: ${box} action '${a}' FAILED`);
      rcOne = 1;
      // P1-2 escalation: mint 2xx but seed never converges while old key OK.
      if (a === "mint" && checkfail === "no" && tunnel === "up") {
        const sf = deps.state.bumpSeedfail(box);
        if (sf > 3) {
          await deps.notify(
            "warn",
            `${box}: reachable-cannot-converge (mint seeded but boxup status never converged for ${sf} runs)`,
          );
        }
      }
    } else if (a === "mint") {
      deps.state.resetSeedfail(box);
    }
  }
  return rcOne;
}

/** reconcile_execute (main:2901-2918). Returns true on success. */
async function execute(box: string, action: string, deps: ReconcileDeps): Promise<boolean> {
  const mintDeps: MintDeps = {
    runner: deps.runner,
    env: deps.env,
    keys: deps.keys,
    state: deps.state,
    keyExpirySecs: deps.keyExpirySecs,
    nowMs: (deps.nowSec ?? Math.floor(Date.now() / 1000)) * 1000,
  };
  switch (action) {
    case "mint": {
      const r = await mintKey(box, mintDeps);
      if (r.rc !== 0) return false;
      // boxup once (result ignored, main:2905).
      await tunnelSsh(deps.runner, box, deps.env.FLEET_BOX_KEY, `sudo ${BOX_ROOT}/boxup once`, {
        timeoutMs: STATUS_TIMEOUT_MS,
        knownHosts: knownHostsFile(deps.env),
      }).catch(() => {});
      return true;
    }
    case "rotate":
      return (await rotate(box, mintDeps)).rc === 0;
    case "delete-then-rename":
      return (await dedup(box, { keys: deps.keys, nowSec: deps.nowSec, staleSecs: STALE_SECS })).rc === 0;
    default:
      log(`reconcile: ${box} unknown action '${action}'`);
      return false;
  }
}
