import crypto from "node:crypto";
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkCompatibility, readReleaseManifestAt, releaseIdentity } from "../runtime/manifest.js";
import { inspectDataRoot } from "../services/data-root.js";
import { createMetadataBackup, currentRelease, mountPath, restoreMetadataBackup, stopService } from "./backup.js";
import { CliError, EXIT } from "./errors.js";
import { installationLabeledImages, removeImagesIfUnused } from "./images.js";
import { activateSymlink, assertActivationStopped, installerMinimumFreeBytes, reusableRelease, stageRelease } from "./install.js";
import { prepareService, startAndVerify } from "./lifecycle.js";
import { withLock } from "./lock.js";
import { interruptedTransitionHint, markTransitionRecoveryHandled, readReceipts, receiptName, reconcileInterruptedTransition, transitionDirectory, writeJsonAtomic } from "./receipts.js";
import { activeWork, healthProblems, serviceStatus } from "./service.js";
import { nonInteractiveGitEnv } from "./system.js";
import { ensureInstallationId, readInstallationId } from "./installation.js";
import { unitName } from "./unit.js";
import { configuredRoot } from "./root.js";
import { readConfig, writeConfigAtomic } from "./config.js";

const COMMIT = /^[0-9a-f]{40}$/;
const UPDATE_SCHEMA = "storybench.update/1";
const ROLLBACK_SCHEMA = "storybench.rollback/1";

function firstLine(value) { return String(value || "").trim().split("\n")[0]; }
function releaseRecord(release) {
  return release ? { commit: release.identity.commit, manifestId: release.identity.manifestId,
    images: { app: release.identity.images.app, worker: release.identity.images.worker } } : null;
}
function step(adapters, name) { return adapters.injectFailure?.(name); }
function attemptFile(context, date = new Date()) { return path.join(transitionDirectory(context.xdg), receiptName(date)); }
function saveAttempt(file, receipt, adapters) { writeJsonAtomic(file, receipt, { beforeRename: adapters.beforeReceiptRename }); }

function validateOrigin(remote, ref) {
  if (typeof remote !== "string" || !remote || typeof ref !== "string" || !ref || /[\0\r\n]/.test(`${remote}${ref}`))
    throw new CliError("The active release does not record a usable update origin/ref");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) {
    let parsed;
    try { parsed = new URL(remote); } catch { throw new CliError("The recorded update origin is not a valid URL"); }
    if (parsed.username || parsed.password || parsed.search || parsed.hash)
      throw new CliError("The recorded update origin contains embedded credentials or parameters", { hint: "Use the host Git credential helper or SSH configuration; credentials are never stored by Storybench." });
  }
  if (ref.startsWith("-") || ref.length > 1024) throw new CliError("The recorded update ref is not safe");
  return { remote, ref };
}

function remoteRef(ref) {
  if (COMMIT.test(ref)) return null;
  if (ref.startsWith("refs/heads/") || ref.startsWith("refs/tags/")) return ref;
  if (/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) && !ref.includes("..") && !ref.endsWith("/")) return `refs/heads/${ref}`;
  throw new CliError("The recorded update ref is not a supported branch, tag or exact commit");
}

async function git(context, args, label) {
  const result = await context.runCommand("git", ["--git-dir", context.xdg.mirror, ...args], {
    timeoutMs: 120_000, env: nonInteractiveGitEnv(context.env),
  });
  if (result.code !== 0) throw new CliError(`${label} failed`, { hint: "Check network access and the host's Git credential helper, then retry." });
  return result.stdout.trim();
}

