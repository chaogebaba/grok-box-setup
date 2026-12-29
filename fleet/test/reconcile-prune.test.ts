// reconcile-prune.test.ts — the retention passes INSIDE the tick (5.16.1).
//
// `jobs.lease_id` references `leases` with NO ACTION. The tick used to prune
// leases first, so the first released lease to age out while a job row still
// named it threw "FOREIGN KEY constraint failed" out of `runReconcile`, before
// any reconcile work, on every tick (2026-10-04 to 2026-12-29). The store-layer
// tests missed it because each prune was only ever tested alone: these drive the
// real tick against a real store holding both rows. No box is enrolled in the
// tick, so it ends at "no enrolled boxes" — past the prunes and the device fetch.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { runReconcile, type ReconcileDeps } from "../src/reconcile/run.ts";
import { ReconcileState, type StateFs } from "../src/reconcile/state.ts";
import { RunContext, TailscaleKeys } from "../src/reconcile/tailscale-keys.ts";
import type { UpgradeDeps } from "../src/upgrade.ts";
import type { Store } from "../src/store/db.ts";
import { createJob, jobById, newJobId, updateJob } from "../src/store/jobs.ts";
import { acquireLease, leaseById, releaseLease } from "../src/store/leases.ts";
import { setLogSink } from "../src/log.ts";
import { FakeRunner, result } from "./fake-runner.ts";
import { testEnv, testRollout } from "./helpers.ts";
import { memStore, T0 } from "./store/helpers.ts";

const BOX = "grok-box-008";
const DAY = 86_400;

let logs: string[] = [];
let prevSink: (l: string) => void;
beforeEach(() => {
  logs = [];
  prevSink = setLogSink((l) => logs.push(l));
});
afterEach(() => setLogSink(prevSink));

function deps(store: Store, jobRetentionDays: number): ReconcileDeps {
  const files = new Map<string, string>();
  const fs: StateFs = {
    read: (p) => files.get(p),
    write: (p, d) => files.set(p, d),
    remove: (p) => files.delete(p),
    mkdirp: () => {},
    chmod: () => {},
    rename: () => {},
    exists: (p) => files.has(p),
    tmpname: (d, p) => `${d}/${p}x`,
  };
  const ctx = new RunContext();
  return {
    runner: new FakeRunner(() => result({ code: 0, stdout: "" })),
    env: testEnv(),
    rollout: testRollout(),
    state: new ReconcileState("/s", fs),
    keys: new TailscaleKeys({ async request() { return { code: 200, body: '{"devices":[]}' }; } }, "https://api", "-", "PAT", ctx),
    ctx,
    notify: () => {},
    targetBoxes: [],
    configCanary: undefined,
    managedSource: { fleetToml: () => undefined, boxToml: () => undefined },
    managedFilesPresent: false,
    upgradeDeps: {} as UpgradeDeps,
    targetSha: undefined,
    targetVersion: undefined,
    apply: true,
    nowSec: T0,
    store,
    jobRetentionDays,
  };
}

/** A finished job whose lease was released `ageDays` ago. */
function seed(store: Store, jobAgeDays: number, leaseAgeDays: number): { jobId: string; leaseId: string } {
  store.db
    .query("INSERT INTO boxes(name,idx,port,phase,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .run(BOX, 8, 20008, "enrolled", T0, T0);
  const boxId = (store.db.query("SELECT box_id FROM boxes WHERE name=?").get(BOX) as { box_id: number }).box_id;
  const a = acquireLease(store, {
    boxId, box: BOX, kind: "ephemeral", holder: "ci:runner-3", purpose: "gate", ttlS: undefined, now: T0 - 60 * DAY,
  });
  if (!a.ok) throw new Error("acquire failed");
  const leaseId = (store.db.query("SELECT lease_id FROM leases").get() as { lease_id: string }).lease_id;
  const jobId = newJobId();
  createJob(store, {
    jobId, boxId, box: BOX, leaseId, ownedLease: true, kind: "run", holder: "ci:runner-3", purpose: "gate",
    cmd: "true", cwd: "/workspace", wallCapS: 60, keepAlive: false, now: T0 - 60 * DAY,
  });
  const ended = T0 - jobAgeDays * DAY;
  updateJob(store, jobId, { state: "done", startedAt: ended, endedAt: ended, lastPollAt: ended });
  releaseLease(store, leaseId, T0 - leaseAgeDays * DAY);
  return { jobId, leaseId };
}

// MUTANT: pruneLeases before pruneJobs — the lease would survive this tick.
test("a job and its lease that aged out together both go in ONE tick", async () => {
  const s = memStore();
  const { jobId, leaseId } = seed(s, 31, 31);
  await runReconcile(deps(s, 30));
  expect(jobById(s, jobId)).toBeUndefined();
  expect(leaseById(s, leaseId)).toBeUndefined();
  expect(logs.some((l) => l.includes("reconcile: no enrolled boxes"))).toBe(true);
  s.close();
});

// MUTANT: pruneLeases without the reference guard — both of these throw.
test.each([
  ["retain_days = 0 keeps the job forever", 31, 31, 0],
  ["the job ended after its lease was released", 5, 31, 30],
])("the tick survives when the job outlives its lease: %s", async (_why, jobAge, leaseAge, retain) => {
  const s = memStore();
  const { jobId, leaseId } = seed(s, jobAge, leaseAge);
  await runReconcile(deps(s, retain));
  expect(jobById(s, jobId)).not.toBeUndefined();
  expect(leaseById(s, leaseId)).not.toBeUndefined();
  expect(logs.some((l) => l.includes("reconcile: no enrolled boxes"))).toBe(true);
  s.close();
});
