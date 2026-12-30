# FLEET-BRAIN.md — always-on VPS brain + out-of-band reverse-SSH channel

**Status: PHASE 1 IMPLEMENTED on `feat/fleet-brain`.** This began as the design
wall (design only) and now also carries the phase-1 implementation (`grokfleet`
brain subcommands, `vps/install-vps.sh`, and the `tests/test-fleet-brain.sh`
suite). The wall below remains the AUTHORITY: where the code disagrees with a
row, the code is wrong and is fixed to match. This is the
design wall for moving fleet reconciliation off the (not-always-online) laptop
onto a 24/7 VPS, reachable to every box over an out-of-band reverse-SSH tunnel,
with per-box tag-scoped Tailscale auth keys minted via the API. Same schema as
[docs/DESIGN.md](DESIGN.md): decision / alternatives considered + why they lost
/ breaks-if-undone / prior art. Open questions for the user are at the end.

## The problem this solves

The current fleet self-heals per box (`boxup` tick + hourly `boxup once`) but
has three gaps that need an off-box actor:

1. **Split-brain identity** (DESIGN.md wall, "On-box CANNOT self-heal an
   identity collision"): after an auth-key rejoin the OLD node lingers as an
   offline corpse holding the `grok-box-N` MagicDNS name. A box has no API
   creds by design (blast radius), so it cannot delete the corpse.
2. **The shared 90-day key + manual `.expires`** (H11): one shared key for the
   whole fleet, rotated by hand, with an operator-typed expiry sidecar. A dead
   key means no box can rejoin after state loss.
3. **The laptop is not always online.** `grokfleet` today runs from the laptop;
   reconciliation, rollout, and alerting stop when the laptop sleeps.

**Measured resurrection latency (r4 truth run):** box-8 was bricked by the r4
installer at ~11:23Z and came back on its own via the hourly `boxup once` at
12:18Z — a **~55 min resurrection latency**. That gap is exactly what the
always-on brain closes: the hourly `once` is the floor (a lone box's only
scheduler, §5), and a 5-min brain reconcile turns ~55 min of blind downtime
into at most one 5-min window.

The chosen design: a **VPS brain** (`ssh root@107.172.132.211`, port 22, key
auth, full-root scope, footprint kept to one dir tree + one systemd unit set)
that reconciles the fleet on a timer, reaches each box over an **out-of-band
reverse-SSH tunnel** (independent of tailnet health), and mints **per-box
tag-scoped auth keys via the Tailscale API** (write-scoped token; laptop copy at
`~/.grok-box-apitoken`, never printed). Alerts go through `notify()`: every
message is written to the journal/stderr ALWAYS, and — when
`/etc/grok-fleet/telegram.env` (mode 600, `TELEGRAM_BOT_TOKEN=` +
`TELEGRAM_CHAT_ID=`) exists — also POSTed to the Telegram Bot API. No env file
⇒ journal-only, no error (the sink is env-gated, not a stub).

---

## VPS ground truth (inventoried read-only 2026-08-28 — do not re-probe blindly)

Design against THESE facts, not assumptions:

- **Reach:** `ssh root@107.172.132.211` (port **22**, key auth works). The
  earlier `199.180.115.53:26333` address is **DEAD — never use it.**
- **Host:** Ubuntu 24.04 at first deploy; the installer also supports 26.04 (uutils coreutils).
- **Budget (TIGHT):** **1 vCPU, ~961 MB RAM (~590 MB available), 30 GB disk
  (21 GB free).** ⇒ brain is **bash + curl + jq + ssh only** — NO extra
  daemons beyond sshd (the inbound tunnels) + one systemd timer. Budget the
  reverse tunnels: ~a few MB RSS per idle `sshd: fleet` session × N boxes (≈8
  today) = low tens of MB, acceptable; do NOT add anything memory-hungry (no node/python
  service, no DB).
- **Tailscale:** 1.102.3 installed, `tailscaled.service` running but
  `BackendState=NeedsLogin` (0 peers — NOT in any tailnet). ⇒ "VPS joins the
  tailnet" (§2) is a ONE-TIME `tailscale up` with a **tagged** key
  (`tag:fleet-brain`; needs the ACL `tagOwners` entry first — see Resolved
  decision 3, and `grokfleet enroll` prechecks it via `GET /acl`).
- **Do NOT disturb these running services:** xray (ports 1001/1002/1006/1080/
  1234), hysteria (443), WireGuard `wg0` 10.66.0.1/24, cron,
  unattended-upgrades, rsyslog. Our reverse ports (20000+N; 20001–20008 is the
  originally inventoried, collision-checked baseline — #12 removed the 8-box cap)
  and anything we add must not collide with these.
- **sshd:** port 22, `PermitRootLogin yes`, `PasswordAuthentication yes`,
  `AllowTcpForwarding yes`, **`GatewayPorts no`** (GOOD — reverse forwards bind
  `127.0.0.1` only, exactly the design), **`ClientAliveInterval 0`** globally (so
  the VPS will NOT reap dead tunnels by default — **liveness MUST be client-driven**:
  `ServerAliveInterval`/`ServerAliveCountMax` from the box, plus a VPS-side
  `ss -tln` probe on `127.0.0.1:2000N` in reconcile). **#11 exception (fleet user
  ONLY):** the `Match User fleet` drop-in written by `vps/install-vps.sh` sets
  `ClientAliveInterval 30` + `ClientAliveCountMax 3`, so a dead tunnel session is
  reaped in ~90 s and a sleep/wake box can rebind its stale `-R 127.0.0.1:2000N`
  port instead of waiting minutes for the default timeout. Scoped to the fleet
  user, so the global VPS keepalive policy is untouched. No fail2ban. No existing
  `/opt/*` and no systemd timers — `/opt/grok-fleet` + our timer are greenfield.

## Decision wall

Schema: **Decision | Alternatives considered / why they lost | Breaks if undone | Prior art**.

### 1. On-box reverse tunnel

| Decision | Alternatives considered / why lost | Breaks if undone | Prior art |
|---|---|---|---|
| **The `boxup` tick supervises a plain `ssh -N` reverse tunnel in a loop** — NOT autossh, NOT a systemd unit. Each tick: if no live tunnel process for this box, (re)spawn `ssh -N -T -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o BatchMode=yes -i /workspace/box-setup/secrets/tunnel_ed25519 -R 127.0.0.1:$((20000+N)):localhost:22 -p 22 fleet@107.172.132.211`, detached via `spawn_detached` (flock --close safe). Liveness is **client-driven** — the VPS has `ClientAliveInterval 0` and will NOT reap a dead tunnel, so `ServerAliveInterval/CountMax` on the box side must drop a stale link (and the VPS reconcile cross-checks with `ss -tln`). Box-side liveness = the ssh pid alive AND (VPS-side) the port is listening. | (a) **autossh** — LOST on the BOX: autossh is a separate package not guaranteed present after an image swap (DESIGN.md: overlay wiped, only `/workspace` returns), and it is one more binary to vendor. Its whole job (respawn on death) is something the 15s tick ALREADY does for tailscaled/sshd/worker — one supervision model, not two. (b) **systemd unit on the box** — LOST: there is NO systemd running in the sand container (DESIGN.md §environment: PID 1 is tini, systemd on disk but inactive). A `.service` would never start. (c) **`ssh -f` (background itself)** — LOST: `-f` detaches from boxup's supervision so the tick can't track/replace it; use `-N` foreground under `spawn_detached` and let the tick own the lifecycle. | Boxes behind the sand NAT are unreachable when the tailnet is down — which is exactly when the brain most needs to reach them (to re-mint a key). No tunnel ⇒ the brain is blind precisely during the outage it exists to fix. | autossh-vs-systemd survey confirms both are viable ON A HOST but both assume a process supervisor exists: [systemd persistent tunnel](https://blog.kylemanna.com/linux/ssh-reverse-tunnel-on-linux-with-systemd/), [autossh systemd unit](https://gist.github.com/ntrepid8/0af12c012dd2567c800799d86eb44f90), [supervisord tunnel precedent (imbue-ai latchkey)](https://github.com/imbue-ai/mngr/issues/2423). We have no supervisor on the box except the boxup tick, so the tick IS the supervisor. `ExitOnForwardFailure=yes` + `ServerAlive*` from [ssh_config(5)] make a dead tunnel exit promptly so the next tick respawns it — mandatory here because the VPS's `ClientAliveInterval 0` won't. |
| **Per-box ed25519 key at `/workspace/box-setup/secrets/tunnel_ed25519{,.pub}`** (mode 600, generated on the box, never leaves it as a private key). Survives image swaps because it lives under `/workspace`. | (a) reuse the tailscale node key / ssh host key — LOST: different trust domain; the tunnel key authenticates the box TO THE VPS, and rotating one must not disturb the others. (b) a shared fleet tunnel key — LOST: one leaked box key would grant every box's tunnel identity; per-box keys keep a box compromise to its own port (see §4). | Without a persistent per-box key the tunnel can't re-establish after a swap without re-enrollment every time. | [OpenSSH key management]; per-box-key isolation mirrors the per-box tailscale identity rule (DESIGN.md "Identity out of git"). |
| **Enrollment (chicken-and-egg): the box's tunnel PUBKEY first reaches the VPS over OpenSSH on the tailnet, via `grokfleet enroll <box>`** run from the brain (**VPS-ONLY** since #12/F4: enroll writes `~fleet/.ssh` locally and post-checks the VPS daemon, so it refuses with rc 6 off the VPS) WHILE the box is still on the tailnet. grokfleet reads the pubkey over `ssh box@grok-box-N sudo cat /workspace/box-setup/secrets/tunnel_ed25519.pub` (the box's own OpenSSH server on the tailnet, reached with the laptop/VPS operator key or password) and appends a locked-down `authorized_keys` line (see §2) for `fleet@vps`. **This is the SAME OpenSSH-over-tailnet channel the reconciler uses for box access (Resolved decision 7)** — one login model, not two. **Tailscale SSH is NOT usable here:** the frozen on-box wall runs every box with `--ssh=false` ("Tailscale SSH stays off: OpenSSH is the only login path", DESIGN.md), so `tailscale ssh grok-box-N` cannot connect — the TS-SSH server is off on the destination. A box generates its keypair on first `boxup once` if absent. **One-step enroll:** enroll also writes the box's OWN `config.toml` `[fleet]` block (`vps`/`box_index`) over that SAME OpenSSH-on-the-tailnet session (idempotent; `--no-box-config` opts out), so the box dials its tunnel on the next `boxup once` with no manual hand-edit (see Ops notes). **Post-enrol proof (#12):** after writing the box-side block, enroll waits up to `ENROLL_TUNNEL_WAIT` seconds (default 90; `0` = skip, for offline/test enrol; `--no-box-config` also skips since the box won't dial) for the reverse listener to appear on `127.0.0.1:20000+N`, logging success or exiting **rc 4** if it never comes up (the `enrolled.tsv` row is still written — resumable by `boxup once`). It also runs a **policy precheck** first: if the VPS sshd effective `permitlisten` for the fleet user permits neither `any` nor `127.0.0.1:20000+N`, it aborts with **rc 5** before writing anything (the exact #12 failure, caught early). Tunnel-up proof is best-effort: it confirms *some* process bound the loopback port, not specifically this box's tunnel (a pre-existing listener logs a WARNING). **Precondition check (Q3):** enroll first does `GET /api/v2/tailnet/-/acl` and REFUSES with a clear message if `tag:fleet-brain` has no `tagOwners` entry — a box rebuilding identity with an unauthorized tag can't rejoin, so the ACL must exist before any tagged join. | (a) ship the pubkey in git / config.toml — LOST: per-box, generated on the box, must not be committed (same rule as identity). (b) have the box POST its own pubkey to the VPS — LOST: the box would need a VPS credential, widening blast radius; enrollment is a brain-initiated, one-time, tailnet-gated action. (c) skip the ACL precheck — LOST: a missing `tagOwners` entry fails the tagged join opaquely; check it up front. (d) **Tailscale SSH as the bootstrap channel — LOST: disabled fleet-wide by the on-box wall (`--ssh=false`); OpenSSH is the only login path to a box, so enrollment and first-contact MUST use OpenSSH over the tailnet.** | No enrollment path ⇒ a fresh box's tunnel is never trusted by the VPS and the OOB channel never forms; no ACL precheck ⇒ a tagged join fails cryptically. | OpenSSH over the tailnet is the box's only login path (DESIGN.md `--ssh=false` wall); ACL read: [Tailscale API GET /acl](https://tailscale.com/api#tag/policyfile). |
| **HONEST LIMIT: if `/workspace` itself is wiped, the tunnel key AND the frozen hostname are gone.** The box then has no tunnel identity and no name. Recovery REQUIRES a tailnet-side action (re-enrollment over OpenSSH on the tailnet, or a fresh auth-key join that the brain drives once the box reappears on the tailnet). The OOB tunnel is a second path for the *node-deleted-but-workspace-intact* case, NOT a workspace-loss backstop. | pretend the tunnel survives a workspace wipe — LOST: dishonest; `/workspace` is "probably persistent" (DESIGN.md) but not guaranteed, and the key/name live there. | Overstating the tunnel's coverage would hide the one failure it can't handle, inviting a false sense of recovery. | DESIGN.md §persistence-model ("keep a full re-join path for the day /workspace isn't"). |

### 2. VPS side (`fleet@`, `/opt/grok-fleet`, systemd)

| Decision | Alternatives considered / why lost | Breaks if undone | Prior art |
|---|---|---|---|
| **Footprint: one tree + one unit set.** Code+config at `/opt/grok-fleet` (grokfleet from THIS repo + `config.toml`), mutable state at `/var/lib/grok-fleet` (device cache, per-box last-seen, run locks), secrets mode 600 at `/etc/grok-fleet` (API token, and a COPY of each box's tunnel authorized-keys mapping). systemd `grokfleet-reconcile.timer` (OnUnitActiveSec=5min) → `grokfleet-reconcile.service` (Type=oneshot, runs `grokfleet reconcile`). | (a) cron — LOST: no per-run logging/lock/￼status the way a systemd oneshot + journal gives; the VPS HAS systemd (unlike the box), so use it. (b) a long-running daemon — LOST: a 5-min oneshot under a timer is crash-simple, has no in-memory state to corrupt, and each run re-reads truth from the API + tunnels. | Sprawl across the VPS makes the footprint unauditable and violates the "one dir + one unit set" scope the user granted. | systemd timer-vs-daemon for periodic reconcile: [systemd.timer(5)](https://www.freedesktop.org/software/systemd/man/systemd.timer.html); oneshot reconcile pattern mirrors DESIGN.md's D6 "one predicate, orchestrator trusts it". |
| **`fleet` user is shell-less and forward-only.** Each box's `~fleet/.ssh/authorized_keys` line is `restrict,port-forwarding,permitlisten="127.0.0.1:<20000+N>" <box pubkey>`. `restrict` disables pty/agent/X11/forwarding then `port-forwarding` re-enables ONLY forwarding; `permitlisten` pins the box to its OWN port and 127.0.0.1 only. `sshd_config` for that Match block: `PermitOpen none` (no local forwarding), `AllowTcpForwarding remote`, `PermitListen any` (the server-config no longer caps the fleet user — the per-key `permitlisten` is the sole confinement, #12; the explicit `any` also stops an operator's main-section `PermitListen` from silently capping the fleet user), `PermitTTY no`, `ForceCommand /usr/sbin/nologin` (or `command="false"`). | (a) a real login user — LOST: a box compromise would get a VPS shell. (b) `no-pty,no-agent-forwarding,...` enumerated — LOST: `restrict` is allow-list-by-default (future-proof: new dangerous features are off unless re-enabled), the enumerated form is deny-list (a new feature defaults ON). (c) omit `permitlisten` — LOST: any box could then bind ANY loopback port and impersonate another box's tunnel. | Without `restrict`+`permitlisten` a single box key could open a shell or hijack another box's port on the brain — the brain becomes the fleet's single point of total compromise. | `restrict`/`permitlisten` semantics (allow-list, per-key port pin): [sshd(8) AUTHORIZED_KEYS](https://man.openbsd.org/OpenBSD-current/sshd) (note: `ssh -R` sends listen host "localhost" when unspecified, so pin `127.0.0.1:<port>` and have the box request `127.0.0.1:` explicitly); reverse-tunnel bastion hardening: [restrict on a bastion](https://blog.vitalvas.com/post/2026/02/04/reverse-ssh-tunnels/), [permitlisten Q&A](https://superuser.com/questions/1552105/). |
| **Deterministic port map: box N → VPS loopback port `20000+N` (indices 1–999, the three-digit `grok-box-NNN` name range, `grokfleet` `box_index_from_name`/`box_name_from_index`).** grokfleet derives it from `grok-box-N`; the same N is pinned in each key's `permitlisten`. There is **no eight-box/sshd-list cap** (#12): the server-config Match block sets `PermitListen any`, so confinement is the per-key `permitlisten="127.0.0.1:20000+N"` alone. The originally inventoried 20001–20008 range is confirmed clear of the VPS's existing listeners (xray 1001/1002/1006/1080/1234, hysteria 443, wg0) — see VPS ground truth; ports beyond it are not separately collision-inventoried (`grokfleet enroll`'s tunnel-up proof only confirms *some* listener bound the port — see the #12 note below). | a dynamic/negotiated port — LOST: then `permitlisten` can't be a fixed per-key pin and the brain can't address a box without a lookup handshake. | Non-deterministic ports break the per-key `permitlisten` pin (the security control) and make `grokfleet` unable to find a box's tunnel; a colliding port would clash with xray/hysteria. | static allocation is the norm for named backends; mirrors DESIGN.md naming ("lowest free grok-box-N, then frozen"). |
| **The VPS ALSO joins the tailnet, tagged `tag:fleet-brain`, as a SECOND path — DECIDED: YES.** The tunnel is the out-of-band primary (works when the tailnet is down); the tailnet membership gives the brain (a) the enrollment channel (**OpenSSH over the tailnet** — `ssh box@grok-box-N …`; Tailscale SSH is off fleet-wide, §1), (b) a health cross-check (can the box reach the brain over BOTH paths?), and (c) a path to reach a box over OpenSSH for first-contact before a tunnel exists. `tag:fleet-brain` gets NO exit-node/subnet rights in the ACL — it is a management identity only. Joining is a ONE-TIME `tailscale up --advertise-tags=tag:fleet-brain` (the VPS's tailscaled is installed + running but `NeedsLogin` — VPS ground truth). | (a) tunnel-only, VPS off the tailnet — LOST: then enrollment has no bootstrap channel and the brain can't distinguish "tailnet down" from "this box down" (no second observation). (b) tailnet-only, no tunnel — LOST: the tailnet is exactly what fails in the case the brain exists to fix; the brain would be blind during the outage. | Tunnel-only loses the enrollment bootstrap and the two-path health signal; tailnet-only loses the brain during a tailnet outage. Both paths together are the design. | Two-path management (in-band + OOB) is standard for out-of-band mgmt; Tailscale tags as a management-only identity: [Tailscale ACL tags](https://tailscale.com/kb/1068/acl-tags). |
| **We do NOT touch the VPS's global sshd config this iteration; the `fleet` user is key-only via its OWN `authorized_keys`.** VPS ground truth: `PasswordAuthentication yes`, `PermitRootLogin yes` globally — accepted AS-IS (changing them risks locking out the operator / disturbing xray/hysteria/wg0 coexisting on the host). The `fleet` user carries no password (`passwd -l fleet`) so `PasswordAuthentication yes` cannot be used against it; its only credential is the per-box pubkey lines with `restrict,...,permitlisten`. | (a) harden global sshd (set PasswordAuthentication no, PermitRootLogin prohibit-password) — LOST this iteration: out of scope, high blast radius on a shared host we don't own the policy of; it's the operator's call, tracked as a follow-up. | If we silently rewrote global sshd we could lock out root or break the operator's other access; keeping `fleet` locked + key-only bounds our change to one user. | Per-user `authorized_keys` restriction without global changes: [sshd(8) AUTHORIZED_KEYS](https://man.openbsd.org/OpenBSD-current/sshd). |
| **Tunnels MUST survive an sshd restart (unattended-upgrades).** VPS ground truth: `unattended-upgrades` is active and may restart `sshd`, dropping every reverse tunnel. The box-side `ssh -N` carries `ServerAliveInterval=30 ServerAliveCountMax=3` so a dropped tunnel dies within ~90s and the next boxup tick respawns it; the VPS-side `ss -tln` probe (reconcile input ii) confirms re-listen. No VPS-side keepalive is possible (`ClientAliveInterval 0`, and we don't touch global sshd). | rely on the VPS to keep the tunnel — LOST: `ClientAliveInterval 0` means the VPS never reaps/notices a half-dead tunnel; recovery MUST be client-driven. | Without client-side ServerAlive + tick respawn, an sshd restart silently blinds the brain to every box until the next full reconnect. | ssh keepalive semantics: [ssh_config(5) ServerAliveInterval]. |

### 3. `grokfleet reconcile` — decision table

Runs every 5 min under the timer. **Inputs** per box: (i) the Tailscale API
device list (`GET /api/v2/tailnet/-/devices?fields=all` — `lastSeen`, `nodeId`,
`tags`, `keyExpiryDisabled`, `expires`, `hostname`); (ii) tunnel liveness — a
VPS-side `ss -tln` check that `127.0.0.1:2000N` is LISTENING (the VPS has
`ClientAliveInterval 0`, so a listening port is the authoritative "tunnel up"
signal, cross-checked by whether a `boxup check` over it succeeds); (iii)
`boxup check` run OVER the tunnel (`ssh -p 2000N box@127.0.0.1 sudo
/workspace/box-setup/boxup check`).

| # | Condition | Action | Notes / API |
|---|---|---|---|
| a | tailnet says the node is **gone/offline** (absent from devices, or `lastSeen` stale) BUT the **tunnel is alive** | mint a per-box tag-scoped key, seed it ATOMICALLY over the tunnel (written as root via `sudo env … sh -c`; the key travels on stdin, never argv), run `boxup once` over the tunnel | `POST /api/v2/tailnet/-/keys` with `capabilities.devices.create = {reusable:true, ephemeral:false, preauthorized:true, tags:["tag:grok-box"]}`, `expirySeconds` ≤ 7776000 (90d). **`reusable:true, ephemeral:false` is MANDATORY** (frozen on-box wall, H11): the seeded key must survive REPEATED state-loss rejoins between rotations — a `reusable:false` key dies on first consumption, killing the box's unattended-rejoin path for the next state-loss event. Per-box scoping + rotation (row c) + API revoke on rotation is the blast-radius control, NOT single-use. **Atomic + verified seed (S1):** write the returned `key` to `secrets/.ts-authkey.tmp` (mode 600) over the tunnel, `sha256sum` verify the write, `mv` into place `secrets/ts-authkey`; then write the returned **`expires`** to `secrets/ts-authkey.expires` (replaces the manual H11 sidecar — see §6). Confirm via `sudo boxup status` over the tunnel that the new authkey state shows BEFORE the brain records the mint as done / advances the mint-window guard; on verify-fail, do NOT advance the guard (retry next tick). Never log the key. **Seed or verify failure ⇒ the just-minted key is revoked** (an unrecorded live key is the worse failure) and the mint-window guard is NOT advanced; if the failure happened after the remote `mv` the box may hold the now-revoked NEW key and be left without a valid authkey, so the re-mint happens on the next state-loss/rejoin or known-expiry trigger (never a guarantee that the OLD key is still installed). **Escalation (N-1):** if the atomic-seed/`boxup status` verify fails for **> 3 consecutive runs** (mint 2xx but the over-tunnel seed never converges while `boxup check` still passes on the OLD key), raise the SAME actionable incident as row `e` (reachable-but-cannot-converge) — otherwise a silently no-op'ing mint would only surface via the < 7d expiry warn. |
| b | **duplicate hostname** in the device list (≥2 devices whose `hostname`==grok-box-N) | delete the **OLDER OFFLINE** one, THEN restore the live node's name | pick the device with the older `created`/`lastSeen` that is currently offline; `DELETE /api/v2/device/<stale-id>`. THEN — because a state-loss rejoin gives the LIVE node the MagicDNS name `grok-box-N-1` and `tailscale set --hostname` does NOT clear the `-1` suffix (F2, verified on box-8) — restore the name via `POST /api/v2/device/<live-id>/name` `{"name":"grok-box-N"}` (verified HTTP 200, name restored). NEVER delete the online one; if BOTH are online, do NOT delete — flag an incident (ambiguous, needs a human). **Eventual consistency (P2-4):** rows `a` and `b` are eventually consistent ACROSS reconcile runs, not atomic — the mint in `a` creates the `grok-box-N-1` corpse that `b` renames on a LATER run, so `grok-box-N` may resolve to the corpse for up to one 5-min window post-rejoin. |
| c | **AUTH-KEY expiry < 7 days** (the minted key's `expires`, persisted to `secrets/ts-authkey.expires`) | **rotate**: mint a fresh per-box key (same shape as `a` — `reusable:true, ephemeral:false, preauthorized:true`), seed ATOMICALLY over the tunnel (S1), update `.expires`, then API-revoke the OLD key | Proactive. **Two DIFFERENT clocks — do not conflate (S2):** (i) the **AUTH-KEY expiry** = the `expires` RETURNED by the key-create in row `a`, persisted to `.expires` — THIS is our rotation trigger (< 7d). (ii) the device **NODE-KEY expiry** = `expires` on the *device* object, governed by `keyExpiryDisabled=true` fleet-wide — NOT our concern and NOT a rotation trigger. Rotate on (i) only; never read the device node-key `expires` as if it were the auth-key expiry. The per-box key + API `expires` supersede the manual 90-day sidecar. |
| d | **version drift** (`boxup check` / status `v=` VERSION != target VERSION — see "Drift key" below; NOT the stamped sha) | **canary rollout REUSING the existing D7 rollout logic** (canary-first, verify via `boxup check`, abort-on-first-failure) — driven over the tunnels instead of laptop-over-tailnet | do NOT reimplement rollout; grokfleet already owns D7 canary/abort/no-auto-rollback. Deploy = push the new tree + `install.sh` (which runs the E1 version-change migration) over the tunnel. |
| e | **BOTH paths dead** (no tailnet device/stale `lastSeen` AND no tunnel) | tiered per Q1 (user ruling) | **Informational "asleep"** after **T = 2h** of both-paths-dead (≈ two missed hourly `once` windows): one alert, then a DAILY digest — a sand box legitimately sleeps. **ACTIONABLE incident** (paged, not digest) IMMEDIATELY — after 2 consecutive reconcile runs — when the split is INCOHERENT: the API says the device is **online / `lastSeen` fresh** yet BOTH paths are dead (something is lying), OR tunnel-alive + `boxup check` FAIL persists **> 3 runs** (a box that is reachable but cannot converge). |
| — | **API failure / rate-limit policy (S3, applies to every row)** | on any Tailscale API **non-2xx (429 / 5xx / timeout)**, the run is **READ-ONLY**: no mint, no delete, no rename this run. Retry on the next timer tick with bounded backoff **5 → 10 → 20 min**; `notify()` alert after **3 consecutive** API failures. NEVER act on a **partial device list** (a truncated/errored `GET devices` is treated as no data, not as "device absent" → never triggers a delete or a mint). | fail-closed + idempotent: a failing dependency must not half-complete a mutation (esp. combined with the atomic-seed guard in row `a`). |
| — | **idempotency + safety (applies to every row)** | a per-run `flock` on `/var/lib/grok-fleet/reconcile.lock` (never two reconciles at once); every action is idempotent (mint only if no valid key seeded this window; delete only a specific stale id; `boxup once` is already idempotent); and reconcile NEVER runs a box action while that box's OWN converge lock is held — it drives `boxup once`/`check` which take the box's lock themselves (D3), so the brain issues the command and lets the box serialize. The brain does not hold a box's lock; it calls boxup, which does. | mirrors DESIGN.md D3 (converge lock) + the D7 rollout flock. |
| — | **No HOME dependency (VPS bring-up bug A).** grokfleet runs under `set -u`; systemd does NOT export `HOME` for a system service, so NO top-level `$HOME` expansion may be unguarded — every one is `${HOME:-}` (config-path default arm + the systemd-user-timer `UNIT_DIR`). The unit sets `Environment=HOME=/var/lib/grok-fleet` (the state tree, keeping the whole brain inside the one declared footprint — not `/root`). | (a) rely on systemd exporting HOME — LOST: it doesn't for a system unit, so a bare `$HOME` aborts at LOAD before dispatch. (b) `HOME=/root` — LOST: puts fleet activity outside the declared `/opt`+`/var/lib`+`/etc` grok-fleet footprint (one-tree rule). | **Breaks if undone:** a bare top-level `$HOME` under `set -u` with no HOME → `HOME: unbound variable`, the script aborts at load, and EVERY `grokfleet-reconcile.timer` run fails `status=1/FAILURE` before `cmd_reconcile` ever runs (proven live on the VPS). | `set -u` unbound-var semantics; systemd system units start with an empty env (no HOME) unless one is set. |
| — | **Never `exec` with a persistent stderr redirect (VPS bring-up bug B).** An `exec N>file 2>/dev/null` (redirections + NO command) makes the `2>/dev/null` PERMANENT for the whole process — it silently swallows every subsequent `log()` (all of which write to stderr). Open a lock/log fd with the redirect SCOPED to a brace group: `{ exec 9>"$lock"; } 2>/dev/null \|\| { log ...; return 1; }`. | (a) `exec 9>"$lock" 2>/dev/null` — LOST: swallows all later stderr; interactive `reconcile` exits 0 with NO output. (b) `exec 9>&- 2>/dev/null` on the failure arm — same footgun (see the boxup H3 note that already documents this). | **Breaks if undone:** interactive `grokfleet reconcile` (and every timer run) produces ZERO log output and exits 0 silently — mutation-verified: reverting the fix drops reconcile's stderr from 4 lines to 0. | `exec` with only redirections applies them to the current shell for the rest of its life — [bash exec(1p)]; brace-group scoping confines the redirect to the group. |
| — | **Always send `Accept: application/json` on every Tailscale API call (VPS bring-up bug D).** The ACL endpoint (`GET /tailnet/-/acl`) returns HuJSON (leading `//` comment, trailing commas) by default; `jq -e` cannot parse HuJSON (exits rc 5), so `acl_has_fleet_brain_tagowner()` fails and `enroll` refuses even when `tag:fleet-brain` IS in tagOwners. The `Accept: application/json` header is written to the curl `--config` file alongside `Authorization` for ALL `ts_api` calls, so every endpoint returns strict JSON. | (a) omit Accept (rely on the default) — LOST: default is HuJSON on the ACL endpoint, jq fails. (b) run the body through a HuJSON→JSON stripper — LOST: fragile, and the API already serves strict JSON when asked. | **Breaks if undone:** `enroll` refuses every box with "tag:fleet-brain has no tagOwners entry" even though the ACL is correct (proven live on the VPS); the failure is opaque because jq's rc 5 is masked. | Tailscale API content negotiation: `Accept: application/json` returns parsed JSON, otherwise HuJSON; [Tailscale API](https://tailscale.com/api). |

Key-mint capability shape and the `expires` return field are confirmed against
the API: [Tailscale API keys create — KeyCapabilities](https://api.tailscale.com/api/v2)
and [terraform-provider-tailscale tailnet_key](https://github.com/tailscale/terraform-provider-tailscale/blob/main/docs/resources/tailnet_key.md)
(defaults: `expiry` 7776000s = 90d, `reusable`/`ephemeral`/`preauthorized`
false — we EXPLICITLY override `reusable:true, ephemeral:false, preauthorized:true`,
row `a`/`c`, per the frozen H11 wall). Device delete: [Remove a device via API](https://tailscale.com/docs/features/access-control/device-management/how-to/remove)
(`DELETE /api/v2/device/{id}`). Key expiry 1–90 days: [Auth keys](https://tailscale.com/docs/features/access-control/auth-keys).

### 4. Trust / blast radius

| Actor compromised | What it exposes | Why bounded |
|---|---|---|
| **A single box** | ONLY that box's reverse-tunnel port on the VPS (`permitlisten="127.0.0.1:20000+N"`), and that box's own tailscale identity. It CANNOT get a VPS shell (`restrict`+`ForceCommand`), cannot bind another box's port, and holds NO API token. | Per-box tunnel key + `restrict`/`permitlisten` (§2); no API creds on any box (the whole reason the brain exists, DESIGN.md split-brain row). |
| **The VPS brain** | The write-scoped **Tailscale API token** (can mint keys + delete devices for the whole tailnet) AND every box's inbound tunnel (so it can `boxup once`/shell-via-box-sshd every box). This is the fleet's single most privileged host. | Accepted concentration: the token lives ONLY at `/etc/grok-fleet` (600) + the laptop copy `~/.grok-box-apitoken`, never printed, never in git; the API token is WRITE-scoped (device create/delete) but NOT admin (cannot change ACLs/billing). Credential-shape decision below (Q2). |
| **The laptop** | Its copy of the API token. | Same token; the OAuth follow-up (below) would bound a laptop-copy leak to minutes. |

**Credential shape (Q2, DECIDED):**

| Decision | Alternatives considered / why lost | Breaks if undone | Prior art |
|---|---|---|---|
| **Use the existing long-lived write-scoped PAT this iteration** (`~/.grok-box-apitoken` + `/etc/grok-fleet`, mode 600, never printed, never in git). | **OAuth client → short-lived per-run token** — LOST *this iteration* (it is the FOLLOW-UP): it's the smaller blast radius (a leak expires in minutes, no 90-day PAT rotation) but it's an extra moving part (client-id/secret storage, a token-exchange step in every reconcile, failure mode if the exchange 500s), and the PAT is already minted and working. Ship the PAT now; migrate to an OAuth client (`scopes auth_keys + devices:core`, exchanged per run) as a bounded follow-up once the brain is proven. | A long-lived PAT leak is valid until manually revoked/rotated (up to its full lifetime) vs minutes for an OAuth-exchanged token — accepted for now, tracked as the next security step. | Tailscale OAuth clients (short-lived key minting): [OAuth clients](https://tailscale.com/kb/1215/oauth-clients); API access tokens: [API docs](https://tailscale.com/api). |
| **`notify()` is a REAL, env-gated Telegram sink (not a stub).** `notify(level, msg)` writes to the journal/stderr always; if `$FLEET_TELEGRAM_ENV` (default `/etc/grok-fleet/telegram.env`, mode 600, `TELEGRAM_BOT_TOKEN=` + `TELEGRAM_CHAT_ID=`) exists, it also POSTs to the Bot API `sendMessage` (10s timeout, text prefixed `[grok-fleet/<level>]`, token sourced in a subshell and never echoed). No file / empty vars / no curl ⇒ journal-only, no error. (Q4) | (a) hard-wire Telegram as mandatory — LOST: blocks the whole brain on a bot token that may not exist yet. (b) email/other — deferred; the interface is pluggable so the transport is swappable. | Hard-wiring an unavailable transport would either crash reconcile or drop alerts silently; the env-file gate degrades to journal-only. | Bot API sendMessage: [Telegram Bot API](https://core.telegram.org/bots/api#sendmessage). |

### 5. What moves OFF the box (subtraction) vs what MUST stay

**Moves off the box (now the brain's job):**
- Split-brain / duplicate-node reconciliation (needs the API — never on a box).
- Auth-key MINTING and rotation (per-box, API-driven) — replaces the shared
  90-day key and the operator-typed `.expires` file.
- Version-drift detection + canary rollout orchestration (already grokfleet's
  D7 job; now runs from the always-on brain, not the sometimes-on laptop).
- Fleet-wide alerting (`notify()` → Telegram).

**MUST stay on the box (non-negotiable):**
- **The hourly `boxup once` = the resurrection path.** It is the ONLY thing
  that re-converges a swapped box from `/workspace` alone with no external
  actor. The brain is an OPTIMIZER, not a replacement: a box must still fully
  self-heal (sleep/thaw, image swap, expired key with a valid seeded key) with
  the brain OFFLINE. (DESIGN.md "no systemd/cron on boxes → nothing schedules
  recovery" — the hourly external trigger is that scheduler.)
- **`boxup check`** — the single health predicate the brain reads over the
  tunnel; it stays the box's own definition of healthy (D6).
- The whole iter3 self-heal (flock --close lock, check_reason tick repair
  under backoff, recycle-then-read, H12/H13). The brain calls `boxup once`; the
  box does the converging.

**§5 fact — H12 worker self-join (VERIFIED on r3):** the box-8 r3 truth run
confirmed a Stage-3 worker self-joins in **~17s** on-box (H12 now VERIFIED;
DESIGN.md §5 on `fix/iter3-hotfix-r5` records the same). This blueprint does
NOT depend on that timing (it names the hourly `boxup once`, not the tick, as
the resurrection path) — the fact is recorded for coherence only.
**Merge dependency:** `feat/fleet-brain` is REBASED onto
`fix/iter3-hotfix-r5` (@ ba8efcf, a superset of r4 — includes the F4
session-detach/HUP-immune install.sh on top of r4's F1/F2/F3), so the
boxup/DESIGN.md/AGENT.md changes (E1 sha-or-version migration,
`converge.v2.lock`, VERSION 5.2.0, F2 DNSName name-check, F3 OS hostname, F4
detached-install) are prerequisites of this doc landing.

Principle: the brain adds capabilities that STRUCTURALLY require an off-box
actor (API, cross-box view). It removes NOTHING that a lone box needs to
resurrect itself.

### 6. Migration from the shared-key fleet

Ordered, each step reversible:

1. **Stand up the brain read-only.** Deploy `/opt/grok-fleet` + timer, but
   `grokfleet reconcile --dry-run` only (log intended actions, mint/delete
   nothing). Verify the device list + tunnel liveness + `boxup check`-over-
   tunnel for all 8 boxes. **Rollback:** `systemctl disable --now
   grokfleet-reconcile.timer`; nothing was mutated.
2. **Enroll tunnels box-by-box** (`grokfleet enroll grok-box-N` over **OpenSSH on the tailnet** — `ssh box@grok-box-N …`, since Tailscale SSH is off fleet-wide) while boxes are healthy on the tailnet. Enroll writes BOTH the VPS-side `authorized_keys` line AND the box's own `[fleet]` block (`vps`/`box_index`), so the tunnel dials on the next `boxup once` with no manual edit (see Ops notes). **Rollback:** remove the
   box's `authorized_keys` line on the VPS; the box's `ssh -N` loop just fails
   to connect (harmless, the tick keeps retrying). (To leave the box side alone
   entirely, enroll with `--no-box-config`.)
3. **Per-box key cutover, one box first (canary).** For one box: mint a per-box
   key (row `a`), seed `secrets/ts-authkey` + `.expires` over the tunnel, run
   `boxup once`, confirm `boxup check` OK and the tailnet shows one healthy
   node. **Rollback:** the box still has the OLD shared key on disk until
   overwritten — keep a copy; restoring it reverts.
4. **Roll the per-box cutover to the rest** via the D7 canary path once the
   canary holds for a defined soak. **Rollback:** per-box, restore the shared
   key file + `.expires`.
5. **Retire the shared key** from the tailnet admin console only AFTER all 8
   boxes are on per-box keys and healthy for a soak window. **Rollback window
   closes here** — do not delete the shared key until the fleet is fully cut
   over.

**How H11 / `.expires` degrades gracefully:** H11 stays UNCHANGED in `boxup`.
Today an operator types `.expires`; after cutover the brain WRITES `.expires`
from the API key-create `expires` field (row `a`/`c`). If the brain is offline,
H11 still works exactly as today off whatever `.expires` is on disk (check
FAILs on expired, warns <7d, `none` when no key). A box with a per-box key and
a brain-written `.expires` is indistinguishable to `boxup` from one an operator
seeded — the per-box key FILE replaces the shared key, the brain-written date
replaces the hand-typed one, and nothing in `boxup`'s H11 logic changes. If the
brain never comes (worst case), the fleet runs exactly as it does today on the
last-seeded key until it expires.

**Expiry-comparison clock (P2-5):** the AUTHORITATIVE auth-key-expiry comparison
(row `c`'s < 7d rotation trigger) is **VPS-side**, against the brain's stable
NTP-synced clock. The box-side H11 `.expires` read runs against the box clock,
which JUMPS on thaw (DESIGN.md "time jump detected"); because the dates are
day-granular ISO and the VPS-side comparison is skew-immune, the box-side read
is advisory only — thaw skew is tolerated and never mis-times a rotation.

---

## Resolved decisions (user rulings, 2026-08-28)

All prior open questions are now RESOLVED — recorded here and reflected in the
wall above.

1. **Both-paths-dead tiering (row e):** T = **2h** (two missed hourly `once`
   windows) → INFORMATIONAL "asleep" alert once, then a daily digest.
   ACTIONABLE incident immediately (after 2 consecutive reconcile runs) when
   the API says the device is online / `lastSeen` fresh yet both paths are
   dead, OR when tunnel-alive + `boxup check` FAIL persists > 3 runs.
2. **API credential:** long-lived write-scoped PAT this iteration (already
   minted, never printed); OAuth-client → short-lived per-run token is the
   tracked follow-up (§4 credential-shape row).
3. **`tag:fleet-brain`:** confirmed, NO exit-node/subnet rights. Operator adds
   `"tag:fleet-brain": ["autogroup:admin"]` to `tagOwners`. `grokfleet enroll`
   PRECHECKS this via `GET /acl` and refuses with a clear message if absent.
4. **`notify()`:** real env-gated sink, not a stub — journal/stderr always;
   Telegram POST when `/etc/grok-fleet/telegram.env` (600) is present (§4 row).
5. **Ports 20001–20008:** verified free on the VPS loopback — confirmed (the
   originally inventoried baseline; #12 lifted the 8-port sshd cap, so ports
   beyond it are used as boxes are added but are not separately inventoried).
6. **Duplicate-both-online (row b):** confirmed — NEVER auto-delete; flag a
   human.
7. **Box access:** the brain reaches a box ONLY as `box@127.0.0.1 -p 2000N`
   using the VPS's own ed25519 key, enrolled into the box's `authorized_keys`
   at enroll time — NO password fallback in the reconciler — then `sudo boxup
   once/check`; the box's converge lock serializes.
8. **#12 upgrade (drop the 8-port sshd cap):** after deploying a grokfleet that
   post-dates #12, re-run `vps/install-vps.sh` ONCE on the VPS (idempotent — it
   deploys grokfleet AND rewrites the sshd drop-in to `PermitListen any`, then
   reloads sshd; a failed reload is now FATAL). This replaces any hand-widened
   `50-grok-fleet.conf` with the uncapped drop-in; per-key `permitlisten` stays
   the confinement. Prove the running daemon adopted it end-to-end with a real
   `grokfleet enroll grok-box-N` succeeding with the tunnel-up line — `sshd -T`
   alone reads disk, not the live daemon.

## §config-truth — the brain is the source of truth for box config (Phase 2)

The operator edits box configuration ONCE, on the brain; `reconcile` converges
every enrolled, reachable box to it. Boxes stay correct across image swaps and
hand edits without anyone ssh-ing to a box. `config.toml` stays the box's own
file; a SEPARATE brain-pushed file carries the managed layer.

### Layout

Brain side (`$FLEET_ETC`, default `/etc/grok-fleet`, mode 600 root — alongside
the PAT and tunnel key), both files OPTIONAL:

| Path | What |
|---|---|
| `$FLEET_ETC/fleet.toml` | fleet-wide desired config |
| `$FLEET_ETC/boxes/<box>.toml` | per-box overrides (e.g. `boxes/grok-box-008.toml`) |

Box side: `/workspace/box-setup/managed.toml` — mode 600 root, under
`/workspace` so it survives an image swap like `config.toml`. **BOTH brain
files absent = the feature is OFF, silently:** reconcile pushes nothing and
generates no tunnel traffic. See `etc/fleet.example.toml` for the annotated
brain file and `etc/config.example.toml` `[managed]` for the box-side gate.

### Render / merge

Each tick the brain renders a per-box `managed.toml` by merging `fleet.toml`
then `boxes/<box>.toml`: key-level, **last-wins per `(table,key)`**. The
`(table,key)` order is first-seen over the concatenated fleet-then-box stream,
and a box override replaces the VALUE in place at the key's first-seen position
(never reorders) — a total ordering, so **identical inputs render identical
bytes** (the header carries no timestamp). Drift detection is then a pure
`sha256` compare. `key = value` values are rendered **verbatim** (quotes and
all); the box's own reader strips quotes at read time, so brain and box never
disagree on the grammar. Comments/blank lines are dropped. No applicable keys
⇒ header only (a valid, still-pushed state that keeps drift detection uniform).

The push is atomic and never touches a world-readable scratch file: the
rendered text is fed to the box on stdin (the `seed_key_over_tunnel` idiom),
spooled to a tmp, sha-checked against the brain's `want_sha` (a truncated or
flapped stream can never be installed — `exit 3`, file unchanged), and only
then `mv -f` into place. An unchanged file is a no-op (mtime untouched).

### Precedence

On the box, per key: **env override (where one exists) > `managed.toml` >
`config.toml` > baked default.** A key present in BOTH box files is shadowed by
`managed.toml` (the brain wins). `config diff` shows the effective value.

### Brain-wins semantics

The brain wins **every tick**: `managed.toml` is written only by the brain, and
any hand edit to it on a box is transient — the next reconcile overwrites it
back to the rendered desired state. If you need a box to differ, use an escape
hatch below; do not hand-edit `managed.toml`.

### Escape hatches

- **Brain side:** a `boxes/<box>.toml` override IS the per-box mechanism — its
  value replaces the fleet-wide value in place for that box only.
- **Box side:** `[managed] enabled = false` in that box's `config.toml`. The
  brain still pushes and records the file in-sync, but boxup ignores it and
  falls back to `config.toml` (logging "managed.toml ignored by local config"
  once per converge). Every brain log line and `config diff` for that box carry
  an `IGNORED` annotation, so the tool never reports an ignored file as in-sync.
  **An ABSENT `[managed]` table (or absent `enabled` key) means ENABLED** — the
  box honours `managed.toml` by default. This is the normal state of every box
  (the `config.example.toml` template ships `[managed] enabled` commented), so
  the brain's on-box probe treats `boxup config-get managed enabled` exit 1
  (key absent) as `enabled=true`; only an explicit `enabled = false` disables,
  and only a genuine probe error (any other non-zero, empty, or a bash launch
  failure) yields `enabled=unknown` (annotated, never reported in-sync). You do
  NOT need to add a `[managed]` table to opt in — the default is on.

### The managed subset (what D4 accepts)

The D4 validator accepts exactly five tables and REFUSES a render containing any
other, because a table boxup does not read is a push that changes nothing while
reporting success:

| Table | Keys | What |
|---|---|---|
| `[ssh]` | `password` | the box login the brain owns |
| `[tailscale]` | `version` (NOT `tags`) | the client version to converge to |
| `[update]` | `repo` | the box-setup source the box updates from |
| `[managed]` | `enabled` | the box-side gate for this whole feature |
| `[keepawake]` | `interval_min` ONLY | the keep-awake cadence in minutes; `0` is off |

Unknown-but-well-formed keys are ALLOWED under the first four, so the brain can
push a key a newer boxup understands and an older one ignores. `[keepawake]` is
the one exception: its key set is CLOSED and any other key is refused. The
forward-compat rule is safe when the worst case is an ignored line, and here it
is not — this guard spends a model turn per fire, so a typo like
`[keepawake] interval = 0` would parse, log as "unknown but allowed", leave
`interval_min` unset, and let boxup fall back to its 20-minute DEFAULT. The
feature would stay on, at cost, while the operator read a successful push.

`[keepawake]` was added in 5.12.1 (A8) because the keep-awake experiment was
ABANDONED on 2026-09-06 — 0.83-1.02 exercised box-days against a 1.15 control —
and the way to switch it off everywhere at once is one line in
`$FLEET_ETC/fleet.toml`:

```toml
[keepawake]
interval_min = 0
```

Before 5.12.1 that line was refused as "table [keepawake] is outside the boxup
config subset". A D4 refusal is rc 4 for EVERY box, so the single line meant to
disable one feature would instead have stopped config pushes fleet-wide.

### Tags unsupported in Phase 2

`[tailscale].tags` is **not** brain-managed: it is first-login-only on the box
(inert on an already-registered node), so pushing it would be a no-op. The D4
validator REFUSES a render containing `[tailscale].tags` (and any `[fleet]`
table — that is enroll-owned bootstrap). Retagging stays the manual operator
step (docs/AGENT.md §F). Revisit in Phase 3.

### Canary flow

`reconcile_config_pass` runs as a fleet-wide pass AFTER the per-box decision
loop each tick (it needs no device list and must run for in-sync boxes too). It
mirrors the row-d rollout shape: the **canary box first** (`[fleet-brain].canary_box`,
default `grok-box-008` — a bare `8` or `grok-box-8` is normalised to the padded
canonical name), then the rest in enrolled order, SERIALLY — one extra tunnel round
trip per awake box per tick. A box whose tunnel is down or whose `.checkfail`
count is over threshold (>3) is skipped silently (its drift is reported when it
returns). A DRY RUN (no `--apply`) pushes `--dry-run` and logs `in sync` /
`WOULD push (old->new)`; `--apply` pushes for real.

**Failure handling distinguishes TRANSPORT from CONTENT** (the whole point of
the canary is to catch a bad *render*, not to gate on reachability):

- **Canary UNREACHABLE over the tunnel** (`push_managed` rc 6 — ssh rc 255
  ONLY, i.e. a genuine ssh transport failure): the canary is skipped ONLY and
  the pass **falls through to the non-canary loop** this tick, logging `config:
  canary <box> unreachable over tunnel — canary check skipped this tick,
  continuing without canary protection` at info. **No notify, no `.cfgfail`
  bump.** An offline default canary (a sandbox legitimately sleeps for days)
  must never freeze the fleet's convergence; content safety is still held per
  box by the D4 validator and by each push's own sha-in/sha-back verification.
  Same rule whether the canary is the default or an operator `canary_box`.
- **Canary UNHEALTHY** (`.checkfail` count > 3 — awake but failing its own
  boxup check): the canary is skipped ONLY and the pass **falls through to the
  non-canary loop** this tick (mirroring the rc-6 path), logging `config:
  canary <box> skipped — checkfail=<n> (>3), continuing without canary
  protection` at info and counting it in `skipped=`. **No notify, no `.cfgfail`
  change.** An unhealthy canary must not freeze fleet convergence any more than
  an unreachable one does. The `==3` boundary is HEALTHY, so a canary at
  `checkfail=3` is still pushed. (The canary tunnel-DOWN case keeps its existing
  handling: the guard is simply false, so no canary push and the loop proceeds.)
- **Canary CONTENT failure** (rc 3 stdin-sha mismatch / rc 4 D4 refusal / rc 5
  read-back mismatch OR a remote script/probe failure — the remote command ran
  (or should have) but produced no valid status line, e.g. a script that could
  not execute: the canary HAS told us something about the rendered text): the
  pass ABORTS the rest this tick, and the notify is **threshold-gated exactly
  like the non-canary path** — bump the canary's `.cfgfail` and `notify warn`
  ONLY once the count crosses > 3 (`config push failing for <box>: N
  consecutive failures — config pass aborted`); below the threshold it logs a
  warn line only. A canary success resets the counter.
- **Non-canary UNREACHABLE** (rc 6 — ssh rc 255 only): same info skip line as
  tunnel-down (`config: skip <box> — unreachable over tunnel`), **no `.cfgfail`
  bump** — reachability alerting is the per-box loop's job, never duplicated
  here.
- **Non-canary CONTENT failure** (rc 3/4/5, including a remote script that ran
  but produced no status line): bump that box's `.cfgfail` (a warn fires once
  the count crosses > 3, like seedfail) and continue with the rest.

> **rc 6 means TRANSPORT ONLY (ssh rc 255).** A remote command that RAN but
> exited non-zero without emitting its status line — e.g. a script that could
> not execute — is a CONTENT defect and returns **rc 5**, so it surfaces in
> `failed=` and is never masked as `skipped=`. (Earlier revisions folded any
> "no status line" result into rc 6; the r5.1 empirical gate showed that masked
> a fleet-wide breakage — a quoting bug that made every box return rc 2 with no
> status — as `ok=0 skipped=7 failed=0`, which passed the soak. rc 6 is now
> `rc == 255` alone.)

**The config pass is best-effort and its rc is NOT folded into the reconcile
service's exit code.** Each tick logs a one-line summary `config: pass done
(dry-run|apply) ok=N skipped=N failed=N`. A failing config push therefore never
flips `grokfleet-reconcile.service` to `Result=exit-code` (that Result reflects the
per-box decision loop only). **Soak / gate criterion (by NOTIFY ORIGIN, not
line prefix):** the config pass is healthy over the soak window when there is
**no `notify[warn]: config push failing …` line** AND, in the `pass done`
summary, **`failed=0` AND `ok>=1`**. The criterion is scoped to the config
pass's OWN notify (the `config push failing for <box>` warn); reconcile-LOOP
`notify[warn]: … incident:…` lines (e.g. `incident:reachable-cannot-converge`
from an awake box that cannot converge) are **out of this criterion** — they
are real fleet state to report with their cause and resolve OPERATIONALLY
(e.g. update boxup on the affected box), never silenced by this diff. The
`ok>=1` conjunct is deliberate: `ok=0` with `failed=0` is exactly the
masked-failure signature the r5.1 gate hit (every box skipped by a broken
script), so a pass in which no box converged is now a FAIL, not a clean soak.
(When every enrolled box is awake, the strict form is `failed=0 AND
ok==<awake boxes>`; `ok>=1` is the floor.)

### PRECONDITION (do not skip)

**Deploy a managed.toml-aware boxup to EVERY box BEFORE you create `fleet.toml`.**
An older boxup silently ignores `managed.toml`; the brain detects this (the
box reports `support=no`) and logs it — `config diff` annotates the box as
inert — but the brain cannot make that box honour the pushed file. Roll boxup
out first via the canary-first row-d rollout, THEN create `fleet.toml`.

**Live re-gate precondition (checkfail floor).** Before deploying a branch
`grokfleet` for a live config-pass gate, verify every AWAKE enrolled box has
`.checkfail` ≤ 3 by reading the state file directly — `cat
$FLEET_STATE/<box>.checkfail` (absent or `0` = healthy). Do **not** rely on the
`grokfleet fleet-status` CHECK column: it can read OK for a box whose
`.checkfail` count is already 6 (the column reflects the last check attempt,
not the accumulated fail count), which is exactly the state that makes the
config pass skip the canary. An awake box over the floor must be brought back
under it operationally (update its boxup) before the gate. The
`unreachable-canary` case is simulated by stopping box-8's reverse tunnel for
one run (ssh rc 255), never by leaning on stale checkfail state.

### Operator recipe

```
# after boxup is deployed fleet-wide (see PRECONDITION):
$EDITOR /etc/grok-fleet/fleet.toml                 # + boxes/<box>.toml as needed
grokfleet config render grok-box-008                # inspect the merged result
grokfleet config diff   grok-box-008                # exit 1 = drift, 0 = in sync
grokfleet config push   grok-box-008                # push the canary first, by hand
grokfleet config diff   grok-box-8                  # confirm in sync (exit 0)
# reconcile then converges the rest under --apply (canary-first, serial)
```

All three `config` subcommands refuse a box that is not in `enrolled.tsv`.
`config push` uses the SAME `push_managed` as the reconcile pass — one code
path, no second implementation.

## Ops notes

- **`grokfleet enroll grok-box-N` now writes the BOX side too (one-step enroll).** Enroll installs the VPS-side `authorized_keys` line AND writes the box's own `/workspace/box-setup/config.toml` `[fleet]` block (`vps` + `box_index`, plus `port` when the VPS sshd port is non-default) over the SAME OpenSSH-on-the-tailnet session it uses to read the tunnel pubkey (`box_ssh` + `sudo`). So the box starts dialing its reverse tunnel on the next `boxup once` with **no manual hand-edit** — closing the historical two-part-enroll gap where the VPS trusted the box's key but the box never dialed out (tunnel stayed dead until someone edited `config.toml`). The write is **idempotent**: same values ⇒ a byte-for-byte no-op (file + mode `600` untouched); differing values ⇒ the key lines are replaced in place (the rest of the file preserved), and the `[fleet]` block is never duplicated. After writing, enroll **reads every key back off the box and asserts it** — a mismatch is treated as a write failure. The box-config write is the **last side effect before the enrollment is recorded**: on failure enroll logs a WARNING, does **not** record the enrollment, and returns non-zero (the VPS-side key is left in place — harmless, the retry is idempotent). If the box's `config.toml` is **absent** (box never ran `install.sh`), enroll says so distinctly ("run install.sh on the box first") and never creates the file.
  - **VPS address (D1) — REQUIRED, no baked default.** The address enroll writes into `[fleet].vps` on the box is resolved on the BRAIN side as `FLEET_VPS_ADDR` (env) → `[fleet-brain].vps` (brain config) → **REFUSE**. There is **no** hardcoded fallback: if neither is set, enroll refuses as a precheck **before any side effect** (no ACL check, no key installs). Set it once per brain. The port enroll writes (only when non-default) comes from `FLEET_VPS_PORT` (env) → `[fleet-brain].vps_port` → `22`.
  - **`box_index = N`** is parsed from the box name. Pass **`grokfleet enroll --no-box-config grok-box-N`** to skip the box-side write and keep the old behavior (you then edit `[fleet]` by hand and run `sudo /workspace/box-setup/boxup once`); the `--no-box-config` flag is order-independent with the box-name positional. A manual edit is only needed for such special cases now.
- **One-time migration for EXISTING brains (add `vps` under `[fleet-brain]`).** A fresh `vps/install-vps.sh` seeds the `[fleet-brain].vps` (+`vps_port`) template keys, but a brain installed **before** the D1 change has a `config.toml` without them (the installer never overwrites an operator's config). Because enroll now REFUSES without a resolved address, each existing brain needs a **one-time** operator step: either add `vps = "<this-brain's-address>"` (and optionally `vps_port = <N>`) under `[fleet-brain]` in `/opt/grok-fleet/config.toml`, **or** export `FLEET_VPS_ADDR` (and `FLEET_VPS_PORT`) in the reconcile unit's environment. Until one of these is done, `grokfleet enroll` on that brain refuses with a clear message pointing here.
- **`~fleet/.ssh/authorized_keys` MUST be owned by the fleet user (dir `700`, file `600`, both `$FLEET_VPS_USER:$FLEET_VPS_USER`)** — sshd `StrictModes` privsep reads it AS `fleet`; a root-owned file yields "Could not open user 'fleet' authorized keys … Permission denied" and every tunnel fails `publickey`. `grokfleet enroll` now chowns it on every write (BUG-E).

## Upgrades and inventory (grokfleet, phase 1)

`grokfleet` is the fleet brain rewritten in **bun + TypeScript** (blueprint `blueprints/fleet-ts-phase1.md`). Phase 1 ships a standalone compiled binary that (a) **inventories** the fleet and (b) **upgrades boxes in batch** to a desired git ref, reusing the exact deploy sequence of bash `tunnel_deploy_one`. It runs on the VPS **alongside** bash `grokfleet` (which still owns reconcile/mint/config until phase 2) and coexists safely via the shared `reconcile.lock`.

### Commands

- `grokfleet version [--json]` — prints `grokfleet <version> (<git sha>) (bun <ver>)`, or `{name, version, sha, bun}`.
- `grokfleet rc [--json]` — the exit-code table (see below). Needs no config, so it answers on any host.
- `grokfleet ssh [--tty] [--no-stdin] [--timeout <s>] <box> [cmd…]` — run one command on a box, or open a session. See "For agents" below.
- `grokfleet list [--json]` — the tailnet peers named `grok-box-N`, with their Tailscale IP, online state and observed liveness. `ONLINE` is live; `OBSERVED` is the last reconcile tick's reading (every 5 min), so when the two contradict each other (a box that has just woken or frozen) it carries its age: `asleep (4m ago)`. `--json` keeps the bare name and adds `observed_at`.
- `grokfleet inventory [--json] [box…]` — one row per enrolled box: `NAME API TUNNEL CHECK VERSION SHA TARGET DRIFT AUTHKEY`. `API` (online/offline + `lastSeen`) comes from the Tailscale devices endpoint (`GET /tailnet/<tailnet>/devices?fields=all`, Bearer token from the same 0600 file bash `grokfleet` uses — `FLEET_API_TOKEN_FILE` > `[fleet-brain].api_token_file` > `$FLEET_ETC/api-token`); the API is unavailable ⇒ `?`. `TUNNEL` is the VPS-side `ss -tln` probe; a tunnel-down box shows `-` for CHECK/VERSION/SHA/DRIFT. From 5.9.0 it PERSISTS NOTHING: `inventory.json` is retired (state-store D3/D7) and the pass renders from the store's `boxes` rows plus the last tick's snapshot, which is also where the staleness header's previous timestamp comes from. `--json` prints the same object it always did. Always exits 0; `inventory` never fails on an unresolvable target (TARGET/DRIFT render `?`) nor on an API failure.
- `grokfleet upgrade [--to REF] [--all | box…] [--apply] [--canary BOX] [--json]` — **dry-run by default**: prints the plan (`box  running v/sha  target v/sha  action`) and exits 0 without staging. `--apply` stages the tree once and deploys **serially**: canary first, then the rest in enrolled order. Tunnel-down non-canary ⇒ skip; in-sync ⇒ skip; **canary unreachable or verified-failure ⇒ ABORT** (zero others touched). Rollback is the same command with `--to <previous sha>` — no special path.

### Config keys

`grokfleet` reads `$FLEET_CONFIG` (see the FLEET_CONFIG note below) with `Bun.TOML.parse`. Existing `[fleet-brain]` keys keep the same env-over-config precedence. New table **`[rollout]`**:

- `src` — the git checkout the brain archives from (default `/opt/grok-fleet/src`; falls back to `[fleet-brain].rollout_src` / `FLEET_ROLLOUT_SRC`). Create it once: `git clone https://github.com/chaogebaba/grok-box-setup.git /opt/grok-fleet/src`.
- `target` — the git ref to converge to (tag, branch, or sha; default `main`). Override per-run with `--to`. **Resolved against the REMOTE (5.7.1):** after the best-effort `git fetch`, the brain probes `refs/remotes/origin/<target>` and resolves `origin/<target>` when it exists, logging `stage: target <ref> → origin/<ref> <sha> (v<version>)`. Since 5.14.4 that line is emitted once per `<sha>|<version>` transition (first sight and whenever either changes), memoised through the `meta(key,value)` table under `log.stage`, rather than every tick — a store that cannot record it falls back to logging every tick. A ref with no remote-tracking counterpart — a tag, a raw sha, a purely local branch — resolves bare, as before. This is not a nicety: `src` is a checkout grokfleet never checks out or pulls, and a `git fetch` advances `refs/remotes/origin/main` while leaving the LOCAL `main` where it was. Before 5.7.1 the target sha had been frozen since 30 Aug, 77 commits behind origin, so every box read as "at target" and no boxup release could reach the fleet, with auto-rollout on or off. When the fetch fails the remote-tracking ref still resolves, to the last value this VPS actually fetched — the deliberate offline behaviour.
- **Drift key = the boxup VERSION string (5.7.1+, D5).** Row-d drift and the `grokfleet upgrade` plan compare the box's `boxup status` VERSION (`v=<version>/<sha>`) against `git show <target sha>:VERSION` — never the stamped repo sha. The sha comparison marked the whole fleet drifted after every grokfleet-only commit to `main` (a release pin, a doc, `fleet/` code), because those move the target sha without changing a byte of the box payload; with `auto = true` that re-installed boxup on every awake box for a no-op. The tri-state is unchanged (either side unknown ⇒ `unknown`, and unknown never rolls) and direction is irrelevant: a box AHEAD of target converges back, because the target is the authority. **Consequence for the operator: a change under `boxup/` reaches the fleet ONLY with a bump of the root `VERSION` file.** That is the same discipline grokfleet uses for itself (pinned release + sha in the installer); a content edit without a bump is invisible to rollout by design, because rollout is a release action, not a file sync. The stamped sha stays informational — it is what `grokfleet status`, the TUI, the snapshot and `lastUpgrade` display, and the post-deploy verify still requires `sha == target.sha` on two consecutive polls, since a fresh deploy stamps the target sha and sha equality is the right proof that THIS deploy landed. When the versions agree but the shas differ the tick logs `drift: <box> same VERSION <v>, sha <a>≠<b> — content drift ignored (D5)` once per `(box, checkSha, targetSha)` transition (5.14.3), not every tick.
- `canary` — the first box deployed and verified (default `[fleet-brain].canary_box` else `grok-box-008`); `--canary BOX` overrides for one run.
- `verify_interval` / `verify_tries` — the verify poll cadence (default `15` s × `8`).

Unknown `[rollout]` keys log one info line and are ignored.

### Verify criterion

After the install command returns, grokfleet polls `/var/log/boxup-install.log` (which it truncated itself at the start of the same remote command) for this run's `DONE (rc=N)` line — `rc≠0` or no marker within `verify_tries` ⇒ verified FAILURE. It then requires `boxup check` rc 0 **and** the box's sha == target on **two consecutive** polls. Because grokfleet always passes a real `BOX_SETUP_GIT_SHA` (plus `BOX_SETUP_ONCE=1`), install.sh takes its designed detached migration path (unlike bash's `unknown` stamp, which never converges).

### Exit codes

Run **`grokfleet rc`** (or `grokfleet rc --json`). The table is rendered from the `RC` constant in `fleet/src/upgrade.ts`, so it cannot go stale: `0` ok · `1` verified failure / abort · `2` usage · `3` target/staging/config · `4` enroll tunnel never came up, or `config push` render refused · `5` policy precheck refused, nothing written · `6` refused, nothing done (not on the VPS / missing box key / `reconcile.lock` held / `flock` missing) · `7` recorded, but the legacy file export failed · `124` `grokfleet ssh --timeout` elapsed · `255` ssh transport failure.

### For agents (non-interactive callers)

`grokfleet` is meant to be driven by a script or an agent, not only by a human at a terminal. Four rules cover it.

- **`grokfleet ssh <box> '<cmd>'` is a transparent remote exec.** grokfleet hands ssh its own file descriptors, so stdout and stderr stream through with no buffering, copying or reordering of grokfleet's own, and the process exit code is the **remote** command's rc exactly (ssh's own `255` still means transport failure, never a remote rc). Pass **ONE quoted command string**: the remaining words are joined with a single space and handed to the remote login shell, exactly like bash's `"$*"`, so `grokfleet ssh grok-box-001 'cd /workspace && git status'` is right and relying on per-argument quoting is not. There is **no timeout by default**; `--timeout <seconds>` kills the command (SIGTERM, then SIGKILL five seconds later) and exits `124`, the `timeout(1)` convention. `--no-stdin` closes the child's stdin instead of inheriting it, and `--tty` forces a pty (`ssh -tt`) for programs that need one. Nothing of grokfleet's is added to those streams, so whatever you parse is the box's output and nothing else.
- **Ordering between the two streams is ssh's, not grokfleet's.** Each stream arrives in write order. Their *relative* order does not survive a tight loop: sshd reads the remote command's stdout and stderr through separate pipes and packetises them, so writes landing in one read window arrive grouped — `for i in 1 2 3; do echo o$i; echo e$i 1>&2; done` comes back as `o1 o2 o3 e1 e2 e3`. Plain `ssh` with no grokfleet involved does exactly the same, and the same probe with a fifth of a second between writes interleaves correctly, so there is nothing on the client side to fix. If you need strict interleaving, merge on the **remote** side (`grokfleet ssh box 'cmd 2>&1'`) or ask for a pty with `--tty`, which puts both streams on one channel before they leave the box.
- **The first-use host-key banner is suppressed for the non-interactive form.** `StrictHostKeyChecking=accept-new` pins an unknown key silently in every other respect, but ssh announces it once per host with `Warning: Permanently added …` on stderr, which lands in the middle of what is supposed to be the remote command's stderr and nothing else. The command form runs with `LogLevel=ERROR`, so that banner is gone while a failed connection (`ssh: connect to host … Connection timed out`, rc 255) and a **changed** host key both still print and still refuse. Opening a session (no command) keeps ssh's default log level, banner included, because a person should see it.
- **`--json` on every read command** — `list`, `status`, `inventory`, `version`, `rc`, `state check`, `state reconcile-files`, and `upgrade` in its dry-run form. The output is ONE JSON document on stdout with no trailing prose; without the flag the human rendering is unchanged. Setting **`GROKFLEET_JSON=1`** in the environment is equivalent wherever `--json` exists, so an agent can set it once for a whole session.
- **stdout is data, stderr is diagnostics.** Errors, refusals and progress never appear on stdout, so `grokfleet status --json | jq .` is always safe to pipe. The one deliberate exception is `grokfleet ssh`, where stdout belongs to the remote command.
- **No non-zero exit is silent.** Every failing path prints one line to stderr naming the command and the reason before it returns. The single exemption is a non-zero rc coming back from `grokfleet ssh`: that rc is the remote command's, and ssh's own stderr is already inherited.

### FLEET_CONFIG default (stated deviation)

grokfleet defaults `FLEET_CONFIG` to **`/opt/grok-fleet/config.toml`** (the systemd unit's value, `vps/install-vps.sh`), NOT bash `grokfleet`'s `~/.config/grokfleet/config.toml`. This is a deliberate deviation (blueprint S5) so a hand-run `grokfleet` and the unit read the same config.

### Coexistence via reconcile.lock

`grokfleet upgrade --apply` runs its whole pass under bash `grokfleet`'s `$FLEET_STATE/reconcile.lock` (non-blocking, via `flock -n`), so a reconcile tick and a grokfleet upgrade never mutate boxes at once — if the lock is held, grokfleet refuses (rc 6). `inventory` and dry-runs take no lock. The bash reconcile row-d rollout remains **unwired** (`FLEET_TARGET_SHA` is env-only) and is superseded by grokfleet in phase 2.

### Build & deploy

- `make ts-test` — the bun test suite (box-free). `make ts-build` — the compiled `fleet/dist/grokfleet` (gitignored; never shipped to boxes). `make ts-deploy` — scp + atomic `mv` to `/opt/grok-fleet/grokfleet`, keeping the previous binary as `grokfleet.prev` (rollback = `mv grokfleet.prev grokfleet`).

- `make ts-verify` — the whole TS gate, in the order a failure is cheapest to read: `make ts-typecheck` (`tsc --noEmit`), then `make ts-lint` (`oxlint --deny-warnings`), then `make ts-test`. All three run in CI (`.github/workflows/ci.yml`, job `ts`) alongside the bash job's `make lint` + `make test` and a `make ts-build` smoke.

  `tsc` and `oxlint` are deliberately **not** part of the bash `make lint` target: that one must keep working on a machine with no bun (D1). Until 5.11.3 neither ran anywhere at all — `tsc` could not even parse the tree, because `fleet/tsconfig.json` never declared `"types": ["bun"]`, so every `process`, `Bun`, `fetch` and `bun:test` reference was an error and the real findings were buried under ~500 of them. With the types declared it found 23 genuine defects in `src/`, including a free `SERVE_VERSION` identifier in `serve/server.ts` that would have thrown `ReferenceError` on the API's own tick path.

### Release + install

Hosts do **not** build grokfleet. They used to (`vps/install-vps.sh` ran `make ts-build` on the target), which meant provisioning needed bun **and** make **and** a full checkout — and the r2 gate died on the live VPS with `make: command not found`. The installer now downloads one pinned release asset with `curl`. Net host requirement: **curl + sha256sum**.

**Cutting a release — three operator steps, in this order** (build is split from publish so no gate can create a public release as a side effect):

```bash
make ts-release-build              # local, network-free: builds fleet/dist/grokfleet-linux-x64,
                                   # computes the digest, and rewrites GROKFLEET_RELEASE +
                                   # GROKFLEET_SHA256 in vps/install-vps.sh
git commit -am 'release: bump the grokfleet pin'    # a normal commit on main
make ts-release-publish CONFIRM=1  # tags THAT commit and uploads the asset
```

The tag is created by step 3 at the commit produced by step 2, so the tag always names a commit whose installer pin matches the published bytes. `make ts-release-build` refuses if any tracked file **other than** those two constants is dirty, and refuses if `GROKFLEET_RELEASE` is not `v$PKG_VERSION` (`fleet/src/cli.ts`), so a version bump cannot silently leave the pin naming an older tag. `make ts-release-publish` refuses on a dirty tree, off `main`, an existing tag, a missing `CONFIRM=1`, **or** an artifact whose digest differs from the committed `GROKFLEET_SHA256` — the published bytes and the pin can never disagree. It prints exactly what it will do before doing it, and it is the only outward-facing target here: no gate ever runs its happy path.

**How a host installs.** `sudo bash vps/install-vps.sh` from a checkout. Its **preflight** — before `ensure_dirs`, before `ensure_fleet_user`, before anything on the host is touched — fetches `https://github.com/chaogebaba/grok-box-setup/releases/download/<GROKFLEET_RELEASE>/grokfleet-linux-x64` and verifies it against the in-repo `GROKFLEET_SHA256`. A failed fetch or a failed verify exits rc 1 leaving the host **byte-identical** to before the run: no dirs created, no `fleet` user created, the incumbent engine untouched. No `gh`, no token, no credentials: the repo and the release are public. The incumbent bash `fleetctl` is retired **only after** the verified replacement is live and has passed its `version` smoke test (see the rollback note below).

**Pin / rollback.** The pin is the **sha256, not the tag**. A git tag is mutable (`git tag -f && git push -f --tags`) and so is a release asset (`gh release upload --clobber`), so the tag pins a *name*, not bytes; `GROKFLEET_RELEASE` is only the fetch address and `GROKFLEET_SHA256` is the identity. Both are overridable by env, but only **together** — one alone is a refusal, because a rollback legitimately needs both and one alone means fetching bytes nobody pinned:

```bash
sudo GROKFLEET_RELEASE=v5.4.0 GROKFLEET_SHA256=<hex> bash vps/install-vps.sh
```

**Air-gapped / GitHub-unreachable.** `GROKFLEET_BINARY=/path/to/grokfleet` short-circuits the download and installs those bytes (still smoke-tested with `version`). Checksum verification is skipped — the operator supplied the bytes deliberately — and the installer logs that it did.

**What the checksum does and does not defend against.** It *is* an integrity check against truncated downloads, disk-full writes, a captive portal or proxy answering 200-with-HTML, and a mis-uploaded asset — and, because the digest lives in the repo the operator is already executing, an authenticity control anchored to *that checkout*. It is **NOT** protection against anyone who can write to the release: a compromised GitHub account or token, a malicious collaborator, or GitHub itself. Such an adversary replaces the asset — and any same-origin `.sha256` beside it — in one `gh release upload --clobber`. That is exactly why **no `.sha256` asset is published or consulted**: it would read as supply-chain coverage while adding zero. Do not read this section as supply-chain coverage. No flag skips verification on the download path.

### The 5.10.0 rename: `grokfleet` (formerly `fleet2`, 5.x ≤ 5.9)

The brain binary, the CLI, the units, the release asset and the API all read
`grokfleet` from 5.10.0 on. Nothing about where state lives changed:
`/opt/grok-fleet`, `/etc/grok-fleet`, `/var/lib/grok-fleet`, `config.toml`,
`fleet.db`, the `[fleet-brain]` config section, every `FLEET_*` operator
variable, port 9891, the sshd drop-in and the `fleet` ssh user are all
untouched. Boxes reference nothing of the brain's name, so no box changed and
no fleet-wide redeploy was needed — this was a one-host cutover.

**What renamed:** the binary `/opt/grok-fleet/grokfleet`; `/usr/local/bin/grokfleet`;
the units `grokfleet-reconcile.service`, `grokfleet-reconcile.timer` and
`grokfleet-api.service`; the release asset `grokfleet-linux-x64`; the journal
prefix (`grokfleet: …`); the audit `actor` on NEW rows; the `/v1/health` `name`
field and the `server` response header; and the installer/Makefile variables
`GROKFLEET_RELEASE`, `GROKFLEET_SHA256`, `GROKFLEET_ASSET`, `GROKFLEET_BINARY`,
`GROKFLEET_BASE_URL`, `GROKFLEET_FETCH_ROOT`, `GROKFLEET_REMOTE`. Audit rows
written before the rename keep `actor='fleet2'` — history is not rewritten.

**What deliberately did NOT rename:** the soak marker
`/var/lib/grok-fleet/fleet2.soak-ok`. It is state under `$FLEET_STATE` and it
gates flipping `apply=true`; renaming it would silently reset an in-flight soak.

**Compatibility, REMOVED in 5.11.0.** 5.10.0 kept the pre-rename names answering
for exactly one release. 5.11.0 takes them away, and an upgrade DELETES whatever a
5.10.0 install left behind — idempotently, so a second run reports nothing and
changes nothing. A regular file at one of those paths is somebody else's unit and
is left alone; only our own symlinks are removed.

| Retired name | What 5.10.0 wrote | What 5.11.0 does |
|---|---|---|
| `fleet-reconcile.service` | a unit symlink → `grokfleet-reconcile.service` | removes the symlink |
| `fleet-api.service` | a unit symlink → `grokfleet-api.service` | removes the symlink |
| `fleet-reconcile.timer` | `Alias=fleet-reconcile.timer` in the timer's `[Install]` | drops the `Alias=` line, disables the alias, removes its symlink |
| `fleet2` on `PATH` | `/usr/local/bin/fleet2` → `/opt/grok-fleet/grokfleet` | removes the link |
| `FLEET2_*` env | accepted beside `GROKFLEET_*`, refusing when both were set and differed | ignored; `GROKFLEET_*` is the only seam and there is no refusal |

The alias timer is DISABLED before its link goes, or the `*.wants` symlink
dangles and systemd keeps resolving the old name through it.

`grokfleet serve`'s journal endpoint queried **both** generations of unit names
for that release, because `journalctl` matches the unit a line was logged under
and never the alias it answered to. It queries only the `grokfleet-*` units now;
pre-rename history is `journalctl -u fleet-reconcile` by hand. A drop-in belongs
under `grokfleet-reconcile.service.d/` — systemd resolves drop-ins by the real
unit name, so a directory named after a retired name is silently ignored.

**Rollback to 5.9.0 (historical).** There is no `grokfleet rollback-rename`
command: a one-time path does not earn code. This is the 5.10.0 procedure, kept
because a host that never took 5.11.0 may still need it. It restores the binary
**and** the unit files: restoring the binary alone would report success while
still running the new engine. The 5.10.0 installer preserved the pre-rename units
at `/opt/grok-fleet/units.prev/` next to `grokfleet.prev` for exactly this. From
5.11.0 nothing writes `units.prev/` any more — the ordinary rollback target is
`grokfleet.prev` plus `make ts-cutback`.

```bash
systemctl disable --now grokfleet-reconcile.timer
systemctl stop grokfleet-api.service
rm -f /etc/systemd/system/grokfleet-reconcile.service \
      /etc/systemd/system/grokfleet-reconcile.timer \
      /etc/systemd/system/grokfleet-api.service \
      /etc/systemd/system/fleet-reconcile.service \
      /etc/systemd/system/fleet-api.service
cp -P /opt/grok-fleet/units.prev/* /etc/systemd/system/
cp -f /opt/grok-fleet/grokfleet.prev /opt/grok-fleet/fleet2
chmod 0755 /opt/grok-fleet/fleet2
ln -sfn /opt/grok-fleet/fleet2 /usr/local/bin/fleet2
systemctl daemon-reload
systemctl enable --now fleet-reconcile.timer
systemctl start fleet-api.service      # only if it was running before
```

Then assert what actually SERVES, not merely that the units answer:
`fleet2 version` prints `fleet2 5.9.0`, `systemctl show -p ExecStart
fleet-reconcile.service` names `/opt/grok-fleet/fleet2`, and one tick's journal
carries the `fleet2:` prefix. Rolling forward again is an ordinary re-run of
`vps/install-vps.sh`. The TUI config `~/.config/grok-fleet/tui.toml` is
unchanged in both directions.

## grokfleet reconcile (phase 2)

Phase 2 ports the **whole reconcile tick** to `grokfleet reconcile` (blueprint `blueprints/fleet-ts-phase2.md`). It is a faithful port of bash `cmd_reconcile`: device fetch + READ-ONLY latch, per-box decide/execute (mint, rotate, delete-then-rename, rollout, throttled alerts), the config-truth pass, the identity pass, notify, state files, and the exit-code map. Phase-1 modules (Runner, tunnel, DevicesApi, the upgrade engine, the flock re-exec) are reused. Both binaries coexist until phase 3: bash `grokfleet` for operator commands, `grokfleet` for the tick.

### Commands
- `grokfleet reconcile [--apply | --dry-run]` — dry-run by default (M01). Takes the reconcile lock UNCONDITIONALLY (dry-run also writes `<box>.checkfail`/`<box>.cfgfail`); a held lock ⇒ rc 0 (a skipped tick is success), distinct from `upgrade`'s rc 6. Unknown arg ⇒ rc 2 (before the lock).

### State-file compatibility
`grokfleet` reads and writes every `$FLEET_STATE` file byte-identically to bash (`enrolled.tsv`, `keys/<N>.json`, `<box>.expires`, `<box>.checkfail`/`.seedfail`/`.cfgfail`/`.asleep`/`.incoherent`, `api.fails`/`.backoff_min`/`.next_retry`), so bash and grokfleet can be swapped either direction mid-soak with no migration. Counters use the same read/normalise idiom (strip whitespace, non-numeric ⇒ 0; a healthy `.checkfail` is a literal `0`, gated on count not presence).

**Written on a dry-run tick by BOTH engines** (a `--dry-run`/`apply=false` reconcile does NOT leave `$FLEET_STATE` untouched — this is bash parity, not a grokfleet mutation): `<box>.checkfail` (reset/bump on every tunnel-up box), `<box>.cfgfail` (config-pass), `<box>.asleep` and `<box>.incoherent` (row-e alert throttles — `reconcile_alert_asleep`/`reconcile_alert_incoherent` run BEFORE the mutation gate, grokfleet main:2842/2848), and the `api.*` counters (on an API failure/backoff). Only the API/tunnel MUTATIONS (mint/rotate/dedup key + device writes) are suppressed in dry-run. A cross-engine dry-run parity diff must therefore expect these files to change under both engines.

### Cutover / soak / apply-flip / cutback
Same unit, timer, env, and lock ⇒ bash and grokfleet never run concurrently.
- `make ts-cutover SOAK=1` — install the SOAK drop-in (`ExecStart=/opt/grok-fleet/grokfleet reconcile --dry-run`, config ignored). This is the ONLY path into the timer during the gate/soak.
- `make ts-cutover` (wrapper form) — REFUSES unless the soak marker `/var/lib/grok-fleet/fleet2.soak-ok` exists; only `ts-apply-flip` writes that marker.
- `make ts-apply-flip [SOAK_SINCE=-24h] [FORCE=1]` — a **binding** check: over the trailing window it requires ≥ ⌈0.69 × (window/300)⌉ `reconcile: done (DRY-RUN)` lines (199 at 24 h) and zero non-zero `ExecMainStatus`/`Result=exit-code` runs; on pass it writes the marker (an attestation) and installs the runtime **wrapper** drop-in (`--apply` evaluated at runtime from `config.toml`'s `apply = true`). `SOAK_SINCE` may only lengthen the window (≥ 24 h). `FORCE=1` overrides the check and records `forced=1 …` INTO the marker so a skipped soak stays visible.
- `make ts-cutback` — the phase-3 **rollback**: restore the previous grokfleet binary (`mv -f /opt/grok-fleet/grokfleet.prev /opt/grok-fleet/grokfleet`, kept by `ts-deploy` / the installer) AND reinstall the SOAK (dry-run) drop-in, so a bad binary cannot apply mutations while it is being diagnosed; re-flip with `ts-apply-flip` after a fresh clean soak window. REFUSES (rc 1) when there is no `.prev`. Note the semantic changed at phase 3: it used to mean "remove the drop-in, daemon-reload, back to bash `fleetctl`", which is dead now that D7 retired `fleetctl` — removing the drop-in would leave the unit pointing at a binary that no longer exists.
Each target daemon-reloads and prints the resulting `systemctl cat` ExecStart. The wrapper ExecStart is byte-identical to `vps/install-vps.sh:212` with the binary swapped, and keeps `$apply` a BARE `$apply` (a `${apply}` would be expanded by systemd to empty and `--apply` lost).

### Stated deviations (phase 2)
- **D4/F5 API backoff ENFORCED** — bash writes `api.next_retry` (5/10/20-min backoff) but never consults it (dead code, main:2767-2774). grokfleet skips the devices GET while the marker is in the future (read-only run, no `api.fails` bump); a marker more than 20 min ahead is treated as corrupt and ignored.
- **D5/F1-F2 dynamic canary** — if `[fleet-brain].canary_box` is set the config-pass canary is fixed (bash semantics); if absent it is DYNAMIC (the lowest-index enrolled box with a tunnel up), logged on a separate `config: canary policy=<fixed|dynamic>` line after the verbatim pass-start line. The rollout canary keeps phase-1's resolution unchanged.
- **D10/F8 auto-rollout gated** — row d drift now WIRES the phase-1 upgrade engine, gated behind `[rollout] auto` (shipped default `false` ⇒ `WOULD rollout` lines only; `true` ⇒ the engine runs once per tick, a user-granted flip). Unresolvable `[rollout].src` degrades to drift-unknown, never rc 3. The drift decision itself is a VERSION comparison (see "Drift key" under the config keys), so a grokfleet-only release does not trigger a fleet-wide rollout. **On the production VPS `auto = true` is LIVE** (flipped after the 5.7.1 gate): rollout is how a box gets new boxup code, and it is the ONLY way — nothing on the box updates itself (see the note under "Config keys" and the corrected ansible-pull comparison in `docs/DESIGN.md`).
- **D7 in-process fetch header** — the Tailscale token is passed via an in-process `fetch` `Authorization` header (never argv/env/a spawned curl), a strictly smaller exposure than bash's curl `--config` file.
- **D12/F4 lock rc** — `reconcile` returns rc 0 when the lock is held (bash), while `upgrade --apply` keeps rc 6 (phase 1); both kept per subcommand.
- **D3/F10-S2 rotate threshold** — row c compares whole days against `floor(FLEET_ROTATE_BEFORE_SECS/86400)`; with the 604800 default this is bash's literal `< 7` exactly.
- **F6 notify 0600** — inherited from phase 1: Telegram delivery is refused unless `telegram.env` is mode 0600 (bash checks content only); fail-closed on a world-readable token is kept.
- **D4 WOULD prefix (phase 3 fix)** — the reconcile mutation-gate WOULD line's `read-only ` prefix is now CONDITIONAL on the run-wide read-only latch, fixing the bash bug at main:2872 (where `${readonly:+read-only }` always substituted). The two forms:
  - healthy dry-run (no latch): `reconcile: <box> WOULD <action> (dry-run/no-apply)`
  - latched run (e.g. a Tailscale API 401/500 that set the read-only latch): `reconcile: <box> WOULD <action> (read-only dry-run/no-apply)`
  The config-pass (`config: <box> WOULD push …`) and rollout (`reconcile: WOULD rollout …`) WOULD lines carry no prefix and never gain one.

## grokfleet API + TUI (grokfleet admin panel — phase 3.x, 5.5.0)

The admin panel is one binary, two subcommands: `grokfleet serve` (VPS-side
tailnet-bound token-auth HTTP/JSON API — the single data+action surface; AI
agents curl it) and `grokfleet tui` (a laptop admin panel that consumes only that
API and holds zero fleet logic). Built in two sequenced lanes: **lane A** is
serve + API + history (this section's engine); **lane B** is the TUI. The
decisions below are namespaced `TUI-D<n>` (the r4 blueprint's decision wall).

### TUI-D1 — thin adapter
Endpoints call the SAME internal modules as the CLI commands (StateFs, config
render/diff, check, mint/rotate, rename, reconcile). Behavior-preserving
extraction only; the existing test suite stays green unmodified. Subprocesses are
limited to external tools (`journalctl`, `diff(1)`, ssh) — never self-invocation.

### TUI-D2 — bind + auth
`serve` binds the VPS tailnet IPv4 (`tailscale ip -4`, first line; binary
absent/empty/error ⇒ refuse to start rc 6; `--bind <ip>` override for tests).
Port 9891 (`--port <n>` override). Tokens live in
`${FLEET_ETC}/serve-tokens.toml`, mode **600** enforced (wrong mode/owner/
missing/malformed at startup ⇒ refuse to start, log why). Format:

```toml
[tokens.<name>]
token = "<plaintext>"
scope = "admin"   # or "readonly"
```

`<name>` must match `^[a-z0-9-]{1,32}$` (audit-forgery guard). Plaintext is
acceptable at this trust level (same posture as the Tailscale token file).
Comparison: SHA-256 both sides, then `crypto.timingSafeEqual` (length-safe —
never throws on a short/long presented token). The file is re-checked per request
by an uncached mtime stat; a reload re-enforces mode/owner; a **malformed file on
reload keeps the last-good token set** and logs a warning — a running server
never crashes or drops to zero tokens on a bad edit. `401` invalid/missing, `403`
readonly-on-POST. Error bodies never echo tokens or fleet data.

### TUI-D3 — mutations: in-process held lock + audit
Mutation endpoints hold `${FLEET_STATE}/reconcile.lock` **in-process** via
`bun:ffi` `flock(2)`: open an fd on the lock file, loop `flock(fd,
LOCK_EX|LOCK_NB)` at 250 ms intervals up to **T=30 s**; on timeout close the fd
and return HTTP **423** `{error:{code:"lock_busy"}}` (an apply tick legitimately
runs minutes). On success run the op, `close(fd)` in `finally`. No helper child
exists to orphan — the kernel releases the lock on ANY process death. This is
compatible with the CLI/timer's util-linux `flock` (same advisory lock, same
file). An in-process async mutex sits AHEAD of the ffi lock; the mutex wait
shares the SAME T=30 s budget (one ceiling per request — no unbounded client
hang). The dlopen chain is `libc.so.6` → `libc.so`; a missing symbol ⇒ serve
refuses to start with a clear reason. Lock-taking set: `config-push`,
`rotate-key`, `rename`, `reconcile` (NOT `check`, non-destructive).
**Re-entrancy rule:** no core may re-acquire `reconcile.lock` while its handler
holds it — the rename handler injects a lock-held `RenameOps` whose
`acquireLock()` returns `"ok"` (the request already holds the lock; the external
`flock -w 90` cannot see the fd-held lock and would self-deadlock 90 s
otherwise), and the `/v1/reconcile` job calls `runReconcile(assembleTickDeps(…))`
DIRECTLY, never `cliReconcile`. Every mutation appends
`<ts> token=<name> action=<x> box=<y> rc=<n>` to `${FLEET_STATE}/audit.log`
(mode 0600, unbounded) and journald; for the async reconcile job the line is
written ONCE at job completion with the job id (never at 202-time — no
missing/double rc). **Operator note: `audit.log` is unbounded — configure
logrotate** (e.g. a weekly `copytruncate` rule) if the fleet mutates often.

### TUI-D4 — snapshot = history
**From 5.9.0 the snapshot is STORE ROWS, not a daily file** (state-store D3): the
tick writes `snapshots` + `snapshot_boxes` + `snapshot_skipped` in one
transaction, `history/*.jsonl` is no longer written, and the =<2 KB line cap and
its `boxes_dropped` stub are gone with it. The WIRE SHAPE below is unchanged —
`GET /v1/fleet` and `GET /v1/history` reassemble exactly this JSON — so
everything in this section still describes what a client sees. What follows
describes the 5.8.0 storage, kept because the shape is the contract.

The reconcile tick appends one line to
`${FLEET_STATE}/history/<YYYY-MM-DD>.jsonl` (daily files):
`{v:1, ts, apply, canary, boxes:[{name,tunnel,check,ver,drift,config,checkfail,asleep,expiry_days}]}`.
`check` is `"OK"|"FAIL"|"-"` (fleet-status semantics); `ver` is the human version
from `splitVersion` (not just the sha); `drift` is the row-d verdict, which since
5.7.1 compares that VERSION against the target's VERSION and not the target sha
(D5);
`config` is `"in-sync"|"drift"|"skip"|null` (sourced by the extended `PushResult`
`cur`/`want` shas — behavior-preserving); `canary` is the box the config pass
ACTUALLY used that tick (the config-pass canary, NOT the rollout canary; `null`
when no managed files). The append runs on a `finally`/every-return path of
`runReconcile` so an early-return tick (e.g. empty targetBoxes) still logs. Line
is ≤2 KB, mode 0600; a write failure never fails the tick (warn only).
`GET /v1/fleet` = the last line of the newest history file + a live state-marker
merge (file read, NO ssh); live markers (`*.checkfail`, `*.asleep`, `*.expires`)
override the snapshot's copies, probe-derived fields come from the snapshot.
`tick_age_s` in `/v1/health` derives from the same line (absent/unwritable ⇒
`null`, TUI banners STALE/UNKNOWN). Freshness on demand =
`POST /v1/boxes/:name/check`. Prune: files >92 days at startup AND lazily on the
first history read of a new day (no rollover timer).

**Expected gap under a long mutation:** a long API mutation holds the lock, so a
timer reconcile tick that lands during it is **skipped** (rc 6 → the CLI logs
"skipping this run") and records no snapshot — a brief history gap. This is
expected and is covered by the STALE banner (a snapshot older than 15 min goes
yellow).

### TUI-D8 — deployment
`grokfleet-api.service`: `ExecStart=/opt/grok-fleet/grokfleet serve`,
`Restart=on-failure`, `RestartSec=5`, `StartLimitIntervalSec=0` (slow tailscaled
must not park the unit in `failed`), `After=network-online.target
tailscaled.service`, env EXACTLY as grokfleet-reconcile INCLUDING `HOME=$STATE_DIR`
(the refuse-to-start + Restart IS the boot-order retry). Installed by the
idempotent `install_fleet_api` in `vps/install-vps.sh`; **NOT enabled by
default** — the empirical gate starts/enables it on PASS.

### HTTP contract (v1)
All under `/v1/`. `GET /v1/health` is unauthenticated (`{ok,version,tick_age_s}`).
Status mapping: 200 = operation ran (body `{rc, log:[lines]}` — a nonzero domain
rc is still HTTP 200; clients read `rc`); 400 bad body / `confirm_mismatch`;
401/403 auth; 404 unknown route or box not in `enrolled.tsv`; 423 `lock_busy`;
409 `job_running`; 500 unexpected. Errors: `{error:{code,message}}`. Destructive
POSTs (`config-push`, `rotate-key`, `rename`, `reconcile`) require body
`{confirm:"<box-name>"}` (`{confirm:"fleet"}` for reconcile); a mismatch ⇒ 400
`confirm_mismatch`. Box names are validated (`isValidBoxName`) + enrolled-
membership-checked (re-read per request) BEFORE reaching any argv.

### TUI-D6/D7 — TUI config + degradation (lane B)
`~/.config/grok-fleet/tui.toml` (`url`, `token`; mode 600 enforced); env override
`GROKFLEET_ADMIN_URL`/`GROKFLEET_ADMIN_TOKEN` (never `FLEET_API_*`, which is the
Tailscale pair). Poll `GET /v1/fleet` every 5 s; API unreachable ⇒ last-good data
greyed + red `LINK DOWN <age>`, keep retrying, never exit; snapshot older than
15 min ⇒ yellow `STALE <age>`.

### Per-box detail + the diff/journal/history views (5.7.0)

`GET /v1/boxes/:name` (readonly, no ssh) reports five OPTIONAL fields alongside
its existing `box` and `markers`, all read from state the reconcile tick already
writes:

| field | source | absent as |
| --- | --- | --- |
| `checkfail_count` | `<box>.checkfail` | `null` |
| `asleep_since` / `asleep_last` | `<box>.asleep` | `null` |
| `expires_at` | `<box>.expires` (`YYYY-MM-DD`) | `null` |
| `api_backoff` | `api.fails` + `api.next_retry` | `null` |

They sit at the TOP level rather than inside `markers`, whose `checkfail` is the
BOOLEAN that `checkfail_count` is the number behind. The failure count is read
through `ReconcileState.apiFails()`, a read-only accessor: the other public path
to that number, `recordApiFailure`, bumps the counter and writes a next-retry
stamp, so a read path calling it would push the engine into a backoff it never
actually entered. A `GET` leaves the three `api.*` files byte-identical.

Every field is optional on the wire and the TUI client's shape validator keys on
`name` alone, so a 5.6.0 engine's answer still validates; the pane renders the
missing facts as `—` rather than dropping the link.

The TUI shows them as labelled rows in the detail pane, and ONLY when the stored
facts carry the currently selected box's name — during an in-flight selection
change the rows read `—`, never the previous box's numbers under the new box's
header. The pane's data is loaded by one combined box+history fetch that fires
whenever the SELECTED BOX NAME CHANGES, including the first poll's selection
(which no keypress announces) and any selection recovery that lands elsewhere.

Three read-only full-frame views open over the box table:

| key | view | scope | notes |
| --- | --- | --- | --- |
| `D` | `GET /v1/boxes/:name/diff` | readonly | an empty diff renders `in sync` |
| `J` | `GET /v1/boxes/:name/journal?lines=80` | admin | a readonly token's 403 renders `journal: admin token required` |
| `H` | the already-loaded 24 h history | — | no request; newest first, newest 288 rows |

Inside a view, `j`/`k` and the arrows scroll, `r` refetches, and `Esc` or `q`
closes it (`q` quits only from the table). Each view captures its box name and
content AT OPEN, so the 5 s fleet poll that keeps running underneath never swaps
rows under the operator, and `r` targets the CAPTURED box rather than whatever
the selection has become. While a view is open the detail fetch is suppressed
entirely; closing it onto a different box fires exactly one fetch. The
`LINK DOWN` / `STALE` banners keep their precedence and render above any view.

Views paint through a viewport sized from `rows` minus the frame's own chrome
(header, banner, spacers, title, message line, and the footer, which is TWO
lines below 120 columns), so the footer is always the last line on screen and a
long diff never scrolls it away.

### The TUI renders through Ink (5.7.0, blueprint fleet-tui-ink)

The painter is a library's job now. `grokfleet tui` is an [Ink](https://github.com/vadimdemedes/ink)
(React) application; the 1,300 lines of hand-rolled ANSI in `src/tui/render.ts`
and `src/tui/term.ts` are deleted. What each file owns:

| file | owns |
| --- | --- |
| `tui/state.ts` | `TuiState` and every pure transition (`handleKey`, `applyFleet`, the view/detail rules) |
| `tui/model.ts` | the presentation model: plain strings and a semantic `Tone`, never an ANSI byte |
| `tui/layout.ts` | the row budget — how tall each region may be, and the table's window |
| `tui/keys.ts` | Ink's parsed keypress → the reducer's key vocabulary |
| `tui/tone.ts` | the only place colour is decided |
| `tui/render-options.ts` | Ink's render options, shared by production and the frame tests |
| `tui/app.tsx` + `tui/components/` | the React tree; the components are one `<Text>` per model line |

Alt screen, raw mode, resize and terminal restore are Ink's, via
`alternateScreen: true` plus its `signal-exit` registration for
SIGINT/SIGTERM/SIGHUP/exit. The only lifecycle code left is a crash barrier for
an uncaught exception: unmount, then an empty `stdout.write` whose callback runs
only after the teardown bytes have reached the kernel, with an unref'd 200 ms
fallback so a destroyed stdout cannot turn a crash into a hang. `exitOnCtrlC` is
off so ctrl-c reaches the reducer, and `patchConsole` is off so `log()` on stderr
is never swallowed.

Three behaviour changes came with the port, all golden-pinned:

1. The box table paints a WINDOW of the fleet plus a `rows a–b of N` indicator,
   bottom-anchored on the selection. The old painter emitted every row and let
   the terminal swallow the overflow.
2. The detail pane is omitted, never clipped, when the row budget is shorter than
   its fixed height (`DETAIL_ROWS`), in addition to the long-standing 100-column
   cutoff.
3. Ctrl and alt combinations other than ctrl-c map to nothing. Ink reports ctrl-P
   as the letter `p`, which the action table would have read as config-push.

Testing: `bun test` mounts the app TTY-free through the same render-options
factory and compares against `fleet/test/tui/fixtures/*.txt`, captured from the
hand-rolled painter before it was deleted. Ink turns the alt screen off when
stdout is not a TTY, so the alt-screen and restore bytes are covered by a pty
smoke in `tests/test-makefile-targets.sh` instead (python's `pty.fork`, because
`script` is not installed everywhere), against a closed port so it can never
reach the production API.

### The TUI's palette and glyphs (5.7.2, blueprint fleet-tui-visual)

Colour is named once, in `tui/tone.ts`, and nowhere else. One **main** colour
carries the chrome (`MAIN #7aa2f7` — the header bar, the column headers, the
card frame, the group separators, the `grokfleet` word), one **accent** carries
everything interactive (`ACCENT #bb9af7` — the footer's key letters, the
selected row, the canary star, the admin scope), and four semantic colours carry
state and nothing else: `OK #9ece6a`, `WARN #e0af68`, `DOWN #f7768e`,
`MUTED #565f89`. The selected row is a bar (`#3d59a1` ground, `#c0caf5` text),
never `inverse`, which flips per-cell colours into unreadable pairs. There is no
`dim` tone: `dimColor` is grey-on-grey on several dark themes, so quiet text is
the real MUTED colour instead. `NO_COLOR` still erases every prop, so a
colourless frame is the coloured frame minus its SGR bytes.

The glyph legend — all width 1, no emoji, measured with `string-width` in
`test/tui/tone.test.ts`, because a width-2 cell shears every column:

| glyph | tone | means |
| --- | --- | --- |
| `●` | OK | healthy: tunnel up, check OK, no drift |
| `◆` | WARN | degraded: drift `yes`, config `drift`, or a checkfail |
| `✖` | DOWN | the check FAILED |
| `☾` | MUTED | asleep — the normal case on this fleet, never an error colour |
| `○` | MUTED | down, never probed, or unknown |
| `★` | ACCENT | the canary box (the column header stays `C`) |

`!` is gone: it read as an error while it meant "needs attention". The header
counts use the same glyphs and the same tones, the table tones each CELL by its
own meaning rather than painting a whole row from the box's health (a drifted
`VER` glows, an `in-sync` config stays quiet), `EXPIRY` turns WARN inside 30 days
and DOWN inside 7 (the rotate threshold in `decide.ts`), and the detail pane is a
framed card whose 24h sparkline is truncated to the pane instead of wrapping into
the frame.

Dependencies: `ink`, `react`, `@types/react` — and `react-devtools-core` as a
REGULAR dependency. Ink's reconciler does `await import('./devtools.js')` under
an `if (process.env.DEV === 'true')` guard and bun's bundler follows that dynamic
import regardless of the guard, so the package must resolve at build time or
`make ts-build` fails. `DEV` is never set, so it is never activated. `make
ts-deps` installs from the TRACKED `fleet/bun.lock` with `--frozen-lockfile`, and
`ts-test`/`ts-build` (and so `ts-release-build`) depend on it.

## Retired: bash `fleetctl` (last at c303696)

Since 5.4.0 (phase 3) the brain engine is **grokfleet** (bun+TS); the bash
`fleetctl` script is retired and `git rm`'d. The last bash version is readable at
`git show c303696:fleetctl`.

- **Locality (F2).** grokfleet is a VPS-side tool for `status`/`check`/`rollout`/
  `fleet-status`/`config`/`enroll`/`rename`/`mint-key`; only `list`, `ssh` and
  `remove-timer` are laptop-runnable. On a host with no `FLEET_BOX_KEY` the
  VPS-side commands refuse with `<cmd>: VPS-only in grokfleet — this command now
  runs over the reverse tunnels (docs/FLEET-BRAIN.md §retirement)` rc 6.
- **install-timer / remove-timer (D6/F7).** `grokfleet install-timer` is retired —
  it prints `install-timer was retired in 5.4.0 — the VPS grokfleet-reconcile.timer
  alerts instead (docs/FLEET-BRAIN.md)` rc 2. `grokfleet remove-timer` is KEPT so
  operators can clean up the OLD laptop user timer; **run it once per laptop**.
  The manual equivalent is:
  `systemctl --user disable --now fleetctl-check.timer; rm -f ~/.config/systemd/user/fleetctl-check.{timer,service}; systemctl --user daemon-reload`.
- **Manual fallback (D7/M6/Q4).** The installer keeps the previous bash binary,
  non-executable, at `$OPT_DIR/fleetctl.retired-c303696` (mode 0644) for ONE
  release (deleted in 5.5.0). To run it manually as an emergency fallback:
  `sudo install -m 0755 /opt/grok-fleet/fleetctl.retired-c303696 /opt/grok-fleet/fleetctl && /opt/grok-fleet/fleetctl reconcile`.
- **Installer (D7).** `vps/install-vps.sh` fetches the pinned grokfleet release
  asset and verifies it against the in-repo `GROKFLEET_SHA256` (§"Release +
  install"; it used to build from the checkout with `make ts-build`, requiring
  bun on the VPS), installs it to `/opt/grok-fleet/grokfleet`, and adds a PATH
  symlink `/usr/local/bin/grokfleet`. `--uninstall` removes the symlink (only when
  it resolves to our target).
- **Retirement ORDERING (the r2 incident).** The retirement above happens only
  **after** `mv -f` has put a verified, smoke-tested grokfleet live. It used to run
  first, at the top of `install_grokfleet()`, and `install_grokfleet || exit 1`
  disables `set -e` for the whole function body — so an ENOSPC on the 80 MB
  copy, a `noexec` mount or a wrong-arch binary did not abort: control reached
  the `version` smoke test, it failed, and the rollback restores `grokfleet.prev`
  ONLY, never `fleetctl`. Production was left with its engine renamed to a
  non-executable 0644 file and no replacement. Do not move this block back.
- **Rollback.** FAST — restore the retired bash binary + its ExecStart and
  `systemctl daemon-reload && systemctl restart grokfleet-reconcile.timer`. FULL —
  `git checkout c303696 && sudo bash vps/install-vps.sh` (after the phase-3 merge
  `main` has no `fleetctl`). State files are compatible both ways (phase-2 D2).

### Changelog — 5.4.0 (retirement release, D17)

Intentional behaviour changes (the ONLY ones; everything else is byte parity):
- **D3/F2** — `status`/`check`/`rollout` re-based on the phase-1 engine: their
  transport (reverse tunnel), locality (VPS-only), and box set (`enrolled.tsv`)
  changed from bash's tailnet `sshpass`/laptop-or-VPS/tailnet-discovery.
- **D4** — the reconcile WOULD line's `read-only ` prefix is conditional on the
  latch (bash printed it unconditionally).
- **D5** — dynamic config-pass canary when `[fleet-brain].canary_box` is unset.
- **D6/F7** — the laptop `install-timer` is retired (rc 2 notice); `remove-timer`
  is KEPT to clean up the old user timer (creation removed, cleanup kept).
- **D7** — bash `fleetctl` retired; grokfleet is the unit engine; a `/usr/local/bin/grokfleet`
  PATH symlink is added; `--dirty` is accepted for compatibility but the dirty-tree
  refusal is not ported (grokfleet deploys the resolved ref, never the working tree).

## Zero-touch join (discover + adopt + repair — 5.6.0)

Before 5.6.0 membership was a static `enrolled.tsv`: a box that was on the
tailnet with sshd up but not enrolled was invisible to the tick, and an operator
had to run `grokfleet enroll <box>` on the VPS by hand. After an image swap the box
came back under the same identity (because `/workspace` persists) but nothing
repaired a lost VPS-side artefact or a lost `[fleet]` block. Since 5.6.0 the
engine does both itself, inside the ordinary reconcile tick.

### Candidate rule

A tailnet peer is a candidate for adoption iff **all** of:

- its name matches `^grok-box-[0-9]{3}$` (a legacy 1–2 digit name is reported as
  `skipped:needs-rename` and never adopted — rename it first);
- the tailnet says it is online;
- it is NOT already in the resolved membership;
- its box index collides with no enrolled box's index (`skipped:index-collision`,
  logged at ERROR).

**Tags are not gated.** A box approved by URL arrives UNTAGGED with an EMPTY
hostname file — both normal — and tagging happens after adoption through the
existing mint/retag path.

### Preconditions (all fail CLOSED)

- **P1 — Tailscale API token.** Preflighted once per tick. Absent or unreadable
  ⇒ every candidate is `skipped:no-api-token`, with no ssh and no backoff record.
- **P2 — box ssh password.** Precedence: `FLEET_SSH_PASSWORD` env >
  `$FLEET_ETC/box_passwd` (mode 600, owned by the fleet user) > `[ssh].password`
  in the brain config > **refuse**. grokfleet's baked default password does NOT
  count for adoption: trying a baked credential against a box the engine has
  never met is exactly what must fail closed. An EXISTING fleet must therefore
  re-run `vps/install-vps.sh` with `BOX_PASSWD=...` set before adoption does
  anything; without the file every candidate is `skipped:no-box-password`.
- **P3 — reachability implies boxup.** A box's sshd IS boxup's sshd, so anything
  reachable on the tailnet already has boxup. Discover therefore has NO install
  or tarball path; `boxup version` is read as advisory and a box whose boxup is
  missing or unparsable is `skipped:boxup-missing` for an operator. Rollout and
  upgrade remain the delivery path.

### Rails

- **Index collision** — never adopt over an enrolled box's port.
- **Name mismatch** — a NON-EMPTY `/workspace/box-setup/hostname` that disagrees
  with the tailscale name ⇒ `skipped:name-mismatch`. An absent or empty file is
  `install.sh`'s default and carries no opinion.
- **Cap** — at most ONE mutation per tick, shared between adopt and repair.
  Repair outranks adopt: adopt yields the slot whenever a repair may be due and
  logs `discover: adopt deferred (repair pending on <box>)`.
- **Budget** — 60 s of cumulative discover work per tick, split 30 s for
  adopt-side probes and 30 s RESERVED for repair-side content checks, so a slow
  or unhealthy fleet cannot starve repair. The accumulator is paused while the
  membership loop runs. Past its share a side stops STARTING new work.
- **Read-only latch** — a tick that reports itself read-only (e.g. after a
  Tailscale API failure) adopts nothing, repairs nothing, writes no backoff
  record, and logs `discover: skipped (readonly latch)`.
- **Backoff** — per-box failures are recorded in `$FLEET_STATE/discover.json`
  with a 1, 2, 4 … tick backoff capped at 12 ticks; success clears the record.
  A record untouched for 288 ticks (~24 h) is pruned and the file holds at most
  64 records, so an indefinitely offline box cannot accrue state forever.
- **`FLEET_BOXES`** — when the explicit membership seam is set, discovery is
  disabled entirely.

### Adoption

Adoption is the ordinary `grokfleet enroll` orchestration run IN PROCESS behind the
same side-effect seam, over the TAILNET (`sshpass -e ssh box@<box>`, an explicit
`ConnectTimeout=20`), with the tunnel wait set to **0**: the enrolment is
RECORDED and tick N+1 proves the tunnel through the normal decision table. No
auth-key handling of any kind happens here — per-box tag-scoped keys are seeded
by decision-table row a AFTER the tunnel is up, which is the blast-radius
doctrine above, and discover must not invert it.

The mutation has named abort points in the real enrol order — `acl` (30 s),
`read-pubkey` (20 s), `install-vps-key` (local), `install-box-key` (20 s),
`write-box-config` (20 s), `record-enrolled` (local). A timeout at any remote
point aborts as `skipped:timeout-<point>` with a backoff record. Partial state
is real and stated: a timeout at `write-box-config` leaves a VPS
`authorized_keys` line and an `/etc` mapping with no `enrolled.tsv` entry, i.e.
a restricted permitlisten-scoped line for a port nobody dials. The retry
converges because the VPS line is now deduped by PORT as well as key material.

### Repair (the survival property)

A box IN membership whose tunnel is down while the tailnet says it is live is
the condition decision-table row e already computes. **"Live" means
`connectedToControl`, not `online`** — the Tailscale v2 devices endpoint has no
`online` field and never did, so the bash brain and its port both read `online`
as always false and row e could only ever say "asleep"; repair, the incoherent
alert and the repair-over-adopt priority were unreachable in production until
5.6.0 fixed the derivation (a device is also fresh whenever it is live, because
the API may omit `lastSeen` for a connected device). Repair fires only after
that condition has held for **two consecutive ticks**, counted in a marker
distinct from the incoherent alert counter, written inside the membership loop
at the row-e evaluation and carrying the stamp of the tick that wrote it. Adopt,
which runs before the loop, yields only to a marker from the immediately
preceding tick; repair, which runs after it, fires only on a current-tick marker.
A marker older than the preceding tick is ignored by both, so a de-enrolled box
needs no explicit clearing. Repair does NOT suppress the row-e alert.

The checks are CONTENT checks, not presence checks. The box's CURRENT tunnel
pubkey is read, and the fleet user's `authorized_keys` must carry exactly one
line for that port with exactly that key material, the `authorized-keys.map`
entry must match, and the box's `[fleet]` block must name this VPS and the right
`box_index`. Any mismatch reruns the adoption path with the fresh pubkey.

### Host keys — the engine owns its `known_hosts`

grokfleet used to let ssh resolve `~/.ssh/known_hosts` from the passwd entry, so
both units read `/root/.ssh/known_hosts` — a file the engine neither owns nor can
reason about. When a port or a name is REUSED across identities (a retired
record, or a box that lost `/workspace` and with it its persisted sshd host keys)
OpenSSH answered every tunnel call with `REMOTE HOST IDENTIFICATION HAS CHANGED`
and rc 255: `StrictHostKeyChecking=accept-new` accepts an UNKNOWN key but refuses
a CHANGED one, forever. In the field this made the engine mint a key, fail to
seed it over the banner, and revoke it again, every tick.

Since 5.6.0:

- **One file.** `$FLEET_STATE/known_hosts`, named on the two FLEET-DRIVEN argv
  builders only — the reverse tunnel (`[127.0.0.1]:<port>`) and the tailnet box
  ssh (`<box>`) — together with `GlobalKnownHostsFile=/dev/null`,
  `HashKnownHosts=no` and `CheckHostIP=no`, so no pin can escape the engine's own
  file, hide from `ssh-keygen -F`, or survive an `ssh-keygen -R <name>`.
  Interactive `grokfleet ssh <box>` is UNCHANGED: it is human-invoked, often from a
  laptop where `$FLEET_STATE` does not exist, and keeps the user's own host
  verification and the visible banner. `known_hosts` is engine bookkeeping in the
  class of `discover.json`, not part of the mutation surface, and is written on
  every tick including dry-run.
- **A banner is an OBSERVATION, never a trigger.** A tunnel call that meets the
  banner sets a one-tick `hostkey_mismatch` marker for that box, cleared on any
  later tick whose tunnel results contain no banner. While it is set, EVERY
  action that WRITES over that box's tunnel is deferred — mint, rotate, rollout,
  delete-then-rename and the config push each log
  `<action>: <box> deferred — host key mismatch` — so a rotation can never cause
  the mint-seed-fail-revoke again. Read-only check and status calls still run,
  because they are what makes the observation. The marker also feeds the repair
  hysteresis counter alongside row e.
- **Pins are forgotten only at identity-binding moments.** An enrol (manual,
  adopt or repair), a repair, and a candidate's one re-probe. Never on a banner.
  The tailnet spec is dropped unconditionally; the tunnel spec is FAIL-CLOSED
  behind an ownership check — `ss -tlnp` must show the local listener absent or
  held by an accepted sshd (`sshd`, `sshd-session`, or an `sshd:` display form),
  otherwise the pin is KEPT and the refusal is logged. The cost of a wrong keep
  is one more unhealthy tick; the cost of a wrong forget is re-pinning a squatter
  and handing it the next secret.
- **A foreign listener is DOWN.** `tunnelUp` now reads the owner too: an
  unaccepted `comm` reads as `tunnel: down` on every engine path AND on
  `grokfleet config diff`, so a squatter on a member port is never dialled. An
  unverifiable owner reads up ONLY for a non-root caller (so a non-root
  `grokfleet fleet-status` does not report the whole fleet as down); as root it
  reads DOWN, because the exception is bound to its premise.
- **Healing takes three ticks and no human.** +1 sees the banner and marks it;
  +2 sees it again, so the counter reaches 2 and repair forgets the pins and
  re-runs the enrol; +3 re-pins through `accept-new` and the box is healthy.

**Retirement runbook.** Retiring a box record must forget its pins, or the next
box to take that port or name meets the banner. Remove the `enrolled.tsv` row,
the `authorized-keys.map` row, the `$FLEET_ETC/authorized-keys.d/<box>.line` and
the fleet user's `authorized_keys` line as before, and ALSO run both specs
against the engine's file:

```sh
ssh-keygen -R "[127.0.0.1]:<port>" -f "$FLEET_STATE/known_hosts"
ssh-keygen -R "<box>"              -f "$FLEET_STATE/known_hosts"
```

### Observability

Each tick's snapshot line carries an OPTIONAL `discover` object
(`{candidates, adopted, repaired, skipped}`); readers tolerate its absence and
there is no schema version bump. When a line would exceed the 2 KB cap
`discover` is dropped FIRST — `boxes` is never sacrificed for it. `GET /v1/fleet`
exposes the same object, and the TUI renders one summary row.

### Out of scope

A box with no `/workspace` (truly bare, no tailscale) is unreachable by anything;
survival relies on `/workspace` persistence, and losing it needs the human URL
dance once. No auth changes (the box password stays). No boxup delivery from
discover. No tag gating. Nothing new is added to the Tailscale API surface.

## State store (grokfleet 5.8.0 Phase A, 5.9.0 Phase B)

Before 5.8.0 the brain kept about twenty files under `$FLEET_STATE` plus ten under
`$FLEET_ETC`. Two of them were written atomically; every counter was a plain
`writeFileSync` whose failure was swallowed, and a corrupt counter read as `0` —
"absent", "corrupt" and "zero" were indistinguishable and nothing logged. From
5.8.0 the engine's mutable state lives in ONE schema-versioned SQLite file and
the old files become a read-only export. 5.9.0 finishes the move: a box's
membership and its liveness get NAMES, enrolment becomes a resumable saga, and
the tick's snapshot joins the same file — `inventory.json` and `history/*.jsonl`
are retired with it.

### The file

`$FLEET_STATE/fleet.db`, opened through `bun:sqlite` by exactly one module
(`fleet/src/store/db.ts`). WAL journalling, `synchronous=NORMAL`,
`busy_timeout=5000`, `foreign_keys=ON`, all tables `STRICT`. The database and
both sidecars (`fleet.db-wal`, `fleet.db-shm`) are mode `0600`; grokfleet sets
`umask 077` before creating them. A read-only or unwritable `$FLEET_STATE` is a
refusal (rc 3) naming the directory and the errno — a tick that cannot persist
must not pretend it did.

### Schema and `min_reader`

`PRAGMA user_version` carries the schema number; `meta.min_reader` is the LOWEST
schema number that can still operate the file. Migrations are forward-only,
additive and each runs in its own transaction with the version bump INSIDE it, so
a crash between the DDL and the bump replays cleanly.

A binary that meets a NEWER file opens it when `min_reader` allows and refuses
(rc 3, naming the file, both versions and `min_reader`) when it does not. Every
migration in this design is additive, so `min_reader` stays 1 and a 5.8.0 binary
keeps working against a Phase B (v2) file, ignoring the tables it does not know.
That is the Phase B rollback.

Schema v1 holds `meta`, `engine` (tick ordinal + the Tailscale API backoff
triple), `boxes` (surrogate `box_id`, `name`, `idx`, `port`, `phase`,
`enrol_stage`, `pubkey`, timestamps), `box_counters` (the eight per-box markers as
columns), `box_keys` (the Tailscale key id plus BOTH expiry forms in one row),
`alerts`, `audit` with a 92-day retention and an index on `at`,
`divergence_findings` and `discover_ledger`.

Schema v2 (5.9.0) adds three tables and two indexes and nothing else:
`snapshots` (one row per tick — the `SnapshotLine` fields plus the tick's
resolved `target_ref`/`target_sha`/`target_version`), `snapshot_boxes` (one row
per box per tick, keyed by NAME so history outlives a rename or a
`retire --forget`, plus the `observed` label) and `snapshot_skipped` (the
discover pass's skip list), with `snapshots(ts)` and `snapshot_boxes(name, tick)`.
Both are additive, so `min_reader` stays 1 and a 5.8.0 binary keeps operating a
v2 file.

Membership is `boxes WHERE phase='enrolled'`, everywhere, from 5.8.0 on: the
tick, the inventory, the upgrade planner, the index-collision rail and the export.
A row that is `enrolling` or `retired` is not a member and is not adoptable.

### Phase: a box's membership, named

| Phase | Meaning |
|---|---|
| `enrolling` | the enrol saga has started and not finished. NOT a member, NOT adoptable — the resume pass owns the row. |
| `enrolled` | a member. The tick manages it, the export lists it, the upgrade planner plans for it. |
| `retired` | history. Not a member and NOT adoptable, which is the whole point: the name stays parked until an operator says otherwise. |

The only way a phase moves is `store.transition(name, from, to, actor, detail)`,
which asserts `from`, updates the row and writes the `audit` row in ONE
transaction. A wrong `from` is rc 1 naming the phase the row actually holds, with
nothing written. The legal edges are `enrolling -> enrolled`, `enrolled ->
retired`, `enrolling -> retired` (an operator aborting a stuck saga) and
`retired -> enrolling` (re-adoption, on the SAME row: counters reset, key row
dropped, a fresh saga).

### Observed: a box's liveness, named once

Before 5.9.0 a box's liveness was a TUPLE that every reader re-derived: the tick
had tunnel/check/drift/online plus four marker files, the API had a snapshot row
plus three live markers, and the TUI had a colour rule of its own. Nothing carried
a NAME for the state, so no two readers could be shown to agree.

`observe()` computes one per box per tick and stores it in
`snapshot_boxes.observed`. Precedence, highest first:

| Observed | When |
|---|---|
| `hostkey_mismatch` | a tunnel call met the changed-host-key banner, so every reading taken through it is about an unknown machine |
| `incoherent` | the API says online while both paths are dead — the sources contradict each other |
| `asleep` | both paths dead AND the API agrees the box is gone |
| `api_unknown` | the devices GET failed, or the run is latched read-only, so "online" has no value this tick |
| `unhealthy` | the tunnel is down, or `boxup check` failed |
| `drifted` | reachable and healthy, but not on the target VERSION |
| `healthy` | nothing to report |

It is a LABEL, not a decision input: `decide.ts` is untouched and no action
branches on it. `GET /v1/boxes/:name` and the TUI Detail card show it beside the
phase; `GET /v1/fleet` and `GET /v1/history` do not carry it, so their JSON is
unchanged from 5.8.0.

### Retiring a box

```
grokfleet retire <box>              phase -> retired; the name stays UN-ADOPTABLE
grokfleet retire --forget <box>     delete the row; the name is a candidate again
grokfleet retire --dry-run <box>    print the plan, change nothing
```

Editing `enrolled.tsv` by hand never un-enrolled anything: the discover probe
reaches a box by PASSWORD over the tailnet, not through the tunnel, so the next
tick re-adopted the name and the removal undid itself. `retire` works because the
RECORD of it is a store row the candidate rule consults.

It transitions the row (which leaves membership at once), removes the VPS
`authorized_keys` line and `$FLEET_ETC/authorized-keys.d/<box>.line`, revokes the
recorded Tailscale key best-effort (the NODE stays on the tailnet — removing a
machine is a different decision with a different blast radius), drops the key row
so the export removes `<box>.expires` and `keys/<idx>.json`, and re-exports. It
takes the reconcile lock like every other membership mutation, and refuses rc 6
when the lock is busy. The `known_hosts` pin is LEFT alone: a reused name rebinds
through the identity-binding path, which forgets the pin at the moment it rebinds.

`grokfleet enroll <box>` on a retired name revives THAT row and runs the saga.
`--forget` deletes the row and its counters, key row and alerts; the `audit` rows
survive, because `audit.box` is plain TEXT and not a foreign key.

### The enrol saga

Enrolment is five external writes, and 5.8.0 performed them with no record of how
far it got, so a half-enrolled box was something discovery had to detect and
clean up. From 5.9.0 the row is created `phase='enrolling'` BEFORE the first
write and carries `enrol_stage`:

| Stage | Step | On failure |
|---|---|---|
| 1 | install the VPS `authorized_keys` line | rc 1, no advance |
| 2 | write the `/etc` mapping copy | a WARNING: the stage ADVANCES with `enrol_warn` set |
| 3 | install the VPS box-access key on the box | rc 1, no advance |
| 4 | write the box's `[fleet]` block | rc 1, no advance. rc 4 ("config absent on the box") does not advance and does not record, exactly as before |
| 5 | `transition(enrolling -> enrolled)` + export | — |

Stages 1-4 are re-runnable, so a resume re-runs `enrol_stage+1 .. 5` rather than
starting over. Only an ATTEMPTED stage that returned failure bumps
`enrol_fail_streak`; a stage that advanced resets it.

RESUME lives inside the repair pass — no third pass and no third budget share.
The rules:

- adopt YIELDS when the existing tick-1 repair probe fires OR when an `enrolling`
  row exists and is not in backoff (the log line reads `adopt deferred
  (repair/resume pending on X)`);
- when both a repair-marker box and an enrolling row are due, they alternate by
  tick parity — even `tick_seq` repair first, odd resume first — so neither
  starves the other;
- a failed attempt takes a `discover_ledger` failure and the same doubling
  backoff, capped at 12 ticks. A budget deferral, a preflight skip and a lost
  mutation slot are NOT failures: no ledger record, no streak, no warning;
- two ssh stages rarely fit in one tick's reserve, so a resume advances at least
  one stage per tick it runs. That is stated behaviour, not a defect;
- `enrol-stuck` fires at three attempted-and-failed STAGES (not three ticks),
  once, and at most every 24 h. It is the `alerts` table's first writer.
  `grokfleet retire <box>` aborts a saga that will not finish.

### The legacy files are EXPORT-ONLY

grokfleet 5.8.0 no longer treats these as state. It rewrites them from the store
after every membership write and every key write, so a rollback to 5.7.1 finds
them correct at any instant. The exact set is:

| File | Written after |
|---|---|
| `$FLEET_STATE/enrolled.tsv` | every membership write |
| `$FLEET_ETC/authorized-keys.map` | every membership write |
| `$FLEET_STATE/<box>.expires` | every key write |
| `$FLEET_STATE/keys/<idx>.json` | every key write |

Both text files carry a header line naming the writer; 5.7.1's own `#` comment
lines are not preserved and rows are ordered by name. Counters are NOT exported —
they are ephemeral and 5.7.1 rebuilds them in a few ticks. `known_hosts` stays a
file (OpenSSH reads it), and the secrets under `$FLEET_ETC` stay operator-owned
files with mode enforcement.

Editing `enrolled.tsv` by hand no longer changes membership. The next tick
REPORTS the difference (see below) and the export overwrites the edit.

`inventory.json` and `history/*.jsonl` are RETIRED in 5.9.0 and are NOT part of
the export set. `inventory.json` was a second per-box view of the same fleet,
written by `grokfleet inventory` while the tick wrote a snapshot line; the command
now renders from the `boxes` rows plus the last tick's snapshot and writes no
file. The applied upgrade pass's `lastUpgrade` block, which nothing read back
except the next write of that same file, is an `audit` row now.

### Import, once

On its first tick 5.8.0 imports the existing files into the store, in one
transaction, and then resets the marker files it now owns. The gate is
`meta.legacy_imported_at` being absent — not the files being absent, because a
crashed import leaves an empty file behind:

| Marker | `enrolled.tsv` | Result |
|---|---|---|
| absent | present | import, then write the marker with `source=files` |
| absent | absent | fresh store, marker with `source=fresh` |
| present | either | never import |

An unparseable legacy file is rc 3 naming the file, with the transaction rolled
back and the marker unwritten: corrupt must never read as zero. Imported rows get
`phase='enrolled'`, `created_at` = import time and `enrolled_at` = NULL. After a
successful import the counter files are zeroed or removed to match 5.7.1's own
reset semantics, the API backoff triple is removed (a stale future retry stamp
would suppress the devices GET for twenty minutes after a rollback), and
`tick.seq` and `discover.json` are left alone.

### Commands

```
grokfleet retire [--forget] [--dry-run] <box>   un-enrol a box (see above)
grokfleet state check                     schema, integrity, rows, divergence (read-only)
grokfleet state backup                    take today's backup now
grokfleet state restore <file>            copy a backup over fleet.db (stop the timer first)
grokfleet state import [--force]          replay the pre-5.8.0 files into the store
grokfleet state reconcile-files [--apply] resolve a reported divergence (dry-run by default)
```

`state check` opens the store READ-ONLY: it runs no migrations and no divergence
check. When the check passes and the integrity flag is set, it reopens read-write
under `flock -w 90` for the single statement that clears the flag.

### Backups and integrity

Once per UTC day, inside the tick, grokfleet runs `PRAGMA quick_check` and then
`VACUUM INTO` a temporary file in `$FLEET_STATE/backup/`, chmods it `0600` and
renames it over `backup/fleet-<date>.db`. A same-day rerun refreshes that file
rather than adding one, and the seven newest are kept. `quick_check` also runs at
`grokfleet serve` start and at `grokfleet state check`.

A failing `quick_check` sets `meta.integrity_failed_at` and notifies. While the
flag is set the tick refuses with one log line and no writes, no backup is taken,
API MUTATION endpoints return 503 `integrity_failed`, and readonly endpoints and
the TUI keep serving the last data. `grokfleet serve` STARTS in this mode rather than
refusing: the unit restarts on failure with no rate limit, so a refusing serve
would loop full scans forever. The flag is cleared only by a passing
`grokfleet state check` or by `grokfleet state restore <file>`.

### Divergence between the file and the store

On the tick path only, under the reconcile lock, grokfleet compares the exported
`enrolled.tsv` with the store's enrolled set. The check is ADVISORY: it never
changes membership. A name in the file but not the store is `file-only`; the
reverse is `store-only`. A new or changed finding writes an `audit` row and
notifies once; an unchanged one re-notifies at most daily. A finding that stops
diverging is deleted with a `divergence-cleared` audit row. A missing or
unreadable file is reported as "cannot compare" and changes nothing at all —
absence is never read as emptiness in either direction.

`grokfleet state reconcile-files` prints the findings. With `--apply` it imports
`file-only` rows (reviving a retired row rather than inserting a second one) and
only PRINTS `store-only` rows with the `retire` command an operator may run.
Automatic retirement is deliberately out of scope.

**With `apply=true`, a file-only box is usually adopted before you can reconcile
it, and that is correct.** The tick reads membership, runs the divergence check
and reports the finding, and THEN runs discovery — which sees an online,
unenrolled, un-excluded name and adopts it in the same tick. The finding is real
(the membership snapshot the tick started from did exclude the box) and the audit
row and the notify both land; the box is simply already back by the time an
operator reads them. Nothing is lost, and `state reconcile-files` remains the
explicit path for a box discovery cannot reach. This was observed on the 5.8.0
live canary and is recorded here so it is not re-diagnosed as a bug.

### Rolling back 5.9.0 to 5.8.0

5.8.0 opens the v2 file (its log line names `user_version=2 min_reader=1`),
ignores `snapshots`, `snapshot_boxes` and `snapshot_skipped`, and resumes
appending `history/<day>.jsonl`. Three consequences worth knowing before you roll
back:

- **The Phase B period is a GAP in `history/`.** Nothing wrote a daily file while
  5.9.0 ran, so `GET /v1/history` and the TUI sparkline show the pre-upgrade days
  and then the post-rollback days with nothing between. The snapshots are still
  in the store, and re-installing 5.9.0 serves them again. The gap is documented
  rather than reconstructed: writing daily files from the tables would invent a
  history that no reader saw at the time.
- **`enrolling` and `retired` names stay parked.** The candidate exclusion ships
  in Phase A, so 5.8.0 neither adopts them nor spends the mutation slot on them.
  They wait for `grokfleet enroll` or `grokfleet retire --forget` after you re-upgrade.
- **`inventory.json` comes back** — 5.8.0 writes it again on the next
  `grokfleet inventory` or applied upgrade pass. 5.9.0 ignores whatever it finds
  there.

### Exit codes 6 and 7

- **rc 6** — the reconcile lock was held for the whole 90-second wait. Nothing was
  done. `grokfleet state check` and `grokfleet state reconcile-files --apply` use it.
  `grokfleet rename` and `grokfleet retire` return 6 for it too, and `retire`
  reuses the code for its refusal to un-enrol a box that currently holds a lease.
- **rc 7** — "recorded; export failed". Every store write committed and the
  mutation succeeded; only the legacy export a rolled-back 5.7.1 would read is
  stale. The tick, `grokfleet enroll` and the `state` subcommands all use it, and
  `grokfleet-reconcile.service` carries `SuccessExitStatus=7` so a lagging export does
  not park the oneshot unit in `failed` every five minutes. The Telegram notify is
  the signal, and the next tick's divergence check reports the lag until it
  clears. API mutation endpoints return 200 with a `warnings` entry
  (`code: "export_failed"`) instead, because a committed mutation is a success.

## Leases (grokfleet 5.11.0, blueprint fleet2-lease-api)

Nothing before 5.11.0 said "this box is in use". A CI runner, a proxy or an agent
picked a box by hand and the reconciler could push config or roll boxup onto it
mid-run. A **lease** is the reservation that fixes that: a row that says who holds
which box and why, plus one call that answers "give me a healthy box I can ssh
to" — with reasons when none qualifies.

A lease reserves a box and nothing else. It does not run anything for you, it
does not stream logs and it does not supervise a service; that is step 2.

### The model

| Field | Meaning |
|---|---|
| `kind` | `ephemeral` — a TTL (default 2 h, max 24 h), renewable up to a HARD 24 h lifetime from creation. `service` — no expiry; it lives until released (the long-lived proxy case). |
| `holder` | the API token's name, or `cli:<user>@<host>`. |
| `state` | `active`, `released`, `expired`, `lost`. |
| `released_at` | **the one predicate that matters.** `NULL` means the lease still DEFERS and still holds the box's slot, whatever its state. |

That last row is the whole rule, and every surface obeys it: `grokfleet lease ls`,
`GET /v1/leases`, the `lease` field on `GET /v1/fleet` and `GET /v1/boxes/:name`,
the TUI's `⚑`, and the tick's deferral. One box can hold at most one deferring
lease, enforced by a partial unique index rather than by a lock.

### Eligibility, and why not

`POST /v1/leases` picks the box you NAMED when it qualifies, and otherwise the
HIGHEST eligible index. Picking from the top keeps leases out of the config
pass's way: its dynamic canary is the LOWEST-index awake box.

A box qualifies when it is `enrolled`, its `observed` in the latest snapshot is
`healthy` or `drifted`, that snapshot is at most 15 minutes old, it holds no
deferring lease, and it is not the configured rollout canary. `drifted` is
deliberately eligible — with auto-rollout off a healthy box lags a boxup release
forever — and a caller that cares opts out with `require.no_drift` or
`require.boxup_version`.

When nothing qualifies the answer is **409** with a per-box reason map, in this
precedence when several apply:

```
leased by … > lost lease in grace (…) > leased by … (expired, grace)
  > configured rollout canary
  > observed <asleep|incoherent|hostkey_mismatch|unhealthy>
  > observed api_unknown (read-only tick)
  > snapshot stale (<age>)
  > drifted (require.no_drift)
  > boxup <v> < required <v>
  > boxup lacks job runner
  > job slot held by <id> / job slot held
  > phase <p>
```

No lease endpoint takes the reconcile lock and none of them returns 423. Two
concurrent acquires for one box are serialised by the index: one gets 201, the
other 409. A lease is honoured by the first tick that STARTS after the INSERT
commits.

### What the tick does

A box with a deferring lease is IN USE, so `rollout` and `config-push` are
deferred with one line each. `mint` and `rotate` still run: key expiry does not
wait for a build. If the box a canary pass depends on is leased, that pass is
SKIPPED rather than run without canary protection, and three consecutive skips
raise `rollout-canary-leased` or `config-canary-leased` once per day.

Expiry does not free the box immediately. The row becomes `expired` and keeps
deferring for a 10-minute grace, because the expiry may have happened under a
running command; the holder's `release` ends the grace early. Loss works the same
way: a box whose `observed` turns `asleep`, `incoherent` or `hostkey_mismatch`
loses its lease at once, and `unhealthy` needs two consecutive ticks (heavy work
can fail a single `boxup check`). A lost lease keeps deferring for 30 minutes, or
until the box has been back for two consecutive ticks.

`grokfleet retire` on a leased box refuses (rc 6). `--force` retires it anyway
and marks the lease `lost` with reason `retired`.

### Recipes

CI — one job, one box, released whatever happens:

```bash
grokfleet lease run --purpose "ci: build #1234" --json -- 'cd /workspace && make test'
```

`run` exits with the REMOTE command's rc when a command ran, and **255** when
nothing ran at all. 255 is also ssh's own transport failure, so a bare 255 is not
actionable: pass `--json` and key on the envelope instead.

```json
{"rc": 255, "lease_id": null, "box": null, "lease_state": "unknown",
 "reasons": {"grok-box-001": "observed asleep"}}
```

`lease_id: null` means nothing ran — retry later, the fleet was busy. A non-null
`lease_id` with `lease_state` of `lost` or `unknown` means the command's outcome
is NOT known: do not retry on the strength of the rc alone. `expired` means the
lease lapsed under a still-running command; the box is deferred for ten more
minutes and you should release when done.

A long-lived service — a proxy that must outlive any TTL:

```bash
id=$(grokfleet lease acquire --purpose "grok proxy" --kind service --json | jq -r .lease_id)
grokfleet ssh --lease "$id" 'sudo systemctl start my-proxy'
# …and when it is decommissioned:
grokfleet lease release "$id"
```

A run that may exceed 24 hours MUST use `--kind service`. An ephemeral lease
cannot be renewed past its 24-hour lifetime cap, and `--ttl 24h` is a valid but
unrenewable lease — that is the design, not a bug.

### `--via`, and the laptop caveat

`grokfleet ssh` reaches a box two ways. `--via tunnel` uses the VPS reverse
tunnel with the engine's own key and `known_hosts`; `--via tailnet` uses the
password form over the tailnet. The default is `tunnel` when the box-access
identity file is readable and `tailnet` otherwise.

A laptop whose `$FLEET_ETC` holds a synced copy of that identity file therefore
picks `tunnel` and refuses rc 6, because nothing listens on its loopback. Pass
`--via tailnet` there.

### Rolling back to 5.10.0

Schema v3 is additive and `min_reader` stays 1, so a 5.10.0 binary opens a v3
file and keeps working. **It does not honour leases**: its tick has no lease layer
at all, so it will push config and roll boxup onto a leased box. That is the
documented cost of the rollback. Reinstalling 5.11.0 resumes deferral from the
same rows — nothing is lost, only ignored while the older binary runs.

## Jobs — the brain side (grokfleet 5.12.0)

`boxup` 5.5.x has carried the job RUNNER since 2026-09-03; this is the half that
drives it. Blueprint `grokfleet-jobs.md` (design PASS r11).

**The box is authoritative.** The brain never decides what a job is doing — it
asks `boxup job status <id>`, which answers with one `key=value` line, and writes
the answer down. Every failure mode follows from that: a poll that times out, a
tick that runs out of budget, a VPS that reboots mid-job all leave the job
running on the box under the box's OWN wall-clock cap, and the next poll catches
up. That is also why the cap is box-side (J2) and why a rollback to 5.11.x is
survivable: the old binary neither polls nor stops jobs, but the box still ends
them.

### Schema v4 (`jobs`), additive, `min_reader` stays 1

Terminal states are `done` (rc 0), `failed`, `timeout` (the cap, `run` only),
`stopped`, `lost` and `crashloop`. The box's vocabulary is NOT the brain's:
`lost:died` and `lost:image-swap` are one state (`lost`) plus a `lost_reason`,
because the difference matters to a person reading an alert, not to the state
machine. A box state the brain does not recognise is also `lost`, carrying the
raw string — guessing `running` would poll forever against a box saying something
we do not understand, and guessing `failed` would invent an rc.

The log needs FOUR numbers, not one, and collapsing any two of them loses the
ability to say how much output went missing:

| column | meaning |
|---|---|
| `log_bytes` | the size the box last reported for the CURRENT generation |
| `log_offset` | how far into the current generation this brain has mirrored |
| `mirrored` | cumulative bytes mirrored across ALL generations (`M`) |
| `lost_reported` | cumulative bytes already NAMED as lost (`L`) |

`owned_lease` is its own column for a reason: only a lease the JOB acquired is
released when the job ends. A caller-supplied lease belongs to the caller and
outlives the job (J3), and inferring ownership from the holder — the obvious
shortcut, since they are usually the same — releases a box out from under
whatever the caller does next.

### The poll pass (`reconcile/job-tick.ts`)

Runs after the lease tick, under a cumulative `JOB_POLL_BUDGET_S = 60` per tick,
checked BEFORE each ssh (checking after has already spent the time it was meant
to protect). The due set is every open job ordered **never-polled first**, so a
new job cannot starve behind a long-running one. At least one job is always
polled, so the pass cannot stall. A deferred job loses nothing: the box record is
authoritative and a waiting CLI uses `?refresh=1`.

**Pollable comes from the TUNNEL, not from the `observed` label.** The two
disagree in both directions: `api_unknown` shadows a perfectly reachable box
whenever the Tailscale API is down (which has nothing to do with the tunnel), and
`unhealthy` covers both a failing `boxup check` — reachable, poll it — and a dead
tunnel — unreachable, do not spend 20 s learning that again. Only a host-key
mismatch overrides an up tunnel.

A job on an ASLEEP box is skipped entirely and its `last_poll_at` deliberately
does not move: the box is suspended, the process is intact, and it resumes with
the box. Frozen is not lost. A job on a box that is GONE is closed as
`lost:box-gone` without an ssh, because nothing will ever answer for it again.

**Truncation is detected from the box's `truncations` COUNTER, never from sizes**
(J6/r6-B1). A size comparison looks equivalent and is not: a job writing fast
enough can have its new generation already longer than our old offset by the time
we look, and we would splice a stale byte range into the middle of the mirror
with nothing to show it happened. On a rise, the marker line reports the
PER-EVENT increment `(truncated_total − M) − L` — both terms grow between polls,
so it is the difference of two running totals, not of one of them.

No transaction spans an ssh (state-store D5): every poll is one `UPDATE … WHERE
job_id = ?` issued after the call returned.

### API (J7)

```
POST   /v1/jobs                 admin     start (acquires a lease unless given one)
GET    /v1/jobs?state=&box=     readonly  list
GET    /v1/jobs/:id[?refresh=1] readonly  one row; refresh polls the box inline
GET    /v1/jobs/:id/log?offset= readonly  RAW BYTES, not JSON
POST   /v1/jobs/:id/stop        admin     TERM then KILL, idempotent
```

**The row is inserted BEFORE the box is asked to start anything**, in `starting`.
If the ssh then fails, or the VPS dies between the two, we are left with a row
and no process — which the next poll resolves from the box's own "no record"
answer. The other order can leave a process running on a box with nothing in the
store that knows it exists, and nothing would ever stop it. A row without a
process is recoverable; a process without a row is not.

The box's **rc 75** is its atomic-slot refusal and renders as 409 `box_busy`, not
500: the fleet is fine, the box is busy. It can happen even after the brain's own
one-job-per-box check, because the box's slot is the real authority — which is
why that check is a plain read and not a unique index (a box accumulates terminal
rows for its whole life, and SQLite has no partial index over a state SET that
stays correct as rows move between states).

The **reconcile registry moved to `GET /v1/reconcile/:id`**. Nothing consumed the
old `/v1/jobs/:id` (the TUI only reads the id back from the reconcile POST).

Eligibility gains ONE reason, `boxup lacks job runner`, after an explicit
`boxup_version` requirement — a caller who asked about a version hears about
that, not about a runner they never mentioned. It only fires during the rollout
window.

Eligibility also knows about a held job slot: a box whose latest snapshot report
carries `job_state=running` is refused for job placement (`job run`/`job start`
with no supplied lease) and for a plain `lease acquire` that opts in with
`require.job_runner: true`. Reason is `job slot held by <id>` when the report
carries the id, else `job slot held`. Plain `lease acquire` is **not** refused
by default — builds, tests and interactive ssh never touch the job slot. A box
that has not been status-seen (no report) is treated as unknown and the arm
does not fire.

### CLI (J8)

`grokfleet job run|start|ls|show|log|stop|wait`. Talks only to the admin API,
never to a box or the store, so one code path serves the laptop and the VPS.

* `job run` passes the remote rc through, 0–254, whenever a command RAN;
* **255 = nothing ever ran** (no eligible box, the box refused, the API was
  unreachable) — the one code a remote command cannot produce. Tell it from a
  transport 255 by the ABSENCE of `job_id` in the `--json` envelope;
* 124 = the box's cap fired; 130 = the CLI was interrupted, which SENDS `stop`
  and waits for the terminal state rather than leaving the box running a job
  nobody is watching.

A `job_id` is 22 base64url characters and can begin with `-`, so put `--` first:
`grokfleet job show -- -Ab3…`.

### Not in 5.12.0

**J12, the TUI jobs view — SHIPPED in 5.14.0.** The fleet table gained a `JOB`
column (`run 12m` / `svc 2d3h` / `-`), a zero-suppressed `▶ <n> jobs` header
counter, and a read-only fleet-wide jobs list on the `B` key (`GET /v1/jobs`,
scroll-only). The `job` field was already on `GET /v1/fleet` and
`GET /v1/boxes/:name`, attached at serve time from ONE query per request like
`lease`, so 5.14.0 was rendering only. The list became ACTIONABLE in 5.14.1: a
row cursor (`j`/`k`, the first view with one), `Enter` for that job's log tail
(the last 64 KiB, `r` re-tails it, `Esc`/`q` returns to the list with the row
still selected), and `s` to stop the selected job behind a typed 6-character
confirm. Readonly tokens can open the list and the logs but not stop — `s`
answers `admin token required for that action`. The `J` key stays journal; the
jobs list is `B`.

Two 5.14.0 width rules the column forced, recorded because a later reader will
re-derive them: the JOB column is 9 wide and is OMITTED (never clipped) below
110 columns — a 9-wide cell takes the row past `tableWidth({cols:100})` and
`layout.ts` would clip EXPIRY away — and COND, which the 5.13.0 row already
degraded to an unreadable stub at 100 columns, is now OMITTED below 8 surviving
columns rather than shown as a stub (present and clipped between 124 and 136).

### `[jobs] retain_days` — brain-side job retention (5.14.0)

Before 5.14.0 a box accumulated terminal job rows AND their mirrored log files
(`$FLEET_STATE/jobs/<job_id>.log`) on the VPS for its whole life — no
`DELETE FROM jobs` existed; only boxes pruned their own records (7 d / 20 rows).
5.14.0 adds `[jobs] retain_days` to `config.toml`, default **30**, and prunes
TERMINAL rows and their log files older than that once per tick, next to the
92-day audit and snapshot prunes. `retain_days = 0` DISABLES pruning entirely.
An invalid value FALLS BACK to 30 with no error (the house rule). The prune
removes the log file BEFORE the row so a crash between the two leaves a row with
no log (recoverable) rather than a file with no row (unrecoverable); it is
guarded so a pre-v4 store ticks without touching it, and non-terminal rows are
never touched. It is a store-only pass — no schema change, `KNOWN_SCHEMA` stays
5.

**Jobs before leases (5.16.1).** Released leases are pruned after 30 days, AFTER
the job pass, and a lease any `jobs` row still names is kept until that row goes.
Before 5.16.1 leases went first and unconditionally; `jobs.lease_id` references
`leases`, so one 30-day-old job made the tick die with `FOREIGN KEY constraint
failed`, every tick, before any reconcile work. With `retain_days = 0` the
leases of retained jobs are therefore kept forever too.

## Audit fixes (grokfleet 5.12.1)

Seven findings from the fleet audit of 2026-09-06. None changes the tick's
decision model; two change what the brain BELIEVES, and one changes a wire shape.

**A1 — a re-imaged box loses its recorded key.** `grok-box-011` was re-imaged on
2026-09-06 and became unrecoverable without a human. Enrol never touched
`box_keys`, so the row from 2026-08-30 survived the re-image, `mintWindowValid`
read its 90-day expiry and answered "already seeded this window", and the tick
skipped the mint 288 times a day while the box had no `secrets/ts-authkey` at
all. The AUTHKEY column showed the dead key's expiry throughout.

The fix has two independent halves, and both are needed:

- A box's tunnel keypair is generated once, on the box, by boxup's first run.
  The only way it changes is a re-image — which also destroys the authkey. So
  `beginEnrol` now treats a pubkey that differs from the recorded one as proof
  the box is new: `rebindIfNewKeypair` DELETES the `box_keys` row and re-dates
  `boxes.enrolled_at` to now, both in ONE transaction, and then re-exports so
  `<box>.expires` and `keys/<idx>.json` go with it. The delete is inline rather
  than a call to `forgetKey` precisely so it commits together with the re-dating:
  a row dropped without the new binding time, or a binding time without the drop,
  is a half-applied re-image. `forgetKey` is the OPERATOR path instead — see
  `grokfleet state forget-key` below. This covers the manual `grokfleet enroll`
  and the zero-touch adopt/repair path together, because both run
  `cmdEnrollResult`.
- `boxes.enrolled_at` now means "when the CURRENT binding was established", not
  "first ever enrolled", and `mintWindowValid` requires the key's `minted_at` to
  be at or after it. An expiry date says when a key stops being valid; it says
  nothing about whether the key is still ON the box. The clause is skipped when
  either instant is unknown — a legacy-imported row has a NULL `enrolled_at` on
  purpose, and a whole imported fleet must not re-mint on the first tick after an
  upgrade.

**A1 is PREVENTION, not remediation — and the r2 additions.** The r1 empirical
gate established the boundary precisely, on the production VPS, and it is worth
stating because it is easy to misread what A1 buys. The engine emits `mint` only
for a box the tailnet reports GONE (`reconcile/decide.ts:51`, row a), so
`mintWindowValid` is consulted only for an OFFLINE box. `grok-box-011` is online.
No tick asks the guard, so no tick repairs it; what A1 guarantees is that the
NEXT time a box with a stale key drops off the tailnet, the tick mints instead of
skipping. The gate proved the decision flips on 011's real numbers — `minted
1788072474 < bound 1788673516` ⇒ `mintWindowValid = false` on the branch, `true`
with the clause removed.

Two things follow from that, and 5.12.1 carries both:

- **The AUTHKEY column prints `stale`, not a date.** `grokfleet fleet-status` and
  `grokfleet status` both asked `<box>.expires` and printed whatever they found,
  so 011 read `2026-11-28` for a key that was not on the box. The column now asks
  the SAME predicate the engine does — `keyStale()` in `fleet/src/keystale.ts`,
  which `mintWindowValid` also calls — so the table and the tick cannot disagree
  about whether a key counts. A column that reports a date the engine would
  refuse is worse than a blank one, because it reads as reassurance. The JSON
  view keeps the recorded date and adds `keyStale: true` beside it. When the
  store is unavailable both surfaces fall back to the pre-r2 rendering rather
  than failing: this is a read-only path (F7.2).

- **`grokfleet state forget-key <box> [--force]`** is the operator repair for a
  box the tick cannot fix. A1's automatic forget needs a CHANGED pubkey; a box
  re-enrolled before 5.12.1 shipped already has its new pubkey recorded, so the
  signal is spent and only a human can clear the row. The command drops the
  `box_keys` row and its audit entry in one transaction, re-exports so
  `<box>.expires` goes too, and logs
  `state: forgot key <id> for <box> (minted <iso> < bound <iso>)`. It REFUSES a
  key that is not stale (rc 1) unless `--force`, and the refusal names both
  instants so an operator can see what the verdict rests on. VPS-only with rc 6
  elsewhere, inherited from the `state` command's existing guard. This is the one
  caller of `forgetKey()` on both state implementations; if the command goes
  away, so should the method.

**A4's `release-check` is itself tested (r2).** The r1 gate planted three mutants
in `fleet/scripts/release-check.sh` — always exit 0, stub the brain comparison to
`if true`, gut the F1-tripwire loop — and all three SURVIVED the full suite,
because nothing exercised the script's failure behaviour. A version gate that
nothing gates is the regression it was written to prevent.
`tests/test-release-check.sh` now copies the repo to a scratch directory, bumps
each of the six literals ONE AT A TIME, and asserts rc 1 with the offending file
named; two further cases bump a whole set together and assert it still passes,
pinning the design decision that the brain and box sets version independently.

**A2 — the API column read `offline` for every box, forever.** `tailscale.ts`
keyed on `d.online`, a field the Tailscale v2 devices endpoint has never returned
(tailscale/tailscale#7004 is still an open feature request; `online` exists only
in `tailscale status --json`). `reconcile/inputs.ts` had already been corrected
to `connectedToControl` in D12/r14; the read-only surface had not, so `grokfleet
status` and `fleet-status` disagreed with the engine about which boxes were up.
Both halves now use `connectedToControl`, with `online` still honoured should the
API ever grow it. The recorded fixture was re-shaped to what the endpoint really
returns, including a connected device with NO `lastSeen` (the API omits it for
connected devices, tailscale/tailscale#17504).

**A3 — the tick's in-sync log spam.** `config: <box> in sync` fired once per box
per tick: eleven boxes across 288 ticks is 3168 journal lines a day that say
nothing happened, burying the drift and failure lines the journal is read for.
The pass now collects the quiet boxes and prints ONE line,
`config: in sync grok-box-002,grok-box-004,… (n)`, immediately before
`config: pass done`. Every drift, push, skip, deferred and unreachable line is
unchanged, and so is an in-sync line that carries an annotation
(`[IGNORED locally: …]`, `[enabled UNKNOWN: …]`, `[inert: …]`) — those are
warnings wearing an in-sync line's clothes and they keep their own line. A
standalone `pushManaged` outside a pass still logs per box.

**A4 — `make release-check`.** The repo carries SIX copies of two version
numbers in five file formats, and nothing compared more than two of them. The new
target asserts each SET is internally consistent, and prints the whole set when
one member is behind:

- brain: `PKG_VERSION` (`fleet/src/cli.ts`), `version` (`fleet/package.json`),
  `GROKFLEET_RELEASE` (`vps/install-vps.sh`);
- box: `BOXUP_VERSION` (`boxup`), `VERSION`, the F1 tripwire literals in
  `tests/test-iter3-fixes.sh`.

The two sets version SEPARATELY and deliberately, so it must never assert them
equal. `make test` and `make ts-verify` both depend on it, and CI calls it in
place of the ad-hoc VERSION/BOXUP_VERSION comparison it used to inline.
`GROKFLEET_SHA256` is NOT checked: it is the identity of published bytes and
`make ts-release-build` rewrites it at release time, so on a branch that has
bumped the tag it correctly still names the previous release's digest.

**A5 — `fleet-status` probes in parallel.** Eleven boxes were probed serially at
up to two 20 s ssh timeouts each, which is minutes in front of a blank terminal
when a couple are unreachable. Four at a time now, through the same order-
preserving `mapLimit` the inventory uses (lifted into `fleet/src/maplimit.ts` so
both can reach it). The rows stay in reconcile-target order — that is box-index
order, and a sort by NAME would put `grok-box-011` ahead of `grok-box-8`.

**A6 — `StartLimitIntervalSec` in the API unit.** It was in `[Service]`; systemd
has parsed the start rate-limit pair out of `[Unit]` since v229, so it was
ignored with an "Unknown key name" warning on every start and the unlimited-
restart intent it was written for was never in force. That intent matters: the
API refuses to start until the tailnet IPv4 resolves, so a slow tailscaled means
several restarts at boot and a rate limit would park the unit in `failed`.

**A8 — `[keepawake]` joins the managed subset.** The keep-awake experiment was
abandoned, and the fleet-wide off switch is `[keepawake] interval_min = 0` in
`$FLEET_ETC/fleet.toml`. D4 refused that table, and a D4 refusal is rc 4 for
every box, so the line meant to disable one feature would have stopped config
pushes fleet-wide. The table is now allowed with a CLOSED key set — see "The
managed subset" above for why that one table is not forward-compatible.
`keepawake.interval_min` also joins `KNOWN_KEYS` in the renderer, or every pass
on the abandoned fleet would log a forward-compat notice for it every tick.

**A7 — `/v1/jobs` timestamps (WIRE CHANGE).** `created_at`, `started_at`,
`ended_at` and the per-box `job.started_at` on `GET /v1/fleet` and
`GET /v1/boxes/:name` emitted milliseconds (`…T10:11:12.000Z`) while every other
timestamp in the same bodies is second-precision. The store holds epoch SECONDS,
so those three digits were fabricated. They are now `isoSec` like everything
else. A client that parsed both shapes with one format string no longer needs to
special-case `/v1/jobs`; one that matched the millisecond form exactly must be
updated.

## Alert dedup (grokfleet 5.11.3)

The incident alerts are **level** signals, not edges. `incoherent-both-dead` and
`reachable-cannot-converge` name a condition that persists until a person acts on
it, and the tick evaluates it every 5 minutes — so before 5.11.3 one unresolved
incident sent **288 identical messages a day**, for as many days as it lasted.
grok-box-009 half-dead over 2026-09-02 is the worked example.

`ReconcileStateApi` now carries the two calls the `alerts` table was created for
in schema v1 (which shipped deliberately with no writer, "so the alert-dedup
blueprint has a table to stand on"):

- `alertDue(box, kind, renotifySecs, now?)` — `true` means SEND, and recording
  the send is part of the call. First occurrence fires; a repeat is suppressed
  until `renotifySecs` (`INCIDENT_RENOTIFY_SECS` = 86400, the cadence the
  `asleep` digest already uses) have passed. The throttle is STATE, not process
  memory: the tick is a fresh process every 5 minutes.
- `alertClear(box, kind)` — the condition went away; the next occurrence fires
  immediately.

`StoreState` implements them on the `alerts` table. `ReconcileState` (the legacy
file reader) implements them as `<box>.alert-<kind>` holding
`<first_seen> <last_sent>`, the same shape as `.asleep`. Those files have **no
bash counterpart** — bash never deduped — so the D2 byte-parity set is untouched
and a bash reader ignores them.

Three properties worth keeping when this is edited:

1. **The counter is not throttled, only the send.** `bumpIncoherent` still runs
   every tick, so the daily digest reports "for 289 consecutive runs" instead of
   repeating the `2` the first message carried.
2. **The re-arm runs on `noop` ticks.** It sits with the row-e marker hygiene
   ABOVE the action loop, because a recovered box's verdict is `noop` and the
   loop `continue`s past those. Putting it in the loop reproduces the 5.11.2
   asleep-marker leak exactly: the window would outlive the incident and a box
   that recovered and broke again would be silent for a day.
3. **Both lookups fail OPEN.** An unknown box or an unreadable throttle row
   SENDS. A dedup layer that cannot find its state must page twice, never go
   quiet. (`StoreState.alertDue` used to return `false` for an unknown box.)

`INCIDENT_KINDS` must stay exhaustive over `decide.ts`'s `alert-incident:*`
tokens — a kind missing from it still dedups but never re-arms, which is the
quiet failure. `test/reconcile-alerts.test.ts` greps decide.ts for the token list
and asserts it.

**S1, 5.15.0: per-kind re-arm.** The re-arm loop above used to clear all three
`INCIDENT_KINDS` rows on any tick that did not raise them, with no gate at
all — so a devices-GET failure or a tunnel-down tick, neither of which
*observed* anything, silently re-armed a still-open incident. That produced 17
duplicate pages for grok-box-002/004 over 8 days against the 24h renotify
window, because `incoherent-both-dead` and `reachable-cannot-converge` are
tunnel-derived (their observation is `report !== undefined`, i.e. the tick was
status-seen) while `duplicate-both-online` comes entirely from the Tailscale
device list (its observation is `devs.trim() !== ""`) — two different ticks
can fail to observe two different things. `INCIDENT_OBSERVED_BY`, exported
beside `INCIDENT_KINDS` in `alerts.ts`, maps each kind to `"status"` or
`"devices"`; `run.ts` computes both booleans once and the re-arm loop only
clears a row when the kind's own predicate held this tick. A kind that goes
permanently unobserved keeps a stale row forever, which is bounded and
harmless: `alertDue` fires again on its own once `now - last_sent >=
INCIDENT_RENOTIFY_SECS`, so the worst case is one suppressed page in the 24h
window after a recovery the tick could not see.

**S2′, 5.15.0: repair-failing suppressed under disk-fail.** A box with a
100%-full root paged `condition:disk-fail` AND `condition:repair-failing`
daily — two pages for one fault, because `boxup`'s `check_reason` returns the
disk predicate, `do_ensure_body` cannot converge past it, and
`$RUN_DIR/fail.repair` climbs (already rate-limited on boxup's own
20→60→180→600s backoff ladder; there is no missing cap to add on the brain
side, which is why the original S2 — a `[reconcile]` repair-backoff config
key — was dropped). `alertBoxConditions` now takes no `alertDue`/notify for
`condition:repair-failing` while `condition:disk-fail` is active the same
tick; the short name stays in the returned `conditions` array (the COND
column and the snapshot are unchanged, D3a stays the single source of truth).
The check re-runs every tick, so the tick after disk-fail clears pages
repair-failing normally — suppression is not sticky. No config key, no schema
change, no new alert kind.

## Prior art / reference URLs

(Consolidated; also inline above.)

- ssh reverse tunnel supervision — [systemd persistent tunnel](https://blog.kylemanna.com/linux/ssh-reverse-tunnel-on-linux-with-systemd/), [autossh systemd unit](https://gist.github.com/ntrepid8/0af12c012dd2567c800799d86eb44f90), [supervisord precedent](https://github.com/imbue-ai/mngr/issues/2423)
- sshd `restrict`/`permitlisten` — [sshd(8) AUTHORIZED_KEYS](https://man.openbsd.org/OpenBSD-current/sshd), [bastion hardening](https://blog.vitalvas.com/post/2026/02/04/reverse-ssh-tunnels/), [permitlisten Q&A](https://superuser.com/questions/1552105/)
- Tailscale API — [keys create / KeyCapabilities](https://api.tailscale.com/api/v2), [terraform tailnet_key defaults](https://github.com/tailscale/terraform-provider-tailscale/blob/main/docs/resources/tailnet_key.md), [remove a device (DELETE)](https://tailscale.com/docs/features/access-control/device-management/how-to/remove), [auth keys / expiry 1–90d](https://tailscale.com/docs/features/access-control/auth-keys), [OAuth clients](https://tailscale.com/kb/1215/oauth-clients), [ACL tags](https://tailscale.com/kb/1068/acl-tags) · Tailscale SSH is OFF fleet-wide (`--ssh=false`, DESIGN.md) — enrollment/first-contact use OpenSSH over the tailnet, not [TS-SSH](https://tailscale.com/kb/1193/tailscale-ssh)
- [systemd.timer(5)](https://www.freedesktop.org/software/systemd/man/systemd.timer.html) · [Telegram Bot API](https://core.telegram.org/bots/api#sendmessage)