export async function fetchAvailable(context, release, adapters = context.recoveryAdapters ?? {}) {
  if (adapters.fetchAvailable) return adapters.fetchAvailable({ context, release });
  const { remote, ref } = validateOrigin(release.manifest.source.remote, release.manifest.source.ref);
  if (!existsSync(context.xdg.mirror)) throw new CliError("The app-owned source mirror is missing", { hint: "Re-run the installer from a clean private clone." });
  const configured = await git(context, ["remote", "get-url", "origin"], "Reading the update origin");
  if (configured !== remote) throw new CliError("The app-owned mirror origin differs from the active release's recorded origin", { hint: "Re-run the installer from a trusted clean clone to repair the installation." });
  const sourceRef = remoteRef(ref);
  if (!sourceRef) return { local: release.identity.commit, current: release.identity.commit, available: release.identity.commit, ref };
  let local = null;
  const before = await context.runCommand("git", ["--git-dir", context.xdg.mirror, "rev-parse", "--verify", `${sourceRef}^{commit}`], {
    timeoutMs: 30_000, env: nonInteractiveGitEnv(context.env),
  });
  if (before.code === 0 && COMMIT.test(before.stdout.trim())) local = before.stdout.trim();
  await git(context, ["fetch", "--no-tags", "--prune", "origin", `+${sourceRef}:refs/storybench/update-candidate`], "Fetching update metadata");
  const available = await git(context, ["rev-parse", "--verify", "refs/storybench/update-candidate^{commit}"], "Resolving the fetched update");
  if (!COMMIT.test(available)) throw new CliError("The fetched update did not resolve to an exact commit");
  return { local: local ?? "(not cached)", current: release.identity.commit, available, ref };
}

async function verifyStaged(context, staged, adapters) {
  if (adapters.verifyRelease) return adapters.verifyRelease(staged);
  if (staged.manifest.source.commit !== path.basename(staged.release)) throw new CliError("The staged release directory and manifest commit differ");
  for (const role of ["app", "worker"]) {
    const id = staged.manifest.images?.[role]?.id;
    const result = await context.runCommand("docker", ["image", "inspect", id, "--format", "{{.Id}}"], { timeoutMs: 30_000 });
    if (result.code !== 0 || result.stdout.trim() !== id) throw new CliError(`The staged ${role} image is missing or has the wrong immutable identity`);
  }
}

export async function verifyIsolated(context, config, release, adapters = {}) {
  if (adapters.verifyIsolated) return adapters.verifyIsolated({ context, config, release });
  const name = `storybench-${config.installId}-verify-${crypto.randomUUID().slice(0, 12)}`;
  const identity = JSON.stringify(release.identity);
  const run = await context.runCommand("docker", ["run", "--detach", "--name", name,
    "--label", `io.storybench.install=${config.installId}`, "--label", "io.storybench.role=verify",
    "--network", "none", "--user", "0:0", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--mount", `type=bind,source=${mountPath(config.dataRoot, "The data root")},target=/storybench/data`, "--env", `STORYBENCH_RELEASE=${identity}`,
    release.identity.images.app, "node", "src/server.js", "--data-root", "/storybench/data", "--port", "4173"], { timeoutMs: 60_000 });
  if (run.code !== 0) throw new CliError(`The isolated release container could not start: ${firstLine(run.stderr) || `exit ${run.code}`}`);
  const id = run.stdout.trim() || name;
  const deadline = Date.now() + context.healthTimeoutMs;
  let health = null;
  try {
    while (Date.now() < deadline) {
      const probe = await context.runCommand("docker", ["exec", id, "node", "-e",
        "fetch('http://127.0.0.1:4173/api/health').then(async r=>{if(!r.ok)process.exit(2);console.log(JSON.stringify(await r.json()))}).catch(()=>process.exit(3))"], { timeoutMs: 5000 });
      if (probe.code === 0) { try { health = JSON.parse(probe.stdout); } catch { /* retry */ } }
      if (health?.ready) break;
      await new Promise((resolve) => setTimeout(resolve, context.pollMs ?? 500));
    }
    if (!health?.ready) throw new CliError("The staged release did not become healthy in its isolated verification container");
    const problems = healthProblems(health, { identity: release.identity, dataRootId: config.dataRootId });
    if (problems.length) throw new CliError(`The isolated release is not exact: ${problems.join("; ")}`);
    return health;
  } finally {
    await context.runCommand("docker", ["stop", "--time", "30", id], { timeoutMs: 60_000 }).catch(() => null);
    await context.runCommand("docker", ["rm", "--force", id], { timeoutMs: 30_000 }).catch(() => null);
  }
}

function databaseIdentity(dataRoot) {
  let db;
  try { db = new DatabaseSync(path.join(dataRoot, "storybench.sqlite"), { readOnly: true }); }
  catch { return null; }
  try { return db.prepare("SELECT id FROM data_root WHERE singleton=1").get()?.id ?? null; }
  catch { return null; }
  finally { db.close(); }
}

export async function verifyActivation(context, config, release, wasRunning, adapters = {}) {
  if (adapters.verifyActivation) return adapters.verifyActivation({ context, config, release, wasRunning });
  let health;
  if (wasRunning) {
    const prepared = await prepareService(context, config, { releaseRoot: release.root, manifestPath: release.file });
    health = (await startAndVerify(context, config, prepared)).health;
  } else health = await verifyIsolated(context, config, release, adapters);
  const root = inspectDataRoot(config.dataRoot);
  if (!Number.isInteger(root.schemaVersion) || health.schema?.current !== root.schemaVersion)
    throw new CliError("Release health and the on-disk database schema do not match");
  const identity = databaseIdentity(config.dataRoot);
  if (!identity || identity !== config.dataRootId || health.database?.id !== identity)
    throw new CliError("The activated release opened a different database identity");
  return health;
}

async function restorePrior(context, config, prior, backup, wasRunning, adapters) {
  const unit = unitName(context.env);
  const state = await context.system.unitState(unit);
  if (["active", "activating", "reloading", "deactivating", "failed"].includes(state.active)) await stopService(context, unit);
  else if (state.active !== "inactive") throw new CliError(`Cannot safely restore metadata while ${unit} is ${state.active}`);
  activateSymlink(context.xdg.current, prior.root);
  await prepareService(context, config, { releaseRoot: prior.root, manifestPath: prior.file });
  if (backup) await restoreMetadataBackup(context, backup, prior, adapters);
  if (wasRunning) await startAndVerify(context, config, await prepareService(context, config, { releaseRoot: prior.root, manifestPath: prior.file }));
}

function databaseSchema(config) {
  const info = inspectDataRoot(config.dataRoot);
  if (!Number.isInteger(info.schemaVersion)) throw new CliError(`Cannot read the configured database schema (${info.state})`);
  return info.schemaVersion;
}

async function releaseAt(directory) {
  const file = path.join(directory, "manifest.json");
  const found = await readReleaseManifestAt(directory);
  return found.ok ? { root: directory, file, manifest: found.manifest, identity: found.identity } : null;
}

function previousTransition(context, currentCommit) {
  const transitions = readReceipts(transitionDirectory(context.xdg)).map(({ file, value }) => ({ file, ...value }))
    .filter((value) => [UPDATE_SCHEMA, ROLLBACK_SCHEMA].includes(value.schema) && value.outcome === "success")
    .sort((a, b) => Date.parse(b.completedAt || b.attemptedAt) - Date.parse(a.completedAt || a.attemptedAt));
  return transitions.find((value) => value.to?.commit === currentCommit && value.from?.commit && value.from.commit !== currentCommit);
}

export async function selectPreviousRelease(context, currentCommit, schemaVersion) {
  const transition = previousTransition(context, currentCommit);
  if (!transition) return null;
  const commit = transition.from.commit;
  const release = await releaseAt(path.join(context.xdg.releases, commit));
  if (!release) return null;
  return { commit, boundary: transition.backup?.path ?? null, transition, release,
    compatibility: checkCompatibility(release.manifest, { schemaVersion }) };
}

// Called under the lifecycle lock. Protect exactly the pair rollback would use,
// even after a no-op update or a same-commit rebuild.
export async function retainReleases(context, currentCommit, { currentOnly = false, dryRun = false } = {}) {
  const { xdg, runCommand, env } = context;
  const previous = currentOnly ? null : previousTransition(context, currentCommit)?.from.commit;
  const keep = new Set([currentCommit, previous]);
  const configured = readConfig(xdg.configFile)?.installId;
  const installed = readInstallationId(xdg);
  if (configured && installed && configured !== installed)
    throw new CliError("The installed Storybench identity does not match its configuration");
  const installId = installed ?? configured;
  if (!lstatSync(xdg.releases).isDirectory()) throw new CliError("Refusing a linked release store");
  const retained = new Set(), obsolete = [];
  let foundCurrent = false;
  for (const entry of readdirSync(xdg.releases, { withFileTypes: true })) {
    if (!COMMIT.test(entry.name)) continue;
    const directory = path.join(xdg.releases, entry.name);
    const release = entry.isDirectory() ? await releaseAt(directory) : null;
    // Do not guess which images a damaged or linked release might still reference.
    if (!release || release.identity.commit !== entry.name)
      throw new CliError(`Cannot safely identify release ${entry.name}`);
    if (entry.name === currentCommit) foundCurrent = true;
    if (keep.has(entry.name)) {
      retained.add(release.manifest.images.app.id);
      retained.add(release.manifest.images.worker.id);
    } else obsolete.push(release);
  }
  if (!foundCurrent) throw new CliError("Cannot identify the current release images");
  // Include leftovers from failed builds and earlier attempts that found a busy image.
  const candidates = await installationLabeledImages(runCommand, installId, env, { required: true });
  for (const release of obsolete) {
    candidates.add(release.manifest.images.app.id);
    candidates.add(release.manifest.images.worker.id);
    if (!dryRun) rmSync(release.root, { recursive: true });
  }
  const images = await removeImagesIfUnused(runCommand, candidates, { retained, installId, env, dryRun });
  return { commits: obsolete.map(({ identity }) => identity.commit), images };
}

async function cleanupAfterActivation(context, currentCommit) {
  // A cleanup error must never undo a verified activation or its success receipt.
  try { await retainReleases(context, currentCommit); }
  catch (error) { context.out(`Release cleanup incomplete (${error.message}). Retry with storybench prune.`); }
}

export async function runPrune(context, { options }) {
  return withLock(context.xdg.lockDir, "prune", async () => {
    const pending = readReceipts(transitionDirectory(context.xdg)).find(({ value }) =>
      [UPDATE_SCHEMA, ROLLBACK_SCHEMA].includes(value.schema) &&
      (value.outcome === "in-progress" || (value.outcome === "interrupted" && !value.recoveryHandledAt)));
    if (pending) throw new CliError(interruptedTransitionHint(pending));
    const current = await currentRelease(context);
    const dryRun = options["dry-run"];
    const { commits, images } = await retainReleases(context, current.identity.commit, { dryRun, currentOnly: options["current-only"] });
    context.out(`${dryRun ? "Would remove" : "Removed"} ${commits.length} release(s) and ${images} unused image(s).`);
    for (const commit of commits) context.out(`  ${commit}`);
    return EXIT.OK;
  }, { timeoutMs: context.lockTimeoutMs });
}

function beforeStateFailure(before, force) {
  if (before.problems.length) throw new CliError(`The running service does not match the installed release/data root: ${before.problems.join("; ")}`);
  if (before.unit.active === "unknown" || before.unit.managerUnavailable)
    throw new CliError("The systemd user service state is unavailable; activation was not started");
  if (!before.health && ["active", "activating", "reloading", "deactivating"].includes(before.unit.active) && !force)
    throw new CliError(`Cannot confirm Storybench is idle: the unit is ${before.unit.active} but activity is unavailable`, { hint: "Retry shortly, or use `storybench update --force` only if interrupting active work is acceptable." });
  if (before.health) {
    const work = activeWork(before.health);
    if (work.busy && !force) throw new CliError(`Storybench is busy: ${work.renders} render job(s), ${work.agents} agent turn(s), ${work.jobs} agent job(s), and ${work.deletions} channel deletion(s) are active`, {
      hint: "Wait for them to finish, or run `storybench update --force` to interrupt them. All other safety checks still apply." });
  }
}

function availableKilobytes(stdout) {
  const fields = stdout.trim().split("\n").at(-1)?.trim().split(/\s+/) ?? [];
  return Number(fields[3]);
}

export async function assertUpdateFreeSpace(context, adapters = {}) {
  if (adapters.checkFreeSpace) return adapters.checkFreeSpace({ context });
  const requested = context.env.STORYBENCH_MIN_FREE_KB;
  const minimumKb = requested == null || requested === "" ? Math.ceil(installerMinimumFreeBytes() / 1024) : Number(requested);
  if (!Number.isInteger(minimumKb) || minimumKb <= 0) throw new CliError("STORYBENCH_MIN_FREE_KB must be a positive integer");
  const docker = await context.runCommand("docker", ["info", "--format", "{{.DockerRootDir}}"], { timeoutMs: 30_000, env: context.env });
  if (docker.code !== 0 || !path.isAbsolute(docker.stdout.trim())) throw new CliError("Docker did not report an absolute image-store location for the update free-space check");
  for (const target of new Set([context.xdg.share, docker.stdout.trim()])) {
    const result = await context.runCommand("df", ["-Pk", target], { timeoutMs: 30_000, env: context.env });
    const freeKb = result.code === 0 ? availableKilobytes(result.stdout) : NaN;
    if (!Number.isFinite(freeKb) || freeKb < minimumKb)
      throw new CliError(`Insufficient free space for update staging at ${target}`, { hint: `Free space until at least ${Math.ceil(minimumKb / 1024)} MiB is available, then retry.` });
  }
}

async function recoverInterruptedTransition(context, config, found) {
  if (!found) return;
  let action = "left-stopped";
  if (found.value.serviceWasRunning) {
    const release = await currentRelease(context);
    const unit = unitName(context.env);
    const status = await serviceStatus({ system: context.system, unit, port: config.port, identity: release.identity,
      dataRootId: config.dataRootId, probe: context.probeService });
    if (status.state !== "healthy") {
      if (["active", "activating", "reloading", "deactivating", "failed"].includes(status.unit.active)) await stopService(context, unit);
      await startAndVerify(context, config, await prepareService(context, config, { releaseRoot: release.root, manifestPath: release.file }));
    }
    action = status.state === "healthy" ? "already-running" : "restarted";
    context.out(`Recovered interrupted transition: the previously running service is ${action === "restarted" ? "running again" : "already running"}.`);
  } else context.out("Recovered interrupted transition record; the service remains stopped. Run `storybench up` when ready.");
  markTransitionRecoveryHandled(found, action);
}

export async function runUpdate(context, { options }) {
  const adapters = context.recoveryAdapters ?? {};
  const operation = options.check ? "update --check" : options.force ? "update --force" : "update";
  return withLock(context.xdg.lockDir, operation, async () => {
    const interrupted = reconcileInterruptedTransition(context);
    const prior = await currentRelease(context);
    if (options.check) {
      const available = await fetchAvailable(context, prior, adapters);
      if (interrupted) context.out(interruptedTransitionHint(interrupted));
      context.out(`Update ref: ${available.ref}\nLocal commit: ${available.local}\nCurrent commit: ${available.current}\nAvailable commit: ${available.available}\n${available.available === available.current ? "Storybench is current." : "An update is available."}`);
      return EXIT.OK;
    }
    let config = configuredRoot(context);
    if (!config.installId) {
      config = { ...config, installId: ensureInstallationId(context.xdg) };
      writeConfigAtomic(context.xdg.configFile, config);
    }
    await recoverInterruptedTransition(context, config, interrupted);
    await assertUpdateFreeSpace(context, adapters);
    const unit = unitName(context.env);
    const receipt = { schema: UPDATE_SCHEMA, attemptedAt: new Date().toISOString(), completedAt: null, outcome: "in-progress", failureStep: null,
      pid: process.pid, from: releaseRecord(prior), to: null, backup: null, serviceWasRunning: null };
    const file = attemptFile(context);
    saveAttempt(file, receipt, adapters);
    let failureStep = "fetch", backup = null, downtime = false, wasRunning = false, target = null;
    try {
      step(adapters, "fetch");
      const available = await fetchAvailable(context, prior, adapters);
      receipt.to = { commit: available.available, manifestId: null, images: null };
      saveAttempt(file, receipt, adapters);
      const sameCommit = available.available === prior.identity.commit;
      if (sameCommit && await reusableRelease(prior.root, prior.identity.commit, context.runCommand)) {
        Object.assign(receipt, { outcome: "success", completedAt: new Date().toISOString(), noChange: true }); saveAttempt(file, receipt, adapters);
        await cleanupAfterActivation(context, prior.identity.commit);
        context.out(`Storybench is already current at ${available.available}.`); return EXIT.OK;
      }
      failureStep = "build";
      if (sameCommit) await assertActivationStopped(context, prior.root, prior.root, { replacing: true });
      step(adapters, "build");
      const staged = adapters.stageRelease ? await adapters.stageRelease({ context, commit: available.available, prior })
        : await stageRelease(context, { commit: available.available, remote: prior.manifest.source.remote, ref: prior.manifest.source.ref }, context.installAdapters);
      target = { ...staged, root: staged.release, file: path.join(staged.release, "manifest.json"), identity: releaseIdentity(staged.manifest) };
      receipt.to = releaseRecord(target); saveAttempt(file, receipt, adapters);
      failureStep = "verify"; step(adapters, "verify"); await verifyStaged(context, target, adapters);
      failureStep = "busy-gate";
      const before = await serviceStatus({ system: context.system, unit, port: config.port, identity: prior.identity, dataRootId: config.dataRootId, probe: context.probeService });
      wasRunning = before.unit.active === "active";
      receipt.serviceWasRunning = wasRunning; saveAttempt(file, receipt, adapters);
      beforeStateFailure(before, Boolean(options.force)); step(adapters, "busy-gate");
      failureStep = "stop"; step(adapters, "stop");
      if (wasRunning || ["activating", "reloading", "deactivating", "failed"].includes(before.unit.active)) { downtime = true; await stopService(context, unit); }
      failureStep = "backup"; step(adapters, "backup");
      backup = await createMetadataBackup(context, config, prior, { reason: `pre-update:${prior.identity.commit}->${target.identity.commit}`, adapters });
      receipt.backup = { path: backup.directory, receipt: backup.receiptFile, schema: backup.receipt.database.schema }; saveAttempt(file, receipt, adapters);
      failureStep = "switch"; step(adapters, "switch");
      await assertActivationStopped(context, prior.root, target.root);
      activateSymlink(context.xdg.current, target.root); downtime = true;
      await prepareService(context, config, { releaseRoot: target.root, manifestPath: target.file });
      failureStep = "health"; step(adapters, "health");
      const health = await verifyActivation(context, config, target, wasRunning, adapters);
      Object.assign(receipt, { outcome: "success", completedAt: new Date().toISOString(), database: { identity: health.database.id, schema: health.schema.current } });
      saveAttempt(file, receipt, adapters);
      await cleanupAfterActivation(context, target.identity.commit);
      context.out(`Updated Storybench ${prior.identity.commit} -> ${target.identity.commit}.\nRelease: ${target.identity.manifestId}\nImages: app ${target.identity.images.app}, worker ${target.identity.images.worker}\nMetadata backup: ${backup.directory}\nService: ${wasRunning ? "running and healthy" : "verified in an isolated container and left stopped"}.`);
      return EXIT.OK;
    } catch (error) {
      let recoveryFailed = null;
      if (downtime || backup) {
        try { await restorePrior(context, config, prior, backup, wasRunning, adapters); }
        catch (recoveryError) { recoveryFailed = recoveryError; }
      }
      Object.assign(receipt, { outcome: recoveryFailed ? "recovery-failed" : failureStep === "busy-gate" ? "refused" : "failed",
        completedAt: new Date().toISOString(), failureStep, recovery: { priorRestored: !recoveryFailed && (downtime || backup), errorStep: recoveryFailed ? "restore-prior" : null } });
      try { saveAttempt(file, receipt, adapters); } catch { /* preserve the original failure */ }
      if (recoveryFailed) error.message += `; automatic recovery also failed: ${recoveryFailed.message}. Backup: ${backup?.directory ?? "not created"}`;
      else if (backup) error.message += `; the prior release and metadata backup were restored (${backup.directory})`;
      throw error;
    }
  }, { timeoutMs: context.lockTimeoutMs });
}

export async function runRollback(context) {
  const adapters = context.recoveryAdapters ?? {};
  return withLock(context.xdg.lockDir, "rollback", async () => {
    const interrupted = reconcileInterruptedTransition(context);
    let config = configuredRoot(context);
    if (!config.installId) {
      config = { ...config, installId: ensureInstallationId(context.xdg) };
      writeConfigAtomic(context.xdg.configFile, config);
    }
    await recoverInterruptedTransition(context, config, interrupted);
    const prior = await currentRelease(context);
    const schemaVersion = databaseSchema(config);
    const selected = await selectPreviousRelease(context, prior.identity.commit, schemaVersion);
    const receipt = { schema: ROLLBACK_SCHEMA, attemptedAt: new Date().toISOString(), completedAt: null, outcome: "in-progress", failureStep: null,
      pid: process.pid, from: releaseRecord(prior), to: selected ? releaseRecord(selected.release) : null, backup: null, serviceWasRunning: null };
    const file = attemptFile(context); saveAttempt(file, receipt, adapters);
    if (!selected) {
      Object.assign(receipt, { outcome: "refused", completedAt: new Date().toISOString(), failureStep: "select" }); saveAttempt(file, receipt, adapters);
      throw new CliError("No previous retained release is available for rollback");
    }
    if (!selected.compatibility.compatible) {
      Object.assign(receipt, { outcome: "refused", completedAt: new Date().toISOString(), failureStep: "schema-gate",
        recoveryBoundary: { schema: schemaVersion, backup: selected.boundary } }); saveAttempt(file, receipt, adapters);
      throw new CliError(`Cannot roll back to ${selected.commit}: ${selected.compatibility.problems.join("; ")}`, {
        hint: `The recovery boundary is database schema ${schemaVersion}. The relevant recorded transition backup is ${selected.boundary ?? "not recorded"}; restoring it would discard newer metadata and is a separate deliberate recovery action.` });
    }
    const target = selected.release, unit = unitName(context.env);
    let failureStep = "busy-gate", backup = null, downtime = false, wasRunning = false;
    try {
      const before = await serviceStatus({ system: context.system, unit, port: config.port, identity: prior.identity, dataRootId: config.dataRootId, probe: context.probeService });
      beforeStateFailure(before, false); step(adapters, "busy-gate");
      wasRunning = before.unit.active === "active"; receipt.serviceWasRunning = wasRunning; saveAttempt(file, receipt, adapters);
      failureStep = "stop"; step(adapters, "stop");
      if (wasRunning || ["activating", "reloading", "deactivating", "failed"].includes(before.unit.active)) { downtime = true; await stopService(context, unit); }
      failureStep = "backup"; step(adapters, "backup");
      backup = await createMetadataBackup(context, config, prior, { reason: `pre-rollback:${prior.identity.commit}->${target.identity.commit}`, adapters });
      receipt.backup = { path: backup.directory, receipt: backup.receiptFile, schema: backup.receipt.database.schema }; saveAttempt(file, receipt, adapters);
      failureStep = "switch"; step(adapters, "switch");
      await assertActivationStopped(context, prior.root, target.root);
      activateSymlink(context.xdg.current, target.root); downtime = true;
      await prepareService(context, config, { releaseRoot: target.root, manifestPath: target.file });
      failureStep = "health"; step(adapters, "health"); const health = await verifyActivation(context, config, target, wasRunning, adapters);
      Object.assign(receipt, { outcome: "success", completedAt: new Date().toISOString(), database: { identity: health.database.id, schema: health.schema.current } }); saveAttempt(file, receipt, adapters);
      await cleanupAfterActivation(context, target.identity.commit);
      context.out(`Rolled back Storybench ${prior.identity.commit} -> ${target.identity.commit}.\nRelease: ${target.identity.manifestId}\nMetadata backup: ${backup.directory}\nService: ${wasRunning ? "running and healthy" : "verified in an isolated container and left stopped"}.`);
      return EXIT.OK;
    } catch (error) {
      let recoveryFailed = null;
      if (downtime || backup) try { await restorePrior(context, config, prior, backup, wasRunning, adapters); } catch (recoveryError) { recoveryFailed = recoveryError; }
      Object.assign(receipt, { outcome: recoveryFailed ? "recovery-failed" : failureStep === "busy-gate" ? "refused" : "failed",
        completedAt: new Date().toISOString(), failureStep, recovery: { priorRestored: !recoveryFailed && (downtime || backup), errorStep: recoveryFailed ? "restore-prior" : null } });
      try { saveAttempt(file, receipt, adapters); } catch { /* preserve original */ }
      if (recoveryFailed) error.message += `; automatic rollback recovery failed: ${recoveryFailed.message}. Backup: ${backup?.directory ?? "not created"}`;
      else if (backup) error.message += `; the prior release and metadata backup were restored (${backup.directory})`;
      throw error;
    }
  }, { timeoutMs: context.lockTimeoutMs });
}
