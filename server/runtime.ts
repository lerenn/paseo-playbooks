import { verifyResources } from "./role-resources";
import type { StepDiscovery } from "./step-discovery";
import { runTreeIds } from "./run-tree";
import { enablePlanningOnly, guardDecider, guardPlanning } from "./planning-only";
import { workspaceExecutions, type WorkspaceExecution } from "./workspace-executions";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { scriptLaunch, stopScriptProcess } from "./script-launch";
import type { LaunchBlocker, StartCondition } from "../shared/start-conditions";
import { DEFAULT_START_CHECK_INTERVAL_MS, resolveStartConditions, runStartCheck, type CheckResult } from "./start-checks";
import { runInWorkspace, workspaceScriptFile } from "./workspace-exec";
import { monitorEventLoopDelay } from "node:perf_hooks";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

/** The daemon API handed to plugin handlers (typed via the SDK, so the build needs no @getpaseo/client). */
type PaseoApi = PluginHandlerContext["paseo"];
import type { AdmissionStatus, RunPriorityView, ScriptOutput, UsageReading } from "../shared/types";
import type { DismissedFinding, GateWaitCondition } from "../shared/types";
import { dismissRefusal, findingSignature, normalizeFindingFile, normalizeFindingText, normalizePr } from "./findings";
import type { AgentSettings, AgentTarget, Attempt, DependencyBlocker, FanoutChild as FanoutChildState, PoolPass as PoolPassState, Gate, Job, Playbook, ProviderFallback, Run, RunDefinition, RunWorktree, Step, VarValue, WardenFinding } from "../shared/types";
import { addUsage, DependencyBlockerSchema, ScriptProgressSchema, type ScriptProgress, isUnavailableHold, DEFAULT_EXHAUSTED_FOR_MS, DEFAULT_PERMISSION_POLICY, runDependencyWait, workspaceKeptUntil } from "../shared/types";
import { attemptWaitedMs, closeAttemptWait } from "../shared/wait";
import { UsageLedger } from "./usage-ledger";
import { type UsageRow, UsageLogWriter, USAGE_DIR } from "./usage-log";
import { analyze, LOW_CONFIDENCE_MS, LOW_CONFIDENCE_STEPS, type Analytics } from "../shared/analytics";
import {
  SCRIPT_NOT_YET,
  attemptTimeoutMs,
  handoffAttemptId,
  isActive,
  isAgentlessAttempt,
  isManagerless,
  isPipeline,
  isFanoutAttempt,
  fanoutAttemptId,
  isHandoffAttempt,
  isPaused,
  isScriptAttempt,
  isStepLive,
  isTerminal,
  restartBlocker,
  runningAfterTasks,
  scriptAttemptId,
} from "../shared/types";
import { DEFAULT_MODEL, DEFAULT_PROVIDER } from "./defaults";
import { isQuotaError, isQuotaMessage } from "./quota";
import { UsageCache, usageBlock, type UsageBlock, type UsageSnapshot } from "./usage";
import { agentKey, type AgentKey, attemptAgent, deciderAgent, hasAgentHere, type HostedAgent, hostedAgentsOf, hostedKey } from "./agent-key";
import * as engine from "./engine";
import { ADMISSION_TIMEOUT_MS, admissionInput, readAdmission } from "./admission";
import { assertBranchName } from "./branch-name";
import { UNREADABLE_CHECKOUT, checkOriginBranch, checkoutSnapshot, currentRef, defaultBranch, exportPaths, fastForward, freshWorktreeBase, freshRef, freshRefInfo, git as gitOutput, resolveCommit, removedGitlinks, snapshotDiff, checkoutViolationSince, unsavedWork } from "./git";
import { workspaceTitle } from "../shared/workspace-name";
import { createWorktree, diskUsedFraction, dirtyPaths, purgeScratch, linkedSubmodules, listWorktreeDirs, pruneWorktrees, unpushedCommits, removeWorktree, repoOfWorktree, worktreeBranch, worktreePath } from "./worktree";
import { chooseDefinition, definitionMismatch, externalPlaybooks, isAdoptable, readAtRef, resolveExternalCheckout, resolveForNewRun, shortReason, workspaceWarning, type CheckoutRequest, type PinnedCheckout } from "./fresh";
import { runWorktreeTeardown } from "./teardown";
import { invalidateDisplayCache } from "./display-cache";
import { DEFAULT_PROJECT_PLAYBOOKS_MANAGER_WATCH, gatesOnBehalfSetting, wardenPrSetting, loadPlaybooks, loadPlaybooksForDisplay, loadProjectPlaybooksManager, loadProjectPlaybooksManagerForDisplay, type ProjectPlaybooksManagerConfig, type ProjectPlaybooksManagerProviders } from "./loader";
import { findEntry, isGlobalPlaybook } from "../shared/repos";

/** The entry a stored or typed playbook id means: bare ids resolve to the one namespaced entry (and the reverse); ambiguity or absence gives undefined. */
function lookup(entries: Parameters<typeof findEntry>[0], ref: string) {
  const found = findEntry(entries, ref);
  return "entry" in found ? found.entry : undefined;
}
import { ArchiveTimeout, DEFAULT_ARCHIVE_TIMEOUT_MS, SubmittedArchiveStore, withArchiveTimeout, type ArchiveOrigin } from "./workspace-archive-queue";
import { DEFAULT_SUBAGENT_ARCHIVE_AFTER_MS, subagentWorkspaceRefusal, SubagentArchiveStore } from "./project_manager-archive";
import { DEFAULT_PROJECT_PLAYBOOKS_MANAGER_SUBAGENT, PROJECT_PLAYBOOKS_MANAGER_LABEL, PROJECT_PLAYBOOKS_MANAGER_PROJECT_LABEL, projectManagerGateSweep, projectManagerCompactCommand, projectManagerCompactedNote, projectManagerLimits, projectManagerKickoff, PROJECT_PLAYBOOKS_MANAGER_PASEO_TOOLS, PROJECT_PLAYBOOKS_MANAGER_PLUGIN_TOOLS, ProjectPlaybooksManagerRegistry, projectManagerPrompt, PROJECT_PLAYBOOKS_MANAGER_TITLE } from "./project_manager";
import { BusError, EventBus, globToRegExp, type BusEvent, type Notifier, type Subscription } from "./bus";
import { blockedOnGate, MANAGER_WATCH_CHECK_MS, missingManagerTool, nudgeDue, SCAN_STALE_MS, STUCK_AFTER_NUDGES } from "./manager-watch";
import type { WardenPrConfig } from "../shared/types";
import { listOpenPrs, ownerOf, prCandidates, reposOfRun, rulesetChecks, rulesetKey, WardenPrStore, type OpenPr } from "./warden-prs";
import { diffFindings, gateOpenCandidates, heldCandidates, loopCandidates, managerBlockedCandidates, managerUnblock, type ManagerUnblock, slowCandidates, stalledCandidates, stalledInfo, staleDefinitionCandidate, WARDEN_CHECK_MS, WARDEN_MAX_RUNS_PER_PASS, wardenPrSummary, wardenSummary, type Act, type Candidate, type WardenIo } from "./warden";
import { SlowIndex } from "./slow";
import { gatePayload, OversightProducer, registerOversightTypes, runFieldsOf } from "./oversight-events";
import { JOB_TYPES, publicJobEvents } from "./job-events";
import { FANOUT_TYPES } from "./fanout-events";
import { gateListing, listAttention, type GateFilter } from "./overseer";
import { withCodexQuestionGuidance, gateChatPrompt, managerLostNotice, gateDeciderPrompt, gateDeciderSystemPrompt, gateDecisionReminder, managerAfterRestart, managerKickoff, managerTakeover, managerWaitingNudge, MANAGER_WAKEUP_ROLE, reportReminder, resumeAfterRestart, silenceReminder, singletonKickoff, stepSystemPrompt, withPreamble, worktreePreamble } from "./prompts";
import { fullPromptMaterial, stepPromptDelta, type StepPromptMaterial } from "./step-prompt-delta";
import { askHumanText, choicesOfGate, describeCondition, isDeferred, isTracked, managerQuestionAnswer, needsReview, waitsForHuman } from "../shared/gates";
import { PERMISSION_POLICY_BY } from "./engine";
import { isUnstartedAttempt, stepHost, HOSTED_RUN_VERSION, unstartedAttemptId, type BranchCheck, type GateChoice, type Role, type StepHost, type Usage } from "../shared/types";
import { REMOTE_RESULT_RULE, remoteDeciderPrompt, remoteDeciderSystemPrompt, remoteReportReminder, remoteSilenceReminder, remoteStepSystemPrompt } from "./prompts";
import { finalAssistantText, finalMessageCut, parseRemoteResult, type RemoteResult } from "./remote-result";
import { branchNameProblem } from "./branch-name";
import { findPrompt, owedPrompt, type OwedPrompt } from "./remote-prompts";
import { HostUnreachableError, lostConnection, neverSent, refusedByHost, StepHosts, withinDeadline } from "./step-hosts";
import { hostJson, hostText } from "./host-text";
import { appliedRule, oneTimeRule, DENY_MESSAGE, describeHostedPermission, describePermission, describeQuestion, policyText, remoteDenyMessage, strictestPolicy, type PermissionRequestLike } from "./permissions";
import { labelled, listRemoteAgents } from "./remote-agents";
import { RemoteDeciders } from "./remote-deciders";
import { gateHost, RemotePermissions, requestView, type RemoteRequest } from "./remote-permissions";
import { renderTemplate, templateRefs } from "../shared/vars";
import { Backoff, describeRemovalError } from "./backoff";
import { StaleSessions } from "./stale-sessions";
import { fetchAllWorkspaces, WorkspaceLookup } from "./workspace-lookup";
import type { RunStore } from "./store";
import { holdsBlock, planAdmissions, slotHolders } from "../shared/slots";
import { DEFAULT_MANAGER_RECOVERY, DEFAULT_RATE_LIMITS, readManagerRecoveryConfig, readQuotaLimitsLayer, resolveQuotaLimits, type ManagerRecoveryConfig, type QuotaLimitsLayer, type RateLimitsConfig } from "./config";
import { buildQuotaLimitation } from "./quota-limitation";
import type { QuotaBurnRate, QuotaLimitation } from "../shared/quota-limitation";
import { LimitSwitches, withSwitches, type LimitSwitchKind } from "./limit-switches";
import { candidateCost, CostHistory, type Erased, type StepNeed, exhaustionVerdict, planPace, type Admitted as AdmittedRun, orderCandidates, planHeadroom, windowKey, ZERO_COST_POINTS, type Candidate as RateCandidate, type PlanContext } from "./rate-budget";
import { gateWaiting, limitVerdict, parentIds, priorityViewOf, QuotaPacer, runPriority, roomHeadroom, usedPct, type HoldVerdict, type ReadChange } from "./rate-limit";
import { pluginDataDir } from "./data-dir";

/** `workspace.metadata` as the `metadata` option of workspace creation; nothing when the playbook sets none. */
function workspaceMetadata(playbook: Playbook): { metadata?: NonNullable<Parameters<PaseoApi["workspaces"]["create"]>[0]["metadata"]> } {
  return Object.keys(playbook.workspace.metadata).length > 0 ? { metadata: { ...playbook.workspace.metadata } } : {};
}

export class UserError extends Error {}

/** The host shows an agent at work that it was asked to stop. */
class AgentStillWorksError extends Error {}

/** Agents that worked on a step before may still work in its checkout on another host: the step is not started beside them. */
class RemoteAgentBusyError extends UserError {
  constructor(message: string, readonly agents: AgentKey[]) {
    super(message);
  }
}

/** The step changed while an agent was created to take over its attempt: that agent is not used. */
class StepChangedError extends UserError {}

/** A step could not run on its host: its attempt is already recorded as failed, so its retries decide what follows. */
class RemoteStepError extends UserError {}

/** A start refused only because another step edits the same checkout now: the step stays ready and the plugin starts it by itself later. */
class SharedCheckoutError extends UserError {
  /** `blocker`: the step (`runId/stepId`) that edits the checkout. */
  constructor(message: string, readonly blocker: string) {
    super(message);
  }
}

class WorkspaceReadinessTimeout extends UserError {}

// A clean wait with no dispatch in flight can use the step's bounded backoff.
// A rejected or unacknowledged SDK call never indicates that replay is safe.
class WorkspacePending extends WorkspaceReadinessTimeout {}

const WORKSPACE_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, ...Array<number>(12).fill(300_000)];

function workspaceReadinessFailure(error: unknown): "preflight-timeout" | "preflight-failed" {
  return error instanceof WorkspaceReadinessTimeout || (error instanceof Error && error.cause instanceof WorkspaceReadinessTimeout)
    ? "preflight-timeout" : "preflight-failed";
}

/** Characters of rationale `dismiss_finding` needs: a reason, not a word. */
const MIN_RATIONALE = 20;
/** How long a run back from a gate release goes before runs that never started (ADR 2026-11-24-deferred-releases-now-returning-first). */
const RETURNING_FIRST_MS = 15 * 60_000;

/** How long a host may take to say what an agent spent: the step's result waits for it. */
const REMOTE_USAGE_MS = 15_000;

/** The longest wait for tokens on another host before its targets are tried again: the longest usual window, and less than a timer can hold. */
const REMOTE_WAIT_MAX_MS = 7 * 86_400_000;
/** The least time between two looks whether a host has tokens again, whatever it says and `exhausted_for` is. */
const REMOTE_WAIT_MIN_MS = 60_000;

/** One target of a step, resolved. */
type StepTarget = { target: AgentTarget; provider: string; model: string | undefined; explicitMode: boolean };
type RemoteStop = NonNullable<Run["remoteStops"]>[number];

/** An agent that worked on a step before. `idle`: its last turn is known to have ended. */
type EarlierAgent = HostedAgent & { idle?: boolean };

/** What `remoteReentry` decided: the agent to go on with, or why there is none. */
interface RemoteReentry { context?: string; reason?: string; agent?: { id: string; send(text: string): Promise<unknown> } }
const targetName = (target: Pick<StepTarget, "provider" | "model">) => `${target.provider}/${target.model}`;
const sameHost = (a: StepHost, b: StepHost) => a.serverId === b.serverId && a.cwd === b.cwd;

/** The usage a host reports, without what is no amount. Null: it reports none. */
function remoteReading(usage: unknown): (UsageReading & { totalCostUsd?: number }) | null {
  if (typeof usage !== "object" || usage === null) return null;
  const amounts = Object.fromEntries(["inputTokens", "cachedInputTokens", "outputTokens", "contextWindowUsedTokens", "totalCostUsd"].flatMap((key) => {
    const value = (usage as Record<string, unknown>)[key];
    return typeof value === "number" && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? [[key, value]] : [];
  }));
  return Object.keys(amounts).length > 0 ? amounts : null;
}

/** A step could not start because rate limiting holds the run (ADR 2026-11-20-rate-limiting): not a failure, the plugin starts the step itself once the hold is lifted. */
export class RateHeldError extends UserError {
  constructor(readonly hold: HoldVerdict) {
    super(`rate limit: ${hold.reason}${hold.retryAt ? ` (the plugin looks again at ${hold.retryAt})` : ""}. The step stays ready and the plugin starts it by itself when capacity or quota returns; do not start it, retry or restart anything.`);
  }
}

/** How often a batch's manager is reminded of detached jobs without a follow-up before the plugin stops holding it. */
const FOLLOW_UP_REMINDERS = 3;

/** Plugin tools reach agents through Paseo's MCP server; Claude sees them as mcp__paseo__<name>. */
export const MANAGER_TOOL_NAMES = [
  "list_playbooks",
  "start_playbook",
  "start_step",
  "complete_step",
  "request_gate",
  "resume",
  "escalate_gate",
  "nudge_step",
  "get_run",
  "list_runs",
  "cancel_run",
  "refresh_scripts",
  "restart_run",
  "set_run_priority",
  "set_run_quota_exempt",
  "reset_burn_rate",
  "archive_run",
  "requeue_job",
  "validate_playbooks",
  "settle_job",
  "record_followup",
  "dismiss_finding",
  "list_dismissed_findings",
];
export const STEP_TOOL_NAMES = ["report_step_result", "validate_playbooks"];
/** A run with no manager also lets its step agents put a human gate's question in their conversation. */
export const MANAGERLESS_STEP_TOOL_NAMES = [...STEP_TOOL_NAMES, "answer_gate"];
export const GATE_TOOL_NAMES = ["report_gate_decision"];

type AgentConfig = { provider: string; systemPrompt?: string; modeId?: string; thinkingOptionId?: string; options?: { allowedTools: string[] } };

/** Pre-approves our own tools so unattended agents in `default` mode are not blocked on them. */
/** A model the manager picks for one step attempt: `provider/model`, and optionally a thinking option. */
/** What `refresh_scripts` did: the source it read from (`ref` names it), whether anything changed, and what happened to the definition. */
export interface RefreshResult {
  ref: string;
  sha: string;
  before: string | null;
  changed: boolean;
  /** `origin`: the fetched origin/<branch>; `workspace`: the checkout, because origin's playbook is invalid or missing (see `note`). */
  source: "origin" | "workspace";
  /** `refreshed`/`unchanged`: an ended run re-read its definition; `pinned`: kept (an active run, or no compatible definition: see `note`). */
  definition: "refreshed" | "unchanged" | "pinned";
  /** The warning or reason behind a fallback or a definition that was not replaced. */
  note: string | null;
}

interface PaceFallback {
  target: AgentTarget;
  provider: string;
  model: string;
  reason: string;
  explicitMode?: boolean;
}

interface PaceStart {
  stepId: string;
  pinned: boolean;
  fallback?: PaceFallback;
}

export interface ModelChoice {
  target: string;
  thinking?: string;
  mode?: string;
}

/** Splits `provider/model` at its first slash (model ids may contain more). */
function splitTarget(entry: string): [string, string] {
  const at = entry.indexOf("/");
  return at < 0 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 1)];
}

/** A target on `provider/model` that keeps `base`'s mode and thinking only when it is on the same provider (they are provider-specific). */
function inheritTarget(base: AgentTarget, provider: string, model: string): AgentTarget {
  const same = base.provider === provider;
  return { provider, model, ...(same && base.mode ? { mode: base.mode } : {}), ...(same && base.thinking ? { thinking: base.thinking } : {}) };
}

function providerFallbacks(own: Array<{ target: AgentTarget; provider: string; model: string | undefined }>, fallback: readonly ProviderFallback[]) {
  const seen = new Set(own.map(({ provider, model }) => `${provider}/${model}`));
  const base = { ...own[0]!.target, provider: own[0]!.provider };
  return fallback.flatMap((entry) => {
    const [provider, model] = typeof entry === "string" ? splitTarget(entry) : [entry.provider, entry.model];
    const key = `${provider}/${model}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const target = { ...inheritTarget(base, provider, model), ...(typeof entry === "string" ? {} : entry) };
    return [{ target, provider, model, explicitMode: typeof entry !== "string" && entry.mode !== undefined }];
  });
}

/** Provider, model and mode of `project_manager.subagents`: the archive options are not agent settings. */
function pickAgentSettings(subagents: { provider?: string; model?: string; mode?: string; thinking?: string } | undefined) {
  return { ...(subagents?.provider ? { provider: subagents.provider } : {}), ...(subagents?.model ? { model: subagents.model } : {}), ...(subagents?.mode ? { mode: subagents.mode } : {}), ...(subagents?.thinking ? { thinking: subagents.thinking } : {}) };
}

function preapprove(config: AgentConfig, provider: string, tools: string[]): AgentConfig {
  if (provider === "claude") config.options = { allowedTools: tools.map((tool) => `mcp__paseo__${tool}`) };
  return config;
}

/** One wait for a remote step agent's turn; the plugin waits again while the turn runs. */
const REMOTE_WAIT_MS = 60_000;
/** Between two reads of a remote agent that failed, or that waits for a permission. */
const REMOTE_RETRY_MS = 5_000;
/** How long a host may take to open the workspace, or to create the agent, of a step. The SDK's own limit on one call is 60 s. */
const REMOTE_OPEN_MS = 90_000;
const REMOTE_CREATE_MS = 120_000;
/** How long the next attempt waits for the agents of earlier ones to stop. */
const REMOTE_STOP_MS = 15_000;
/** What the host shows of an agent after it was asked to stop it is looked at after these pauses. */
const REMOTE_STOP_CHECKS_MS = [0, 300, 700, 2_000, 4_000];
/** A stop that its host did not confirm is asked for again after these pauses, for a day. */
const REMOTE_STOP_PAUSES_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];
const REMOTE_STOP_TRY_MS = 24 * 3_600_000;
/** How long the plugin leaves a step alone whose agents before it may still work, unless they are seen to stop. */
const REMOTE_BUSY_MS = 5 * 60_000;
/** Agents archived at most in one look for those that a stop of the plugin left behind. */
const REMOTE_ORPHANS_MAX = 20;
/** How long the plugin waits before it starts a step again whose host did not take it, by the number of such attempts in a row. */
const REMOTE_START_PAUSES_MS = [30_000, 120_000, 300_000];
/** A turn whose end could not be recorded (a full disk) is recorded again this many times, each after a longer pause. */
const REMOTE_RECORD_TRIES = 8;
/** How much is kept of an error a host gives, of what is wrong with a result, and of an agent's last message without one. */
const HOST_ERROR_MAX = 1_000;
const REMOTE_PROBLEM_MAX = 2_000;
const REMOTE_MESSAGE_MAX = 20_000;
/** How many more pages of a conversation are read when its last message begins before the first one. */
const REMOTE_MESSAGE_PAGES = 10;
/** Failed reads in a row after which a running remote step fails. */
const REMOTE_READ_FAILURES = 5;
/** And only when no read succeeded for this long. */
const REMOTE_GIVE_UP_MS = 5 * 60_000;
/** After this many failed reads in a row, and again after as many, a lost connection is replaced instead of waiting for it. */
const REMOTE_RENEW_FAILURES = 3;

type RemoteTurn = { kind: "running" } | { kind: "permission"; requests: RemoteRequest[] } | { kind: "ended"; turnEnd: "completed" | "failed" | "lost"; text: string | null };

/** The manager's model over the step's primary target: mode and thinking carry over only on the same provider. */
function overrideTarget(primary: { target: AgentTarget; provider: string }, override: ModelChoice) {
  const [provider, id] = splitTarget(override.target);
  const base = inheritTarget({ ...primary.target, provider: primary.provider }, provider, id);
  return {
    target: { ...base, ...(override.thinking ? { thinking: override.thinking } : {}), ...(override.mode ? { mode: override.mode } : {}) },
    provider, model: id, explicitMode: false,
  };
}

const MANAGER_LABEL = "playbooks/manager";
const LAUNCH_RECOVERY_LABEL = "playbooks/launch-recovery";
const LAUNCH_RECOVERY_INPUTS_LABEL = "playbooks/launch-recovery-inputs";
/** `auto_archive`: runs looked into per tick, and how long one that was not archived waits before it is looked into again. */
const AUTO_ARCHIVE_PER_TICK = 3;
const AUTO_ARCHIVE_RETRY_MS = 10 * 60_000;
export const STEP_LABEL = "playbooks/step";
export const RUN_LABEL = "playbooks/run";
/** On a gate's role decider agent: the gate id. */
export const GATE_LABEL = "playbooks/gate";

/** `90m`-style text for a delay in ms. */
function humanDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function shortId(): string {
  return randomBytes(3).toString("hex");
}

/** Longest run name kept: it labels a tab. */
const RUN_NAME_MAX = 32;

/** The manager's name for a run, on one line and cut to fit a tab; none when blank. */
export function runName(name: string | undefined): string | null {
  const line = (name ?? "").replace(/\s+/g, " ").trim();
  return line ? line.slice(0, RUN_NAME_MAX).trim() : null;
}

interface Violation {
  kind: "readonly" | "isolation" | "gitlink" | "infra";
  detail: string;
  sourceRepo?: string;
}

function sourceCheckoutLabel(repo?: string): string {
  return repo ? `the source Git checkout at ${repo}` : "the original workspace checkout";
}

const ISOLATION_BASELINE_ERROR = "Infrastructure error (infra_unreadable_checkout): the isolation guard could not read the workspace checkout after retries. Restore access to the checkout, then restart the run.";

function violationLine(violation: Violation): string {
  if (violation.kind === "gitlink") {
    return `Gitlink guard failed: the run's branch deletes submodule entries (${violation.detail}); complete the step with "failure" and have it restore them (\`git restore --staged --worktree --source=<base> -- <path>\`, or \`git checkout <base> -- <path>\`). Set \`isolation.allow_gitlink_removal: true\` if the removal is intended.`;
  }
  if (violation.kind === "infra") {
    return `Infrastructure error (infra_unreadable_checkout): ${violation.detail} (the git reads failed or timed out even after retries, so whether it changed is unknown). This is not a violation; the step is retried like any failed step. If it keeps happening, check the host's load and disk.`;
  }
  return violation.kind === "readonly"
    ? `Readonly check failed (${violation.detail}); complete it with "failure".`
    : `Isolation guard failed: ${sourceCheckoutLabel(violation.sourceRepo)} changed (${violation.detail}) although the run works in its worktree; complete the step with "failure" and nudge or restart it so it works only in the worktree.`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Why a host did not do something for a step: it cannot be reached, or it `refused` (what it did not do) and says why. */
function hostFailure(host: StepHost, refused: string, error: unknown): string {
  if (error instanceof HostUnreachableError) return error.message;
  const lost = lostConnection(error);
  return lost ? new HostUnreachableError(host.serverId, lost).message : `host "${host.serverId}" ${refused}: ${hostText(errorText(error))}`;
}

/** A start refused only because the playbook's `concurrency` slots are taken: a fan-out waits and tries again. */
class ConcurrencyError extends UserError {}

/** How long a start_playbook `request_id` is remembered. */
const START_REQUEST_TTL_MS = 10 * 60 * 1000;

/** A fan-out child whose run does not exist this long after its start is given up on. */
const FANOUT_START_TIMEOUT_MS = 10 * 60 * 1000;
// A daemon launch hook can spend 30s preparing the terminal. Leave time for
// workspace lookups, marker capture and the final setup check as well.
const STEP_READINESS_TIMEOUT_MS = 45_000;
// Leave time in the fan-out startup window for worktree creation and manager kickoff.
const FANOUT_READINESS_TIMEOUT_MS = 8 * 60 * 1000;

/** JSON of a value with object keys sorted at every level: two inputs are "identical" when this is equal. */
export function canonicalJson(value: unknown): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(sorted(value));
}

/** What `startFromPanel` answers when an identical run is already active or still being created: nothing is started. */
export interface DuplicateStart {
  status: "duplicate";
  runId: string;
  /** The run's status, or "starting" while it only has a reservation or its workspace is still being created. */
  runStatus: string;
  workspaceId: string | null;
  message: string;
}

type VerifiedLaunch = { sha: string; ref: string; autoStart: boolean; requestFingerprint?: string | undefined };
type LaunchIntent = {
  runId: string;
  branch: string;
  verified: VerifiedLaunch;
  request: Parameters<PaseoApi["workspaces"]["create"]>[0];
  playbook: Playbook;
  priority?: number;
  quotaExempt?: boolean;
};

type LaunchAcknowledgment = { runId: string; workspaceId: string | null; status: "deferred" | "blocked" | "dismissed" | "preparing" | "starting" | "manager-started" | "failed" | "recovery-required";
  error?: string; managerAgentId?: string; blockers?: LaunchBlocker[]; inputs?: Record<string, VarValue>; playbook?: string; projectId?: string | null;
};
export class DeferredStart extends Error {
  constructor(readonly launch: { status: "deferred"; workspaceId: null; runId: string; blockers: LaunchBlocker[] }) {
    super(`Launch ${launch.runId} is deferred until its prerequisites are ready.`);
  }
}
type LaunchRequestKey = { key: string; fingerprint: string };
export type ExactManagerTarget = AgentTarget & { provider: string; model: string };
type InPlaceLaunch = Partial<LaunchRequestKey> & {
  runId: string;
  workspaceId: string;
  managerAgentId?: string;
  managerRequest?: { config: AgentConfig; title: string; parent?: string };
  subscriptionId?: string;
  queued?: boolean;
  committed?: boolean;
  checkout?: PinnedCheckout;
};
type ExternalRunCheckout = { checkout: PinnedCheckout; definition: RunDefinition };
const COMPLETION_EVENTS = ["run.completed", "run.failed", "run.canceled", "run.manager_lost"];
export type FollowUpLaunch = { jobId: string; by: string; endedAt: string | null; reopenCount: number };
type BackgroundLaunch = { takeOver?: boolean | undefined; expectedManagerId?: string | undefined; callerId?: string; managerMode?: "caller" | "dedicated" | "none" | undefined; forbidDeferred?: boolean; after?: StartCondition[] | undefined; followUp?: FollowUpLaunch; acknowledge?: (result: LaunchAcknowledgment) => void; requestKey?: LaunchRequestKey };
type LaunchJob = LaunchAcknowledgment & {
  request: LaunchIntent["request"];
  reservation: Reservation;
  fingerprint: string;
  requestKey?: LaunchRequestKey;
  autoStart: boolean;
  dismissedAt?: string;
  deferred?: { conditions: StartCondition[]; states: Array<CheckResult["state"]>; nextCheckAt: number };
  followUp?: FollowUpLaunch;
};
type StartedWorkspace = { status: "started"; workspaceId: string; managerAgentId: string; runId: string };

const KICKOFF_METADATA = "playbooks.manager-kickoff";

function kickoffMetadata(metadata: Readonly<Record<string, unknown>> | null | undefined) {
  const value = metadata?.[KICKOFF_METADATA];
  if (!value || typeof value !== "object" || !("runId" in value) || !("fingerprint" in value) ||
      typeof value.runId !== "string" || !/^run_[a-f0-9]{6}$/.test(value.runId) ||
      typeof value.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.fingerprint)) return null;
  return { runId: value.runId, fingerprint: value.fingerprint };
}

interface PendingKickoff {
  runId: string;
  workspaceId: string;
  branch: string;
  priority?: number;
  quotaExempt?: boolean;
  managed?: boolean;
  autoStart?: boolean;
}

interface Reservation {
  /** Manager conversation lives independently of the execution workspace. */
  callerId?: string;
  runId: string;
  projectId: string | null;
  /** null: the workspace's current branch, read when the run is created. */
  branch: string | null;
  playbook: Playbook;
  inputs: Record<string, VarValue>;
  /** The plugin created the workspace (newWorkspace), so its run may archive it. */
  created?: boolean;
  /** Set when a fan-out step started the run. */
  parent?: Run["parent"];
  /** Parent attempt whose child passed its operator check before workspace creation. */
  checkedAttempt?: string;
  /** `start_playbook`'s priority for the run (rate limiting). */
  priority?: number;
  /** `start_playbook`'s `quota.exempt` for the run. */
  quotaExempt?: boolean;
  managerAgentId?: string;
  verifiedLaunch?: { sha: string; ref?: string; phase: "preflight" | "manager"; autoStart: boolean };
}

/** Kept of a script's output: the end of stdout and stderr, shown in the panel and to the manager. */
const SCRIPT_OUTPUT_MAX = 4000;
const SCRIPT_RESULT_MAX_BYTES = 64 * 1024;

/** Keeps the final nonblank stdout line, even when it spans multiple chunks. */
class ScriptResultCapture {
  private line = "";
  private bytes = 0;
  private nonblank = false;
  private lastLine: string | null = "";

  push(chunk: string): void {
    const lines = chunk.split("\n");
    for (const [index, part] of lines.entries()) {
      if (index > 0) {
        this.lastLine = this.result();
        this.line = "";
        this.bytes = 0;
        this.nonblank = false;
      }
      this.nonblank ||= /\S/.test(part);
      if (this.bytes > SCRIPT_RESULT_MAX_BYTES) continue;
      this.bytes += Buffer.byteLength(part);
      this.line = this.bytes <= SCRIPT_RESULT_MAX_BYTES ? this.line + part : "";
    }
  }

  /** Null means the final line exceeded the limit. */
  result(): string | null {
    if (!this.nonblank) return this.lastLine;
    return this.bytes > SCRIPT_RESULT_MAX_BYTES ? null : this.line.trim();
  }
}

export interface ScriptCheckResult {
  report: { outcome: string; summary: string; outputs: Record<string, unknown> } | "not_yet";
  progress: ScriptProgress | null;
}

/** What a finished script check says, from its exit code and the JSON object on its last stdout line. */
export function scriptResult(
  step: Step,
  exit: { code: number | null; signal: string | null },
  lastLine: string | null,
  stderr: string,
): ScriptCheckResult {
  const sizeError = lastLine === null ? `stdout result line exceeds the ${SCRIPT_RESULT_MAX_BYTES / 1024} KiB limit` : null;
  let result: { outcome?: unknown; summary?: unknown; outputs?: unknown; progress?: unknown } = {};
  if (lastLine?.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(lastLine);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) result = parsed as typeof result;
    } catch {
      // Not a result line: plain output.
    }
  }
  const parsed = ScriptProgressSchema.safeParse(result.progress);
  const progress = parsed.success ? {
    done: Math.min(parsed.data.done, parsed.data.total),
    total: parsed.data.total,
    ...(parsed.data.label !== undefined ? { label: parsed.data.label.slice(0, 80) } : {}),
  } : null;
  // Poll checks may report progress without completing the step or committing outputs.
  if (exit.code === SCRIPT_NOT_YET && step.pollMs) return { report: "not_yet", progress };
  const summary = typeof result.summary === "string" ? result.summary : null;
  const outputs = result.outputs && typeof result.outputs === "object" && !Array.isArray(result.outputs) ? (result.outputs as Record<string, unknown>) : {};
  if (exit.code === 0) {
    if (sizeError) return { report: { outcome: "failure", summary: `${step.script}: ${sizeError}`, outputs: {} }, progress };
    const outcome = typeof result.outcome === "string" ? result.outcome : step.outcomes[0]!;
    return { report: { outcome, summary: summary ?? `${step.script} exited 0`, outputs }, progress };
  }
  const why =
    exit.code === SCRIPT_NOT_YET
      ? `exit ${SCRIPT_NOT_YET} ("not yet"), but the step has no \`script.poll\``
      : exit.code !== null
        ? `exit ${exit.code}`
        : `killed by ${exit.signal ?? "a signal"}`;
  const tail = stderr.trimEnd().split("\n").at(-1)?.trim();
  const diagnostic = [why, tail, sizeError].filter(Boolean).join(": ");
  return { report: { outcome: "failure", summary: summary ?? `${step.script}: ${diagnostic}`, outputs: {} }, progress };
}

/**
 * The blockers a "not yet" check of a dependency wait reports (ADR 2026-12-01-dependency-wait): one marker line per blocker on stdout,
 * `blocked_on: pr:<ref>` or `blocked_on: run:<id>` (`<ref>` and `<id>` have no whitespace; a PR ref is `67` or `owner/repo#67`).
 * Other lines are ignored; duplicates are merged. No marker line = no blocker known.
 */
export function dependencyBlockers(stdout: string): DependencyBlocker[] {
  const blockers: DependencyBlocker[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^blocked_on:[ \t]*(pr|run):(\S+)[ \t\r]*$/.exec(line);
    if (!match) continue;
    const blocker = { kind: match[1] as "pr" | "run", ref: match[2]! };
    if (!blockers.some((known) => known.kind === blocker.kind && known.ref === blocker.ref)) blockers.push(blocker);
  }
  return blockers.slice(0, MAX_BLOCKERS);
}

/** Blockers kept per check: a wait on more than this many PRs or runs shows the first ones. */
const MAX_BLOCKERS = 20;

/** Environment of a script check: the step's inputs as PLAYBOOK_INPUT_<NAME>, never pasted into a command line. */
function scriptEnv(run: Run, stepId: string, attempt: Run["steps"][string]["attempts"][number], feedback: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PLAYBOOK_RUN_ID: run.id,
    PLAYBOOK_STEP_ID: stepId,
    PLAYBOOK_ATTEMPT: String(attempt.n),
    PLAYBOOK_CHECK: String(attempt.checks + 1),
    PLAYBOOK_WORKSPACE: engine.workDir(run),
  };
  if (run.worktree) env.PLAYBOOK_ORIGINAL_WORKSPACE = run.workspaceDir;
  if (feedback) env.PLAYBOOK_FEEDBACK = feedback;
  // A singleton run's open jobs, as {{ run.jobs }} gives them to prompts.
  if (run.playbook.singleton) env.PLAYBOOK_JOBS = JSON.stringify(engine.openJobs(run));
  for (const [name, input] of Object.entries(attempt.inputs)) {
    env[`PLAYBOOK_INPUT_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`] = input.value === "(none)" ? "" : input.value;
  }
  return env;
}

/** How many ended checks of a running script attempt the panel can show. */
const SCRIPT_CHECKS_KEPT = 5;

/** Least time between the end of a check and the start of one an event asks for (ADR 2026-11-12-script-wake-on). */
export const DEFAULT_WAKE_GAP_MS = 5000;

/** A script attempt that listens for events (`script.wake_on`): who it is, what it matches, and its coalescing state. */
interface Waker {
  runId: string;
  stepId: string;
  rules: Array<{ types: RegExp[]; filter: Array<[string, string | number | boolean]> }>;
  /** A check is in flight, or has ended and its follow-up is not scheduled yet: an event only sets `dirty`. */
  busy: boolean;
  /** An event matched while busy: one more check runs once it is over. First type that did, for the sheet. */
  dirty: string | null;
  /** A check an event asked for waits out the gap in `slot.next`. */
  gapWait: boolean;
  /** ms since epoch the last check ended; 0 before the first. */
  endedAt: number;
}

/** A stage's admission check (`queue.admit`): its coalescing state like a Waker's, its timers, and what the panel shows. */
interface Admission {
  pipelineId: string;
  stageId: string;
  /** A check is in flight, or has ended and its follow-up is not scheduled yet: an event only sets `dirty`. */
  busy: boolean;
  /** An event matched while busy (first type that did; "retry" skips the gap): one more check runs once it is over. */
  dirty: string | null;
  /** A check an event asked for waits out the gap in `next`. */
  gapWait: boolean;
  /** ms since epoch the last check ended; 0 before the first. */
  endedAt: number;
  /** True once the `where: workspace` fallback was recorded for this admission. */
  noted?: boolean;
  child: ChildProcess | null;
  /** The poll timer, or the wake-up waiting out the gap. */
  next: ReturnType<typeof setTimeout> | null;
  status: AdmissionStatus;
}

interface ScriptLive {
  /** ISO time the running check started; null between checks. */
  runningSince: string | null;
  /** What started the running check: "first", "poll" or "event:<type>". */
  trigger: string | null;
  /** Latest output of the running check (stdout and stderr, in arrival order), bounded by SCRIPT_OUTPUT_MAX. */
  tail: string;
  /** True once the `where: workspace` fallback was recorded for this attempt. */
  noted?: boolean;
  /** Ended checks, oldest first. */
  checks: ScriptOutput["checks"];
}

function idleAdmission(): AdmissionStatus {
  return { running: false, since: null, trigger: null, tail: "", nextCheckAt: null, checks: 0, lastCheckAt: null, lastOutcome: null, error: null, warnings: [] };
}

function formatMinutes(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${+(ms / 1000).toFixed(1)} s`;
}

function tailOf(text: string): string {
  return text.length > SCRIPT_OUTPUT_MAX ? text.slice(-SCRIPT_OUTPUT_MAX) : text;
}

/** Last assistant message from a timeline page, for steps that end without reporting. */
function lastAssistantText(entries: ReadonlyArray<{ item: { type: string; text?: string } }>): string | null {
  for (let index = entries.length - 1; index >= 0; index--) {
    const item = entries[index]!.item;
    if (item.type === "assistant_message" && item.text) return item.text.slice(-4000);
  }
  return null;
}

/** What a failed turn says went wrong: its error entries, else its last assistant text. Defensive: entry shapes vary by provider. */
function failureText(entries: ReadonlyArray<{ item?: Record<string, unknown> }>): string {
  const errors: string[] = [];
  for (const { item } of entries) {
    if (!item || typeof item.type !== "string" || !/error|fail/i.test(item.type)) continue;
    for (const key of ["message", "text", "error", "detail"]) {
      const value = item[key];
      if (typeof value === "string") errors.push(value);
      else if (value && typeof value === "object" && typeof (value as { message?: unknown }).message === "string") errors.push((value as { message: string }).message);
    }
  }
  if (errors.length > 0) return errors.join("\n").slice(-4000);
  return lastAssistantText(entries as never) ?? "";
}

function isProviderSafetyDiagnostic(message: string): boolean {
  return /^(?:\[System Error\]\s*)?This content was flagged for possible cybersecurity risk\./i.test(message.trim());
}

/** Recognize the latest turn’s system error or the provider’s prefixed timeline notice. */
function hasProviderSafetyStop(entries: ReadonlyArray<{ item?: Record<string, unknown> }>): boolean {
  for (const { item } of [...entries].reverse()) {
    if (item?.type === "user_message") break;
    if (item?.type === "assistant_message") {
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (text.startsWith("[System Error] ") && isProviderSafetyDiagnostic(text)) return true;
      continue;
    }
    if (item?.type !== "error" && item?.type !== "system_error") continue;
    if (isProviderSafetyDiagnostic(failureText([{ item }]))) return true;
  }
  return false;
}

/** The manager's line for a step agent's report. */
function reportedLine(stepId: string, n: number, report: { outcome: string; summary: string; outputs: Record<string, unknown> }, hosted = false): string {
  return `step "${stepId}" attempt ${n} reported ${report.outcome}: ${report.summary}${Object.keys(report.outputs).length ? ` Outputs: ${hosted ? hostJson(report.outputs) : JSON.stringify(report.outputs)}.` : ""}`;
}

/** Remind a step agent after this long without activity, unless its step sets `silence`. */
export const DEFAULT_SILENCE_MS = 30 * 60_000;

/** How long before a step's timeout its agent gets the silence reminder: a tenth of it, at most 5 min. */
function timeoutLead(timeoutMs: number): number {
  return Math.min(5 * 60_000, Math.floor(timeoutMs / 10));
}

/** When a running agent attempt is due its silence reminder, given its last activity; null when never. */
function silenceDue(step: Step, attempt: Attempt, activeAt: number): number | null {
  const silenceMs = step.silenceMs ?? DEFAULT_SILENCE_MS;
  const candidates: number[] = [];
  if (silenceMs > 0) candidates.push(activeAt + silenceMs);
  const timeoutMs = attemptTimeoutMs(step, attempt);
  if (timeoutMs) candidates.push(Date.parse(attempt.reopenedAt ?? attempt.startedAt) + timeoutMs - timeoutLead(timeoutMs));
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

/** How long the worktree of a failed run is kept for inspection (`workspace.keep_failed`). */
const FAILED_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Used fraction of the volume from which failed runs' worktrees are removed early (the 85% guard of the pr playbooks). */
const DISK_PRESSURE = 0.85;
/** Idle daemon: how often the cleanup phases run with no run active. */
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
/** Stale sessions reloaded at once after a plugin update: the daemon calls back into the plugin for each. */
const RELOAD_CONCURRENCY = 4;

export class Runtime {
  private paseo: PaseoApi | null = null;
  private reconciled: Promise<void> | null = null;
  /** The first phase of reconcile (the runs picked up again): what hooks and RPCs wait for, with a budget. */
  private reconciledRuns: Promise<void> | null = null;
  private readonly busyManagers = new Set<string>();
  /** `run/step` whose agent is being created (the plugin's auto-start and the manager's start_step must not both create one). */
  private readonly startingSteps = new Set<string>();
  private readonly restricting = new Map<string, Promise<void>>();
  private readonly startingDeciders = new Map<string, Promise<void>>();
  private readonly refreshingScripts = new Map<string, number>();
  private readonly stepPromptBaselines = new Map<string, Map<string, {
    agentId: string; attempt: number; sessionId: string | null; preamble: string; material: StepPromptMaterial;
  }>>();
  /** `run/step` of a ready agent step the plugin could not start by itself, with why: left to the manager. */
  private readonly autoStartFailed = new Map<string, string>();
  private readonly workspaceRetries = new Map<string, {
    count: number;
    nextAt: number;
    timer: ReturnType<typeof setTimeout>;
  }>();
  /** `run/step/attempts/loop` of a ready step the manager was already told about (once, not on every tick). */
  private readonly toldReady = new Set<string>();
  /** Managers that handled a wake-up since they were last checked for compaction. */
  private readonly wokenManagers = new Set<string>();
  /** Managers of a run where a gate was decided since they were last checked for compaction. */
  private readonly gateManagers = new Set<string>();
  /** Serializes manager delivery and recovery, including sends already in flight. */
  private readonly recoveringManagers = new Set<string>();
  private readonly managerOperations = new Map<string, Promise<unknown>>();
  private managerOperation<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.managerOperations.get(runId) ?? Promise.resolve()).then(fn);
    const settled = next.catch(() => undefined);
    this.managerOperations.set(runId, settled);
    return next.finally(() => {
      if (this.managerOperations.get(runId) === settled) this.managerOperations.delete(runId);
    });
  }
  /**
   * Managers of a stage's previous batch: archived once their turn ends, and never woken
   * again (sending to an archived agent brings it back).
   */
  private readonly retiredManagers = new Set<string>();
  /** Managers whose retirement waits for the follow-ups of their batch's detached jobs (manager id -> batch run id). */
  private readonly heldManagers = new Map<string, string>();
  /** Reminders sent to a batch's manager about detached jobs without a follow-up (batch run id -> count). */
  private readonly followUpReminders = new Map<string, number>();
  /** Batch gates announced to the runs of their jobs, as "<batchId>/<gateId>". */
  private readonly batchGates = new Set<string>();
  /** Batch step attempts whose `settle` output was applied, as "<batchId>/<stepId>/<attempt>". */
  private readonly settledSteps = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** One timer per delayed step (`run/step/due`): runs the tick when its loop-back delay is over. */
  private readonly delayTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Silence checks of running agent steps, by agent id. */
  private readonly watches = new Map<string, ReturnType<typeof setTimeout>>();
  /** The daemon API of a step's host (ADR 2026-12-28-step-host). */
  private readonly hosts = new StepHosts(() => this.api());
  /** Starts and nudges under way in runs with a hosted step, in order: of two that share a checkout, the first goes on. */
  private readonly checkoutClaims: Array<{ key: string }> = [];
  /** Steps (`runId/stepId`) the plugin starts once the step that edits their checkout, the value, has ended. */
  private readonly checkoutWaits = new Map<string, string>();
  private readonly remotePermissions: RemotePermissions;
  private readonly remoteDeciders: RemoteDeciders;
  /** Prompts sent to each agent on another host: `count` changes when one leaves and when it arrived, `open` are on their way. */
  private readonly remoteSends = new Map<string, { count: number; open: number; /** Settles when the latest prompt left. */ last: Promise<void> }>();
  /** Turns of agents on another host that are being recorded: a nudge waits for that. */
  private readonly remoteEnds = new Map<string, Promise<void>>();
  /** Agents created on another host by this plugin instance, known here before (and after) their attempt is in the store. */
  private readonly remoteAgents = new Map<AgentKey, HostedAgent & { runId: string }>();
  /** Remote step agents whose turn the plugin is waiting for. */
  private readonly remoteWatches = new Set<string>();
  /** Agents being created on another host, by run: until the host answers, such an agent looks like an orphan. */
  private readonly remoteCreations = new Map<string, number>();
  /** The next try of a stop that its host did not confirm, by agent. */
  private readonly remoteStopRetries = new Map<string, ReturnType<typeof setTimeout>>();
  /** Agents that were to stop and got a new message since. */
  private readonly withdrawnStops = new Set<string>();
  /** Steps (`runId/stepId`) not started because of agents that may still work. */
  private readonly remoteBusy = new Map<string, { agents: Set<string>; until: number }>();
  /** Start reserves a run id and playbook snapshot for the worktree it creates. */
  private readonly reservations = new Map<string, Reservation[]>();
  /** Starts in a new workspace whose reservation does not exist yet (the workspace is still being created): key (project, playbook, canonical inputs) -> the run id it will have. */
  private readonly startsInFlight = new Map<string, { runId: string; projectId?: string | null; playbook?: Playbook }>();
  private readonly launchShutdown = new AbortController();
  private readonly launchJobs = new Map<string, LaunchJob>();
  private loadingLaunchJobs?: Promise<void>;
  private deferredTimer: ReturnType<typeof setInterval> | null = null;
  private readonly checkingDeferred = new Map<"run" | "check", Promise<void>>();
  private readonly launchJobChanges = new Map<string, Promise<unknown>>();
  private readonly runningLaunchJobs = new Map<string, Promise<StartedWorkspace>>();
  private readonly recoveringLaunches = new Map<string, string>();
  private readonly workspaceStarts = new Map<string, number>();
  /** `start_playbook` `request_id`s of the last 10 minutes: caller + id -> what that call is starting or started. */
  private readonly startRequests = new Map<string, { at: number; fingerprint: string; result: Promise<unknown> }>();
  /** Where isolated runs' worktrees live: `<plugin data>/worktrees/<runId>`. */
  readonly worktreesDir: string;
  /** Per-run copies of the scripts taken by `refresh_scripts`: `<dir>/run-scripts/<runId>`. */
  readonly runScriptsDir: string;
  /** Worktrees being created, which the orphan sweep must not touch. */
  private readonly creatingWorktrees = new Set<string>();
  /** Runs started from the panel for a busy agent: agent id → run ids, delivered when its turn ends. */
  private readonly pendingHandoffs = new Map<string, string[]>();
  /** Script steps in flight, by attempt id: the running check, or the timer of the next one. */
  /** Refill pass runs being created right now in this process (their reservation may not exist yet). */
  private readonly startingPasses = new Set<string>();
  private readonly scripts = new Map<string, { child: ChildProcess | null; next: ReturnType<typeof setTimeout> | null }>();
  /** What a script attempt's checks printed, by attempt id: the running check's live tail and the last few checks. In memory only; dropped when the attempt stops. */
  private readonly scriptLive = new Map<string, ScriptLive>();
  /** Admission checks (`queue.admit`) of the stages that have waiting jobs, by `<pipeline run>/<stage>`. */
  private readonly admissions = new Map<string, Admission>();
  /** Script attempts with `wake_on`, by attempt id. One bus listener serves all of them. */
  private readonly wakers = new Map<string, Waker>();
  /** Feedback a script attempt started with (after a goto), passed to each of its checks. */
  private readonly scriptFeedback = new Map<string, string>();
  /** Pipelines being created (with their workspace), by project and playbook. */
  private readonly creatingPipelines = new Map<string, Promise<Run>>();
  /** The plugin's own work (scripts, hand-offs, departures) runs one pass at a time; a call during a pass asks for another. */
  private ticking = false;
  private tickAgain = false;
  /** The archive phases run in their own single-flight loop, not in the tick: `archive_workspace` can take minutes and must not hold up the run phases. */
  private archiving = false;
  private archiveAgain = false;
  private archiveLoop: Promise<void> = Promise.resolve();
  private disposed = false;
  /** Workspaces with an `archive_workspace` call in flight in this process (one call per workspace, however many phases ask). */
  private readonly archivesInFlight = new Map<string, Promise<void>>();
  /** Calls that timed out and have not answered yet: not sent again while they are pending. */
  private readonly archiveCallsPending = new Set<string>();
  private readonly submittedArchives: SubmittedArchiveStore;
  /** Sessions opened with this load of the plugin's tools, and the reload of older ones (stale-sessions.ts). */
  readonly sessions: StaleSessions;
  /** Role deciders reminded once to decide, by agent id. */
  private readonly remindedDeciders = new Set<string>();
  /** Role deciders of closed gates already stopped, by agent id. */
  private readonly stoppedDeciders = new Set<string>();

  private readonly usageLedger: UsageLedger;
  private readonly usageLog: UsageLogWriter;
  private readonly projectManagerRegistry: ProjectPlaybooksManagerRegistry;
  /** ProjectPlaybooksManager agents that asked for a compaction (`save_decision_ledger` with `restart`) once their turn ends; those being compacted now (a `/compact` is running); finish notices held for a busy ProjectPlaybooksManager. */
  private readonly projectManagerCompactNext = new Set<string>();
  private readonly projectManagerCompacting = new Set<string>();
  /** The context size a ProjectPlaybooksManager was left at by its last compaction when that was still above the threshold: it is not compacted again until it grows well past that. */
  private readonly projectManagerCompactedAt = new Map<string, number>();
  /** Per project: the chain of ProjectPlaybooksManager creations, restarts and replacements, so two of them never overlap (at most one live ProjectPlaybooksManager per project). */
  private readonly projectManagerChains = new Map<string, Promise<unknown>>();
  /** Gates (runId:gateId) already put to each ProjectPlaybooksManager by an end-of-turn sweep, so a gate left for the human is not repeated every turn. */
  private readonly projectManagerSwept = new Map<string, Set<string>>();
  private readonly projectManagerHeld = new Map<string, string[]>();
  /** The subagents behind the finish notices held for each ProjectPlaybooksManager: their workspace archive starts once the notice is delivered. */
  private readonly projectManagerHeldAgents = new Map<string, string[]>();
  /** Agents seen opening with the label `flowly=summarizer`: Flowly may delete one before its turn-ended hook can read it. */
  private readonly flowlySummarizers = new Map<string, number>();
  private readonly subagentArchives: SubagentArchiveStore;
  private readonly subagentArchiveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly projectManagerOpening = new Map<string, Promise<{ projectId: string; workspaceId: string; agentId: string; created: boolean }>>();

  /** The event bus (bus.ts) and its first producer, the runs (oversight-events.ts). */
  readonly bus: EventBus;
  private readonly producer: OversightProducer;
  private eventScan: { startedAt: number } | null = null;
  private eventsTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly store: RunStore,
    private readonly options: { dataDir?: string; /** Tests: how long a gate decider on another host may take. */ remoteDeciderMs?: number; /** Tests: between two reads of a remote step agent that failed (default 5 s). */ remoteRetryMs?: number; /** Tests: how long a host may stay out of reach while its agent works (default 5 min). */ remoteGiveUpMs?: number; /** Tests: the pauses before a step is started again whose host did not take it. */ remoteStartPausesMs?: readonly number[]; /** Tests: how long a host may take to create an agent (default 2 min). */ remoteCreateMs?: number; /** Tests: how long an earlier agent has to stop before another one starts (default 15 s), and the pauses between two tries of a stop. */ remoteStopMs?: number; remoteStopPausesMs?: readonly number[]; /** Tests: the least time an attempt on another host waits for tokens (default 60 s). */ remoteWaitMinMs?: number; /** Tests: between two looks at the subagents of a remote step agent (default 15 s). */ remoteScanMs?: number; debounceMs?: number; pollMs?: number; /** Tests: period of the idle cleanup tick (default 10 min). */ cleanupIntervalMs?: number; wakeGapMs?: number; /** Tests: how long a failed run's worktree is kept (default 24h). */ failedRetentionMs?: number; /** Tests: the used fraction of the volume holding the worktrees. */ diskUsedFraction?: (dir: string) => Promise<number>; admissionTimeoutMs?: number; /** How long one archive_workspace call is awaited (default 30 s, or PLAYBOOKS_ARCHIVE_TIMEOUT_MS). */ archiveTimeoutMs?: number; /** Tests: false keeps the old manual flow (the plugin starts no ready agent step by itself). */ autoStartAgents?: boolean; /** Tests: the grace period of a ProjectPlaybooksManager subagent's workspace archive when the project sets none. */ subagentArchiveAfterMs?: number; /** Tests: the open PRs of a project (default: `gh pr list`). */ listOpenPrs?: (dir: string, repo: string | null) => Promise<OpenPr[]>; /** Tests: the checks a base branch's ruleset requires (default: `gh api`). */ rulesetChecks?: (repo: string, base: string) => Promise<string[]>; /** Tests: sessions reloaded at once after a plugin update (default 4). */ reloadConcurrency?: number; /** Tests: pause after each reload (default 20 ms). */ reloadPauseMs?: number; /** Tests: debounce of the immediate re-check of held runs when capacity frees (default 250 ms). */ limitKickMs?: number; stepReadinessMs?: number; workspaceRetryDelaysMs?: readonly number[] } = {},
    private readonly discovery?: StepDiscovery,
  ) {
    const dir = options.dataDir ?? path.dirname(store.dir);
    this.worktreesDir = path.join(dir, "worktrees");
    this.runScriptsDir = path.join(dir, "run-scripts");
    this.sessions = new StaleSessions(path.join(dir, "sessions.json"));
    this.remotePermissions = new RemotePermissions({
      store,
      hosts: this.hosts,
      attempt: (runId, stepId, agentId) => {
        const host = this.store.get(runId)?.steps[stepId]?.attempts.at(-1)?.host;
        return host ? this.remoteAttempt(runId, stepId, hostedKey({ agentId, host })) : null;
      },
      isNew: (agent) => this.isNewHosted(agent),
      stopping: () => this.disposed,
      tick: () => this.tick(),
      tellManager: async (runId, line) => {
        if (isManagerless(this.store.get(runId)!)) return;
        await this.enqueue(runId, [line]);
        await this.deliver(runId);
      },
      giveUp: (runId, stepId, agent, why) => this.recordRemoteEnd(hostedKey(agent), () => this.failRemoteStep(runId, stepId, hostedKey(agent), why)),
      confirmMs: options.remoteRetryMs,
      scanMs: options.remoteScanMs,
    });
    this.remoteDeciders = new RemoteDeciders({
      store,
      stopping: () => this.disposed,
      read: (host, agentId) => this.readRemoteTurn(host, agentId, () => undefined),
      send: async (host, agentId, prompt) => this.hosts.api(host).then((api) => api.agents.ref(agentId).send(prompt)).then(() => true, () => false),
      recordUsage: async (runId, gateId) => {
        const gate = this.store.get(runId)?.gates.find((candidate) => candidate.id === gateId);
        if (gate?.remoteDecider && gate.deciderAgentId) {
          await this.recordRemoteUsage({ runId, host: gate.remoteDecider.host, agentId: gate.deciderAgentId, kind: "decider", stepId: gate.stepId, role: gate.decider.role ?? null, attempt: null }, (run, add) => {
            const live = run.gates.find((candidate) => candidate.id === gateId);
            if (live) live.usage = add(live.usage);
          });
        }
      },
      settle: async (runId, gateId, host, agentId, owed) => {
        const agent = (await this.hosts.api(host)).agents.ref(agentId);
        const found = await findPrompt(agent as never, owed);
        if (found === "there") await this.clearDeciderOwed(runId, gateId);
        if (found !== "missing" || isPaused(this.store.get(runId)!)) return null;
        try {
          await agent.send(owed.text);
        } catch (error) {
          if (refusedByHost(error)) return hostFailure(host, "did not take the question", error);
          throw error;
        }
        await this.clearDeciderOwed(runId, gateId, true);
        return null;
      },
      decide: (runId, gateId, decision) => this.decideAsRole(runId, gateId, decision).then(() => null, (error: unknown) => {
        if (error instanceof UserError || error instanceof engine.EngineError) return hostText(error.message, HOST_ERROR_MAX);
        throw error;
      }),
      escalate: (runId, gateId, reason) => this.escalate(runId, gateId, reason),
      finish: async (runId, gateId, agentId) => {
        const run = this.store.get(runId);
        const gate = run?.gates.find((candidate) => candidate.id === gateId);
        if (!run || !gate?.remoteDecider || this.stoppedDeciders.has(deciderAgent(gate)!) || engine.stepDef(run, gate.stepId).archiveAgents === false) return;
        this.stoppedDeciders.add(deciderAgent(gate)!);
        await this.stopRemoteAgent(agentId, { host: gate.remoteDecider.host, runId }, true);
      },
      reminder: (runId, gateId, problem) => {
        const run = this.store.get(runId)!;
        const gate = run.gates.find((candidate) => candidate.id === gateId)!;
        // The gate again: after a restart of the plugin the first message may never have been sent.
        return `[playbooks] Your turn ended without a usable decision for gate "${gateId}": ${problem}.\n\n${remoteDeciderPrompt(run, gate, choicesOfGate(gate, engine.stepDef(run, gate.stepId)))}`;
      },
      pause: () => this.remotePause(),
      giveUpMs: options.remoteGiveUpMs ?? REMOTE_GIVE_UP_MS,
      limitMs: options.remoteDeciderMs,
    });
    this.usageLedger = new UsageLedger(path.join(dir, "agent-usage.json"));
    this.usageLog = new UsageLogWriter(path.join(dir, USAGE_DIR));
    void this.usageLog.logSize();
    this.projectManagerRegistry = new ProjectPlaybooksManagerRegistry(path.join(dir, "project_manager.json"));
    this.subagentArchives = new SubagentArchiveStore(path.join(dir, "project_manager-archive.json"));
    this.submittedArchives = new SubmittedArchiveStore(path.join(dir, "workspace-archive-submitted.json"));
    this.bus = new EventBus({ events: path.join(dir, "events.json"), subscriptions: path.join(dir, "subscriptions.json"), pending: path.join(dir, "pending-events.json") }, { debounceMs: options.debounceMs, lineage: id => runTreeIds(id, key => this.store.get(key)) });
    registerOversightTypes(this.bus);
    // Pipeline batches deliberately omit ordinary run.* events. Keep those subscriptions unchanged.
    store.onChange((before, after) => {
      if (!after.batch) return;
      const held = (run: Run) => Boolean(isPaused(run) || run.rateHold);
      if (before.status === after.status && held(before) === held(after)) return;
      void this.bus.emit("batch.changed", { runId: after.id, pipelineId: after.batch.pipelineId, status: after.status, held: held(after) },
        { runId: after.id, source: "pipelines" }).catch(error => console.error("[playbooks] batch notification failed", error));
    });
    for (const def of JOB_TYPES) this.bus.register(def);
    for (const def of FANOUT_TYPES) this.bus.register(def);
    // The jobs of a pipeline: committed mutations become the public job.* events (job-events.ts), in order.
    let jobEvents: Promise<unknown> = Promise.resolve();
    store.onEvents((run, events) => {
      for (const event of publicJobEvents(run, events)) {
        if (run.managerAgentId && ["job.failed", "job.escalated", "job.followup_pending"].includes(event.type)) {
          jobEvents = jobEvents.then(async () => {
            await this.enqueue(run.id, [`${event.type} · job ${event.payload.jobId} · stage ${event.payload.stage ?? "-"} · batch ${event.payload.batchRunId ?? "-"}. Check get_run for outstanding decisions and follow-ups.`]);
            await this.deliver(run.id);
          }).catch(error => console.error("[playbooks] job notification failed", error));
        }
        jobEvents = jobEvents.then(() => this.bus.emit(event.type, event.payload, { runId: run.id, source: "pipelines" })).catch((error: unknown) => console.error(`[playbooks] could not emit ${event.type}:`, errorText(error)));
      }
    });
    // A step attempt ended: one small row in the usage log, so the turn rows can be classified afterwards (never edited).
    store.onChange((before, after) => {
      for (const [stepId, state] of Object.entries(after.steps)) {
        for (const attempt of state.attempts) {
          if (attempt.endedAt === null) continue;
          const was = before.steps[stepId]?.attempts.find((candidate) => candidate.n === attempt.n);
          if (was?.endedAt === attempt.endedAt) continue;
          void this.usageLog.append({ v: 1, type: "attempt_end", ts: attempt.endedAt, agentId: attempt.agentId, runId: after.id, step: stepId, attempt: attempt.n, outcome: attempt.outcome ?? attempt.report?.outcome ?? attempt.turnEnd ?? "ended" });
        }
      }
    });
    // Nothing is asked of the agents of an ended run on other hosts once they stopped.
    store.onChange((before, after) => {
      if (after.version !== HOSTED_RUN_VERSION || isActive(after) || after.remoteStops) return;
      if (isActive(before) || before.remoteStops || before.archivedAt !== after.archivedAt) this.forgetRemote(after);
    });
    // Capacity freed (a run ends or is archived, a step ends): held and paused runs are looked at again at once, not at the next 15 s timer.
    store.onChange((before, after) => {
      const running = (run: Run) => Object.values(run.steps).filter((state) => state.status === "running").length;
      if (!isActive(after) || after.archivedAt) this.stepPromptBaselines.delete(after.id);
      if (before.status !== after.status && isTerminal(after.status)) this.wakeDeferredStarts();
      if (isActive(before) && !isActive(after)) this.wakeDependents(after.id);
      // A run entering or leaving a dependency wait gives back or takes a place in the playbook cap (rate-limit.ts admittedRunIds).
      if ((runDependencyWait(before) === null) !== (runDependencyWait(after) === null)) this.kickLimits();
      if ((isActive(before) && !isActive(after)) || (!before.archivedAt && after.archivedAt) || running(after) < running(before) || before.priorityOverride !== after.priorityOverride) this.kickLimits();
    });
    // A step that shared a checkout with a waiting one ended (only runs with a hosted step ever wait).
    store.onChange((before, after) => {
      if (this.checkoutWaits.size === 0 && this.remoteBusy.size === 0) return;
      if (!isActive(after)) for (const waits of [this.checkoutWaits, this.remoteBusy]) for (const key of [...waits.keys()]) if (key.startsWith(`${after.id}/`)) waits.delete(key);
      for (const [id, state] of Object.entries(before.steps)) if (state.status === "running" && after.steps[id]?.status !== "running") this.retryCheckoutWaits(`${after.id}/${id}`);
    });
    // Script steps with `wake_on` (script-wake.ts logic below): an internal listener, not an agent subscription.
    this.bus.onEmit((event) => {
      this.wakeScripts(event);
      this.wakeAdmissions(event);
    });
    this.bus.registerNotifier("agent", this.agentNotifier());
    this.producer = new OversightProducer(this.bus);
  }

  /**
   * Sends a subscription's events as a plain-text message to its agent; an archived or missing
   * agent is "gone". With `delivery: "idle"` (the default) a message waits ("held") while the agent
   * is in a turn, so it never lands in the middle of one (an interactive question, say), and goes
   * out as one message once the turn ends. The plugin's send is not an agent's, so on an idle agent
   * it starts a normal turn. Busy is `busyManagers` (turn hooks, sends the plugin made), and for an
   * agent we have not seen yet (after a restart) its status.
   */
  private agentNotifier(): Notifier {
    return {
      deliver: async (subscription: Subscription, _events: BusEvent[], text: string) => {
        const id = subscription.sink.target;
        const root = subscription.filter.treeRunId;
        const managerRun = this.store.list().find((run) => (!root || run.id === root) &&
          (run.managerAgentId === id || run.managerRecoveries.some((entry) => entry.from === id)));
        const suppressed = () => {
          const owner = managerRun && this.store.get(managerRun.id);
          return (owner && (owner.managerAgentId !== id || owner.managerQuotaBlockedId === id))
            || this.store.list().some((run) => isPaused(run) && run.providerSafetyStop?.agentId === id);
        };
        if (suppressed()) return "held";
        const steer = subscription.delivery === "steer";
        if (!steer && this.busyManagers.has(id)) return "held";
        const agent = await this.api().agents.ref(id).refresh().catch(() => null);
        if (!agent || agent.agent.archivedAt) {
          console.warn(`[playbooks] dropping event subscriptions of ${id}: agent ${agent ? "is archived" : "no longer exists"}`);
          return "gone";
        }
        if (!steer && agent.agent.status === "running") {
          this.busyManagers.add(id);
          return "held";
        }
        if (!steer) this.busyManagers.add(id);
        try {
          if (managerRun) {
            const delivered = await this.managerOperation(managerRun.id, async () => {
              if (suppressed()) return false;
              await this.api().agents.ref(id).send(text, { activeTurnBehavior: "steer" });
              return true;
            });
            if (!delivered) return "held";
          } else await this.api().agents.ref(id).send(text, { activeTurnBehavior: "steer" });
        } catch (error) {
          if (!steer) this.busyManagers.delete(id);
          throw error;
        }
        return "delivered";
      },
    };
  }

  // ---------------------------------------------------------------- lifecycle

  /** Repairs only committed handoffs; startup never guesses that a live manager needs replacement. */
  private async reconcileManagerSubscriptions(): Promise<void> {
    for (const run of this.store.list()) {
      for (const recovery of run.managerRecoveries) await this.bus.rebindOwner(recovery.from, run.managerAgentId);
    }
  }

  /**
   * The plugin's own long-lived client. A hook or RPC `context.paseo` closes when its handler returns, so
   * it cannot serve the timers, the caches and the runs that outlive it. Call before the first `attach`.
   */
  useDaemonApi(paseo: PaseoApi): void {
    this.paseo = paseo;
  }

  /** Every hook, tool and RPC context hands us the daemon API; the first one triggers reconcile. */
  attach(paseo: PaseoApi): Promise<void> {
    this.paseo ??= paseo;
    if (!this.reconciled) {
      this.reconciledRuns = this.reconcileManagerSubscriptions().then(() => this.reconcileRuns()).catch((error) => console.error("[playbooks] reconcile failed:", error));
      this.wakeDeferredStarts();
      this.deferredTimer = setInterval(() => this.wakeDeferredStarts(), 15_000);
      this.reconciled = this.reconciledRuns
        .then(() => this.reconcileSweeps())
        .catch((error) => console.error("[playbooks] reconcile failed:", error))
        .then(() => this.reloadStaleSessions())
        .catch((error) => console.error("[playbooks] stale session reload failed:", errorText(error)))
        .then(() => this.reconcileProjectPlaybooksManagers())
        .catch((error) => console.error("[playbooks] ProjectPlaybooksManager duplicate check failed:", errorText(error)))
        .then(() => this.rearmSubagentArchives())
        .catch((error) => console.error("[playbooks] could not re-arm the pending subagent workspace archives:", errorText(error)));
    }
    if (!this.eventsTimer) {
      this.eventsTimer = setInterval(() => void this.watchEvents().catch((error) => console.error("[playbooks] event watch failed:", errorText(error))), this.options.pollMs ?? 2000);
      (this.eventsTimer as unknown as { unref?: () => void }).unref?.();
    }
    if (!this.limitTimer) {
      // Held runs are looked at again while any is held (a quota ceiling catches up with time, a backoff ends).
      this.limitTimer = setInterval(() => {
        void this.syncProviderUsage();
        if (this.store.list().some((run) => run.rateHold || (isActive(run) && run.managerQuotaBlockedId !== null && run.managerQuotaBlockedId === run.managerAgentId))) void this.tick().catch((error) => console.error("[playbooks] tick for held runs failed:", errorText(error)));
      }, 15_000);
      (this.limitTimer as unknown as { unref?: () => void }).unref?.();
    }
    if (!this.cleanupTimer) {
      // Idle daemon: nothing else ticks, so the cleanup phases (kept worktrees, aged workspaces) run on a slow timer (ADR 2026-12-01-cleanup-violation-keeps-and-timer).
      this.cleanupTimer = setInterval(() => void this.tick().catch((error) => console.error("[playbooks] periodic cleanup tick failed:", errorText(error))), this.options.cleanupIntervalMs ?? CLEANUP_INTERVAL_MS);
      (this.cleanupTimer as unknown as { unref?: () => void }).unref?.();
    }
    return this.reconciled;
  }

  /**
   * The entry point of hooks and RPCs: starts reconcile if needed and waits only for its first phase
   * (runs picked up again), for at most `budgetMs`. The worktree sweep, the first tick and the reload
   * of stale sessions run on in the background: a hook or the panel never waits for them, which took
   * minutes after a plugin update and made every hook and RPC time out.
   */
  async enter(paseo: PaseoApi, budgetMs = 3_000): Promise<void> {
    void this.attach(paseo);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, budgetMs);
      (timer as unknown as { unref?: () => void }).unref?.();
    });
    try {
      await Promise.race([this.reconciledRuns, budget]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The usage of other hosts, by `serverId`. */
  private readonly hostUsage = new Map<string, UsageCache>();
  /** Provider usage of the host (`providers.listUsage`): shared by every run, read at most once at a time and reused for a short while. */
  private readonly usage = new UsageCache(async () => (await this.api().providers.listUsage()) as unknown as UsageSnapshot);
  /** Quota pacing of playbook steps: provider usage readings with their freshness, backoff and "continue anyway" overrides. */
  private readonly pacer = new QuotaPacer(
    async () => (await this.api().providers.listUsage()) as unknown as UsageSnapshot,
    (changes) => {
      try {
        this.observeUsage(changes);
      } catch (error) {
        console.error("[playbooks] could not attribute quota usage:", errorText(error));
      }
      void this.syncProviderUsage();
      void this.tick().catch((error) => console.error("[playbooks] tick after a quota read failed:", errorText(error)));
    },
    Date.now,
    () => void this.syncProviderUsage(),
  );
  /** Providers whose usage reading is unavailable, with the `since` announced (provider.usage_unavailable): memory only, a restart announces again at most once. */
  private readonly usageAnnounced = new Map<string, { since: string; reason: string }>();
  /** What steps cost in quota per playbook, measured from the usage readings (ADR 2026-11-20-dynamic-rate-limits); kept in a file. */
  private readonly costs = new CostHistory(path.join(pluginDataDir(), "rate-history.json"));
  /** The limits switched off per project from the Burn rate limiting and Off hours tabs (ADR 2026-12-01-project-limit-switches); kept in a file. */
  private readonly limitSwitches = new LimitSwitches(path.join(pluginDataDir(), "limit-switches.json"));
  /** Quota that started work has yet to use, per run: est − spent counts against the headroom until the readings catch up. */
  /** Runs whose reservation was released at a gate: null while they wait, the instant they came back after. In memory (a restart forgets the precedence, not the release). */
  private readonly gateReleasedRuns = new Map<string, number | null>();
  private readonly reservedQuota = new Map<string, { runId: string; est: Record<string, number>; spent: Record<string, number>; at: number; endedAt: number | null }>();
  /** The quota points each running or just ended agent attempt has been measured to use so far, folded into `costs` when it ends. */
  private readonly attemptUse = new Map<string, { playbookId: string; provider: string; points: Record<string, number>; ms: Record<string, number> }>();
  private readonly warnedUnreported = new Set<string>();
  private rateConfig: { at: number; value: QuotaLimitsLayer } | null = null;
  private limitTimer: ReturnType<typeof setInterval> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  /** Usage skips already written to a run's log (`run|target|window|reset`), so a skip is logged once. */
  private readonly usageLogged = new Set<string>();
  /** Workspace lookups by id: one fetch of the daemon's list serves every id (the SDK's `ref().refresh()` fetched it per call). */
  private readonly workspaces = new WorkspaceLookup(() => fetchAllWorkspaces(this.api()));

  /** The targets (`provider/model`) whose provider's usage is at the playbook's threshold now, with the window that blocks them. Empty when `providers.usage.check` is off or usage cannot be read. */
  private async usageBlocks(playbook: Pick<Playbook, "usageCheck" | "usageThreshold">, targets: Array<{ provider: string; model?: string | undefined }>): Promise<Map<string, UsageBlock>> {
    const blocks = new Map<string, UsageBlock>();
    if (!playbook.usageCheck || targets.length === 0) return blocks;
    const snapshot = await this.usage.read();
    for (const { provider, model } of targets) {
      const block = usageBlock(snapshot, provider, model, playbook.usageThreshold);
      if (block) blocks.set(`${provider}/${model}`, block);
    }
    return blocks;
  }

  /** Writes a `provider_usage_skip` line for a target skipped by usage (once per target and window reset) and returns the text for the manager. */
  private async noteUsageSkip(run: Run, stepId: string | null, target: string, block: UsageBlock): Promise<string> {
    const text = `${target} skipped: ${block.window} at ${Math.round(block.usedPct)}% of its limit${block.resetsAt ? `, resets ${new Date(block.resetsAt).toLocaleString()}` : ""}`;
    const key = `${run.id}|${target}|${block.window}|${block.resetsAt}`;
    if (!this.usageLogged.has(key)) {
      this.usageLogged.add(key);
      await this.store.mutate(run.id, (current) => engine.noteEvent(current, "provider_usage_skip", stepId, text, nowIso())).catch(() => undefined);
    }
    return text;
  }

  private api(): PaseoApi {
    if (!this.paseo) throw new Error("Paseo API not attached yet");
    return this.paseo;
  }

  /** Stops timers and scripts; resolves once the run files written in flight are on disk, after which nothing is written. */
  dispose(): Promise<void> {
    this.disposed = true;
    this.launchShutdown.abort();
    if (this.deferredTimer) clearInterval(this.deferredTimer);
    this.deferredTimer = null;
    for (const { timer } of this.workspaceRetries.values()) clearTimeout(timer);
    this.workspaceRetries.clear();
    this.sessions.stop();
    if (this.eventsTimer) clearInterval(this.eventsTimer);
    this.eventsTimer = null;
    if (this.limitTimer) clearInterval(this.limitTimer);
    this.limitTimer = null;
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    this.cleanupTimer = null;
    for (const timer of [...this.timers.values(), ...this.watches.values()]) clearTimeout(timer);
    this.timers.clear();
    this.watches.clear();
    for (const timer of this.delayTimers.values()) clearTimeout(timer);
    this.delayTimers.clear();
    for (const timer of this.subagentArchiveTimers.values()) clearTimeout(timer);
    this.subagentArchiveTimers.clear();
    for (const timer of this.remoteStopRetries.values()) clearTimeout(timer);
    this.remoteStopRetries.clear();
    for (const id of [...this.scripts.keys()]) this.stopScript(id);
    if (this.limitKick) clearTimeout(this.limitKick);
    return Promise.all([Promise.allSettled(this.checkingDeferred.values()), this.archiveLoop.then(() => this.store.close()), this.bus.close(), this.hosts.dispose(), this.sessions.flush(), this.usageLedger.flush(), this.usageLog.flush()]).then(() => undefined);
  }

  /**
   * After a (re)start: re-arm timeouts, ask step agents whose turn the restart cut to carry on,
   * treat the ones that cannot as lost, wake idle managers of stalled runs, flush wake-ups.
   */
  private async reconcileRuns(): Promise<void> {
    // Finish committed stops before resuming any workers (including fan-out children).
    for (const run of this.store.list()) {
      if (run.status !== "canceled" || !run.cancellationCleanup) continue;
      try {
        await this.applyEffects(run.id, this.cleanupOf(run, run.cancellationCleanup), "recover");
        await this.finishCancellation(run.id);
      } catch (error) {
        console.error(`[playbooks] recovery of cancellation cleanup for ${run.id} failed:`, errorText(error));
      }
    }
    for (const run of this.store.list()) {
      for (const stop of run.remoteStops ?? []) this.tryRemoteStop(run.id, stop);
    }
    // Logged before anything ticks: a step found ready now was dropped by the previous plugin process.
    await this.logRecoveredSteps().catch((error) => console.error("[playbooks] recovery log failed:", errorText(error)));
    for (const run of this.store.list()) {
      try {
        await this.reconcileRun(run);
      } catch (error) {
        // One damaged run must not stop the others from being picked up again.
        console.error(`[playbooks] reconcile of ${run.id} failed:`, errorText(error));
      }
    }
    // Batch gates open before the restart were announced then: only their decisions are left to tell.
    for (const run of this.store.list()) {
      if (!run.batch || isTerminal(run.status)) continue;
      for (const gate of run.gates) if (gate.status === "pending") this.batchGates.add(`${run.id}/${gate.id}`);
    }
  }

  /** The slow second phase of reconcile: removing orphan worktrees, permissions, admission, the first tick. Nothing waits for it. */
  private async reconcileSweeps(): Promise<void> {
    await this.sweepWorktrees().catch((error) => console.error("[playbooks] worktree sweep failed:", errorText(error)));
    await this.sweepPermissions(true).catch((error) => console.error("[playbooks] permission sweep failed:", errorText(error)));
    await this.admitQueued().catch((error) => console.error("[playbooks] admission after reconcile failed:", errorText(error)));
    await this.tick().catch((error) => console.error("[playbooks] tick after reconcile failed:", errorText(error)));
  }

  private async reconcileRun(run: Run): Promise<void> {
    {
      if (run.status === "boarding" || (isPipeline(run) && !isTerminal(run.status) && (run.playbook.singleton?.stages.length ?? 0) === 0)) {
        // Boarding runs and singleton runs of v0.30.0 were replaced by pipelines.
        await this.failRun(run.id, "singleton runs of v0.30.0 were replaced by pipelines; hand the job off again");
        return;
      }
      if (!isActive(run) || isPipeline(run)) return;
      // A run with no manager (manager.mode: none) cannot lose one: the plugin resumes it below and through its tick.
      if (!isManagerless(run)) {
        const manager = await this.api().agents.ref(run.managerAgentId).refresh().catch(() => null);
        if (!manager || manager.agent.archivedAt) {
          if (run.callerManagerId === run.managerAgentId) {
            // Preserve a caller-owned run for explicit adoption if the conversation disappeared offline.
            if (manager?.agent.archivedAt) await this.adoptOrphanedRun(run.id, null);
            return;
          }
          await this.failManagerLost(run.id, "manager lost", `manager ${run.managerAgentId} ${manager ? "was archived" : "no longer exists"} before the daemon started: the plugin was not running to see who archived it`, null);
          return;
        }
        if (manager.agent.status === "running") this.busyManagers.add(run.managerAgentId);
      }
      if (run.version === HOSTED_RUN_VERSION) void this.recoverOrphans(run.id);
      for (const [stepId, state] of Object.entries(run.steps)) {
        if (state.status !== "running") continue;
        const attempt = state.attempts.at(-1)!;
        if (isScriptAttempt(attempt.agentId)) {
          // Checks are idempotent: the one cut by the restart runs again.
          this.armTimeout(run, stepId);
          this.runCheck(run.id, stepId, attempt.agentId, "first");
          continue;
        }
        if (isHandoffAttempt(attempt.agentId) || isFanoutAttempt(attempt.agentId)) {
          // Its job or its children wait in run state: only its timeout needs arming again (the scan follows the children).
          this.armTimeout(run, stepId);
          continue;
        }
        if (attempt.waiting) {
          this.armWait(run, stepId);
          continue;
        }
        if (isUnstartedAttempt(attempt.agentId)) {
          await this.onStepTurnEnded(run.id, attempt.agentId, "failed");
          continue;
        }
        if (attempt.host) {
          // This daemon's restart did not cut a turn on another host: wait for it again, or read what it finished meanwhile. Its
          // deadline may have passed since: it counts once the host says that the agent still works.
          this.watchRemoteStep(run.id, stepId, attemptAgent(attempt), { armTimeout: true });
          continue;
        }
        const agent = await this.api().agents.ref(attempt.agentId).refresh().catch(() => null);
        if (agent?.agent.status === "running") {
          this.armTimeout(run, stepId);
          continue;
        }
        // The restart cut its turn: carry on in the same conversation rather than start over.
        if (agent && !agent.agent.archivedAt && !attempt.report && (await this.resumeStep(run.id, stepId, attempt.agentId, attempt.n))) continue;
        await this.onStepTurnEnded(run.id, attempt.agentId, "lost");
      }
      // A report the restart cut between its recording and its application: applied now, or left reported for the manager.
      for (const [stepId, state] of Object.entries(this.store.get(run.id)!.steps)) {
        if (state.status === "reported") await this.autoCompleteReport(run.id, stepId);
      }
      await this.settleScripts(run.id);
      await this.reconcileDeciders(run.id);
      await this.wakeStalledManager(run.id);
      await this.deliver(run.id);
    }
  }

  /**
   * A step the plugin starts itself (fan-out, hand-off, script) found ready and not started at plugin start: its start was
   * dropped (a failure between the state change and the start). Logged as step_recovered; the tick that ends reconcile starts it, once (the start
   * re-checks the step is still ready inside the run's mutation, so it is never started twice).
   */
  private async logRecoveredSteps(): Promise<void> {
    for (const run of this.store.list()) {
      if (!isActive(run) || isPaused(run) || isPipeline(run)) continue;
      const stuck = [...engine.readyFanouts(run), ...engine.readyHandoffs(run), ...engine.readyScripts(run)];
      if (stuck.length === 0) continue;
      await this.store.mutate(run.id, (current) => {
        for (const stepId of stuck) if (current.steps[stepId]?.status === "ready") engine.noteEvent(current, "step_recovered", stepId, "ready and not started when the plugin started: starting it now", nowIso());
      }).catch((error) => console.error(`[playbooks] could not log the recovery of ${run.id}:`, errorText(error)));
    }
  }

  /** A replacement or resumed worker can run the original instructions again.
   * Check the actual checkout after async setup, then the live decision before send. */
  private async sendStepContinuation(runId: string, stepId: string, agentId: string, send: () => Promise<unknown>): Promise<void> {
    const run = this.store.get(runId)!;
    const receipt = engine.requireReview(run, stepId, nowIso(), true);
    if (receipt) {
      const checkout = await checkoutSnapshot(engine.workDir(run));
      const latest = this.store.get(runId)!;
      const access = engine.requireReview(latest, stepId, nowIso(), true);
      if (checkout !== receipt.revision + "\n" || access?.fingerprint !== receipt.fingerprint
        || engine.workDir(latest) !== engine.workDir(run) || !isActive(latest) || isPaused(latest)
        || latest.steps[stepId]?.status !== "running" || engine.currentAttempt(latest, stepId)?.agentId !== agentId
        || engine.currentAttempt(latest, stepId)?.n !== engine.currentAttempt(run, stepId)?.n) {
        throw new UserError("Checkout or authorization changed before continuation. Repeat review.");
      }
    }
    await send();
  }

  private guardDispatch(runId: string, stepId: string, agentId: string, attemptNo: number) {
    const run = this.store.get(runId);
    if (!run) throw new UserError("Unknown run before dispatch");
    guardPlanning(run, stepId);
    if (!run.planningOnly && !run.steps[stepId]?.attempts.at(-1)?.reviewReceipt) return;
    const state = run.steps[stepId];
    if (state?.status !== "running" || state.attempts.at(-1)?.agentId !== agentId || state.attempts.at(-1)?.n !== attemptNo) {
      throw new UserError("Guarded step: stale dispatch");
    }
  }

  /** A model move and provider failover can race for the same attempt. Both
   * must still own the original agent inside the serialized mutation. */
  private async replaceAttemptAgent(runId: string, stepId: string, previous: Attempt, replacement: string, change: (run: Run) => void) {
    try {
      await this.store.mutate(runId, current => {
        if (current.planningOnly || previous.reviewReceipt) {
          const state = current.steps[stepId];
          const live = state?.attempts.at(-1);
          if (!live || live.n !== previous.n || live.agentId !== previous.agentId || live.report ||
            (state?.status !== "running" && state?.status !== "reported")) throw new UserError("Guarded step: stale replacement");
        }
        change(current);
      });
      this.guardDispatch(runId, stepId, replacement, previous.n);
    } catch (error) {
      // On its own host: a run that was canceled meanwhile no longer knows where the new agent is.
      if (previous.host) await this.stopRemoteAgent(replacement, { host: previous.host, runId }, true);
      else await this.archiveStepAgent(replacement).catch(() => undefined);
      throw error;
    }
    this.clearTimeout(attemptAgent(previous));
  }

  /** Asks a step agent whose turn a daemon restart cut to carry on. Returns false if it could not be sent. */
  private async resumeStep(runId: string, stepId: string, agentId: string, attemptNo: number): Promise<boolean> {
    try {
      const run = this.store.get(runId);
      const attempt = run?.steps[stepId]?.attempts.at(-1);
      this.guardDispatch(runId, stepId, agentId, attemptNo);
      const message = resumeAfterRestart(stepId);
      await this.sendStepContinuation(runId, stepId, agentId, () =>
        this.api().agents.ref(agentId).send(run && attempt?.reportToken
          ? withPreamble(`${message}\n\n${attempt.prompt}`, run) : message));
    } catch (error) {
      console.error(`[playbooks] could not resume step "${stepId}" of ${runId}:`, errorText(error));
      return false;
    }
    await this.store.mutate(runId, (current) => engine.markResumed(current, stepId, nowIso()));
    this.armTimeout(this.store.get(runId)!, stepId);
    return true;
  }

  /**
   * A manager whose turn a daemon restart cut may have already read its last wake-up, so nothing
   * would wake it again. When its run waits on it (steps ready or reported, none running, no gate
   * open, no wake-up already queued) and it is idle, queue a note telling it to carry on.
   */
  private async wakeStalledManager(runId: string): Promise<void> {
    const run = this.store.get(runId);
    if (!run || isPipeline(run) || isManagerless(run) || !isActive(run) || isPaused(run) || run.inbox.length > 0 || this.busyManagers.has(run.managerAgentId)) return;
    const steps = Object.entries(run.steps);
    if (steps.some(([, state]) => state.status === "running")) return;
    if (run.gates.some((gate) => gate.status === "pending")) return;
    const withStatus = (status: string) => steps.filter(([, state]) => state.status === status).map(([id]) => id);
    // Ready agent steps start by themselves right after this (tick); the manager is told of the ones it must start.
    const ready = withStatus("ready").filter((id) => !engine.autoStarts(run, id) && engine.stepDef(run, id).kind !== "script" && engine.stepDef(run, id).kind !== "handoff" && engine.stepDef(run, id).kind !== "fanout");
    const reported = withStatus("reported");
    if (ready.length === 0 && reported.length === 0) return;
    await this.enqueue(runId, [managerAfterRestart(ready, reported)]);
  }

  // ---------------------------------------------------------------- lookups

  allRuns(): Run[] {
    return this.store.list();
  }

  runsOfManager(agentId: string): Run[] {
    return this.store.list().filter((run) => run.managerAgentId === agentId);
  }

  private hasActiveSibling(run: Run): boolean {
    return this.runsOfManager(run.managerAgentId).some(other => other.id !== run.id && isActive(other));
  }

  activeRunOfManager(agentId: string): Run | undefined {
    // Unscoped permission requests and questions cannot be attributed to an arbitrary sibling.
    const active = this.runsOfManager(agentId).filter(run => isActive(run) && !isPipeline(run));
    return active.length === 1 ? active[0] : undefined;
  }

  // ---------------------------------------------------------------- tool permission requests (permissions.on_request)

  /** Requests already handled (`agentId/requestId`), so a hook and a sweep never answer one twice. */
  private readonly permissionsHandled = new Set<string>();

  /** The run an agent belongs to and where to put its request: its step, or "manager". Subagents count through their parents. */
  private async permissionOwner(agent: { id: string; parentAgentId: string | null }): Promise<{ run: Run; stepId: string; who: string; /** The agent of the run: the one that asks, or the parent it was found by. */ agent: AgentKey } | null> {
    for await (const { key, depth } of this.lineage(agent)) {
      const own = this.ownedPlace(key);
      if (own) return { ...own, agent: key, who: depth === 0 ? own.who : `a subagent of the ${own.who}` };
    }
    return null;
  }

  /** An agent of this daemon, then the one that started it, and so on, up to ten generations. That one may be on another host, where it is not followed further. */
  private async *lineage(agent: { id: string; parentAgentId: string | null }): AsyncGenerator<{ key: AgentKey; depth: number }> {
    let current = agent;
    for (let depth = 0; depth < 10; depth++) {
      yield { key: depth === 0 ? await this.keyHere(current.id) : current.id, depth };
      if (!current.parentAgentId) return;
      const parent = await this.parentKey(current.id, current.parentAgentId);
      if (parent.includes("/")) return yield { key: parent, depth: depth + 1 };
      const snapshot = (await this.api().agents.ref(parent).refresh().catch(() => null))?.agent as { parentAgentId?: string | null } | undefined;
      current = { id: parent, parentAgentId: snapshot?.parentAgentId ?? null };
    }
  }

  /** Which agent is the parent of an agent of this daemon: a plain id does not tell, once an agent on another host has it too. */
  private async parentKey(childId: string, parentId: string): Promise<AgentKey> {
    const namesakes = this.hostedNamesakes(parentId);
    if (namesakes.length === 0) return parentId;
    const child = (await this.api().agents.ref(childId).refresh().catch(() => null))?.agent as { labels?: Record<string, string> } | undefined;
    const server = child?.labels?.["paseo.parent-server-id"];
    if (server !== undefined) {
      const key = agentKey(parentId, server);
      return this.remoteOf(key) || !(await this.hosts.isOwnDaemon(server).catch(() => true)) ? key : parentId;
    }
    return this.ownedPlace(parentId) ? parentId : hostedKey(namesakes[0]!);
  }

  /** The active run that owns this agent directly (manager, step, gate decider or gate chat), and the step it sits on. */
  private ownedPlace(agent: AgentKey): { run: Run; stepId: string; who: string } | null {
    const step = this.stepRunOf(agent);
    if (step && isActive(step.run)) return { run: step.run, stepId: step.stepId, who: `step agent of "${step.stepId}"` };
    const manager = this.activeRunOfManager(agent);
    if (manager) return { run: manager, stepId: "manager", who: "Playbook Manager" };
    for (const run of this.store.list()) {
      if (!isActive(run)) continue;
      const gate = run.gates.find((candidate) => deciderAgent(candidate) === agent || candidate.chatAgentId === agent);
      if (gate) return { run, stepId: gate.stepId, who: `gate agent of "${gate.stepId}"` };
    }
    return null;
  }

  /**
   * An agent of a run raised a tool permission request (the daemon's `agent.permission_requested`, or a sweep after a restart).
   * The run's `permissions.on_request` decides: allow it for the human, refuse it, or open a `permission` gate. Questions,
   * plans and mode changes are not tool requests: they stay with the human. Every outcome is written to the run's history.
   */
  async onPermissionRequested(agent: { id: string; parentAgentId: string | null }, request: PermissionRequestLike & { kind: string }): Promise<void> {
    if (request.kind === "question") return this.onManagerQuestion(agent, request);
    if (request.kind !== "tool") return;
    const key = `${agent.id}/${request.id}`;
    if (this.permissionsHandled.has(key)) return;
    const owner = await this.permissionOwner(agent);
    if (!owner || this.permissionsHandled.has(key)) return;
    if (this.store.hostedRuns().length > 0 && (await this.onHostedPermission(owner, agent, request))) return;
    this.permissionsHandled.add(key);
    const policy = owner.run.playbook.permissions?.onRequest ?? DEFAULT_PERMISSION_POLICY;
    const text = describePermission(request, `${owner.who} ${agent.id.slice(0, 8)}`);
    const handle = this.api().agents.ref(agent.id);
    try {
      const rule = policy === "escalate" ? oneTimeRule(request, owner.run.playbook.permissions?.allow) : undefined;
      if (rule !== undefined) {
        await handle.respondToPermission({ requestId: request.id, response: { behavior: "allow", selectedActionId: "allow_once" } });
        await this.store.mutate(owner.run.id, (run) => engine.noteEvent(run, "permission_authorized", owner.stepId,
          `${text.summary}: allowed once by permissions.allow rule ${rule}`, nowIso()));
        return;
      }
      if (policy === "escalate") {
        const opened = await this.store.mutate(owner.run.id, (run) => {
          const gate = engine.openPermissionGate(run, { stepId: owner.stepId, agentId: agent.id, requestId: request.id, ...text }, nowIso());
          if (gate) engine.noteEvent(run, "permission_escalated", owner.stepId, `${text.summary} (${policyText(policy)}) → gate ${gate.id}`, nowIso());
          return gate;
        });
        if (opened) await this.tick();
        return;
      }
      const allow = policy === "authorize";
      await handle.respondToPermission({ requestId: request.id, response: allow ? { behavior: "allow" } : { behavior: "deny", message: DENY_MESSAGE } });
      await this.store.mutate(owner.run.id, (run) => engine.noteEvent(run, allow ? "permission_authorized" : "permission_denied", owner.stepId, `${text.summary}: ${allow ? "allowed" : "denied"} by ${PERMISSION_POLICY_BY} (${policyText(policy)})`, nowIso()));
    } catch (error) {
      // Not answered: a later sweep tries again.
      this.permissionsHandled.delete(key);
      console.error(`[playbooks] could not handle the permission request ${request.id} of agent ${agent.id}:`, errorText(error));
    }
  }

  /**
   * `onPermissionRequested` when the request counts for an agent on another host: false when it does not. This daemon saw the request, so
   * either that host is this daemon under its id, or the agent is one that an agent there started here.
   */
  private async onHostedPermission(owner: { run: Run; stepId: string; who: string; agent: AgentKey }, agent: { id: string; parentAgentId: string | null }, request: RemoteRequest): Promise<boolean> {
    const { run, stepId } = owner;
    const decider = run.gates.find((gate) => gate.remoteDecider && deciderAgent(gate) === owner.agent);
    // The manager, and the agents of a gate, sit on a step too.
    const last = run.steps[stepId]?.attempts.at(-1);
    const attempt = last && attemptAgent(last) === owner.agent ? last : undefined;
    const host = attempt?.host ?? decider?.remoteDecider?.host;
    if (!host) return false;
    // Its own request leaves the gate to a human: whoever follows it sees that.
    if (decider && owner.agent === (await this.keyHere(agent.id))) return true;
    // On an error, answered here: the request is on this daemon either way.
    if (attempt && await this.hosts.isOwnDaemon(host.serverId).catch(() => false)) await this.remotePermissions.handle(run.id, stepId, attempt.agentId, agent.id, [request], Date.now());
    else await this.answerHere(owner, agent.id, request);
    return true;
  }

  /** The request of an agent of this daemon that an agent on another host started: answered here, by the stricter of the local policy and `permissions.remote`. */
  private async answerHere({ run, stepId, who }: { run: Run; stepId: string; who: string }, agentId: string, request: RemoteRequest): Promise<void> {
    const key = `${agentId}/${request.id}`;
    if (this.permissionsHandled.has(key)) return;
    this.permissionsHandled.add(key);
    const applied = strictestPolicy(run.playbook.permissions);
    const text = describeHostedPermission({ ...request, name: hostText(request.name, 100) }, `${who} ${agentId.slice(0, 8)}`, { host: "the plugin's own daemon", directory: null, note: "this agent's own: the request gives none" });
    const summary = hostText(text.summary);
    try {
      const rule = appliedRule(request, applied);
      if (applied.policy === "escalate" && rule === undefined) {
        const opened = await this.store.mutate(run.id, (current) => {
          const { details, partial } = requestView(text.details, "", text.unreadable);
          const gate = engine.openPermissionGate(current, { stepId, agentId, requestId: request.id, ...text, summary, details }, nowIso());
          if (gate) Object.assign(gate.permission!, { here: true, ...(partial ? { partial } : {}) });
          if (gate) engine.noteEvent(current, "permission_escalated", stepId, `${summary} (${applied.text}) → gate ${gate.id}`, nowIso());
          return gate;
        });
        if (opened) await this.tick();
        return;
      }
      const allow = applied.policy !== "deny";
      await this.api().agents.ref(agentId).respondToPermission({ requestId: request.id, response: rule !== undefined ? { behavior: "allow", selectedActionId: "allow_once" } : allow ? { behavior: "allow" } : { behavior: "deny", message: remoteDenyMessage(applied.text) } });
      await this.store.mutate(run.id, (current) => engine.noteEvent(current, allow ? "permission_authorized" : "permission_denied", stepId,
        `${summary}: ${rule !== undefined ? `allowed once by ${applied.allowText} rule ${rule}` : `${allow ? "allowed" : "denied"} by ${applied.by}`}`, nowIso()));
    } catch (error) {
      // Not answered: a later sweep tries again.
      this.permissionsHandled.delete(key);
      console.error(`[playbooks] could not handle the permission request ${hostText(request.id, 100)} of agent ${agentId}:`, errorText(error));
    }
  }

  /**
   * The Playbook Manager of an active run has an AskUserQuestion-style question open: it opens a `manager_question` gate, so the human
   * sees it in the panel and `list_gates` like any gate (ADR 2026-11-18-manager-questions-as-gates). Only the manager's own questions
   * (not a step agent's or a subagent's), and not while the run has a gate step, ask or loop-limit gate held by a human: the manager is then asking that
   * gate's question in chat (the gate already shows it).
   */
  private async onManagerQuestion(agent: { id: string; parentAgentId: string | null }, request: PermissionRequestLike & { kind: string }): Promise<void> {
    const run = this.activeRunOfManager(agent.id);
    if (!run || isPaused(run) || this.retiredManagers.has(agent.id)) return;
    const key = `${agent.id}/${request.id}`;
    if (this.permissionsHandled.has(key)) return;
    const text = describeQuestion(request, `the Playbook Manager ${agent.id.slice(0, 8)}`);
    if (!text) return;
    if (run.gates.some((gate) => waitsForHuman(gate) && (gate.kind === "gate" || gate.kind === "ask" || gate.kind === "loop_limit"))) return;
    this.permissionsHandled.add(key);
    try {
      const opened = await this.store.mutate(run.id, (current) => {
        const gate = engine.openManagerQuestionGate(current, { agentId: agent.id, requestId: request.id, ...text }, nowIso());
        if (gate) engine.noteEvent(current, "manager_question_opened", "manager", `${text.summary} → gate ${gate.id}`, nowIso());
        return gate;
      });
      if (opened) await this.tick();
    } catch (error) {
      this.permissionsHandled.delete(key);
      console.error(`[playbooks] could not open a gate for the manager's question ${request.id} of agent ${agent.id}:`, errorText(error));
    }
  }

  /** The request was answered (by a human in the daemon, a canceled turn…): a gate still holding it closes. */
  async onPermissionResolved(agentId: string, requestId: string | null, why = "the request was answered elsewhere"): Promise<void> {
    // The gate of a request on another host is only closed by what that host says: this event may be of that host (this daemon under its id), or of an agent here with the same id.
    for (const run of this.store.hostedRuns()) {
      for (const gate of run.gates) if (gate.status === "pending" && gate.permission?.fingerprint !== undefined && gate.permission.agentId === agentId && gateHost(run, gate)) void this.remotePermissions.sweep(run.id, gate);
    }
    for (const run of this.store.list()) {
      if (!run.gates.some((gate) => (gate.kind === "permission" || gate.kind === "manager_question") && gate.status === "pending" && gate.permission?.agentId === agentId && (requestId === null || gate.permission.requestId === requestId))) continue;
      await this.store.mutate(run.id, (current) => engine.dismissPermissionGates(current, agentId, requestId, why, nowIso()));
    }
  }

  /** A permission gate was decided: the agent's request gets the answer; the run goes on. */
  private async answerPermissionGate(runId: string, gate: Gate): Promise<void> {
    const permission = gate.permission;
    if (!permission) return;
    if (gate.kind === "manager_question") {
      // The first answer wins: if the manager's conversation answered meanwhile, the daemon refuses this one (logged) and nothing is delivered twice.
      const answer = gate.question ? managerQuestionAnswer(gate.question, gate.status, gate.comment) : "";
      await this.api()
        .agents.ref(permission.agentId)
        .respondToPermission({ requestId: permission.requestId, response: { behavior: "allow", updatedInput: { answers: { [gate.question?.text ?? ""]: answer } } } })
        .catch((error: unknown) => console.error(`[playbooks] could not deliver the answer of gate ${gate.id} to the manager:`, errorText(error)));
      await this.store.mutate(runId, (run) => engine.noteEvent(run, "manager_question_answered", "manager", `${gate.summary}: answered by ${gate.decidedBy ?? "a human"} (gate ${gate.id})`, nowIso()));
      return;
    }
    const allow = gate.status === "allow";
    const message = gate.comment?.trim() ? `The human denied this request: ${gate.comment.trim()}. Pick another way.` : "The human denied this request. Pick another way, with simple separate commands and the file tools for edits.";
    await this.api()
      .agents.ref(permission.agentId)
      .respondToPermission({ requestId: permission.requestId, response: allow ? { behavior: "allow" } : { behavior: "deny", message } })
      .catch((error: unknown) => console.error(`[playbooks] could not answer the permission request of gate ${gate.id}:`, errorText(error)));
    await this.store.mutate(runId, (run) => engine.noteEvent(run, allow ? "permission_authorized" : "permission_denied", gate.stepId, `${gate.summary}: ${allow ? "allowed" : "denied"} by ${gate.decidedBy ?? "a human"} (gate ${gate.id})`, nowIso()));
  }

  /**
   * After a restart, and while a permission gate is open: requests raised while the plugin was away are handled, and a gate whose
   * request is gone (the agent was canceled, its session reloaded, someone answered in the daemon) is closed.
   */
  private async sweepPermissions(scanAgents: boolean): Promise<void> {
    const runs = this.store.list().filter((run) => isActive(run));
    if (scanAgents && runs.length > 0) {
      const listed = await this.api().agents.list({ filter: { projectKeys: [...new Set(runs.map((run) => run.projectId))] } });
      for (const entry of listed.entries) {
        const snapshot = entry.agent as { id: string; parentAgentId?: string | null; archivedAt?: string | null; pendingPermissions?: Array<PermissionRequestLike & { kind: string }> };
        if (snapshot.archivedAt) continue;
        const parentAgentId = snapshot.parentAgentId ?? this.hostedParent((entry.agent as { labels?: Record<string, string> }).labels);
        for (const request of snapshot.pendingPermissions ?? []) await this.onPermissionRequested({ id: snapshot.id, parentAgentId }, request);
      }
    }
    for (const run of this.store.list()) {
      for (const gate of run.gates) {
        if ((gate.kind !== "permission" && gate.kind !== "manager_question") || gate.status !== "pending" || !gate.permission) continue;
        if (gateHost(run, gate)) {
          // Not awaited: a host that does not answer must not hold the event scan.
          void this.remotePermissions.sweep(run.id, gate);
          continue;
        }
        const current = await this.api().agents.ref(gate.permission.agentId).refresh().catch(() => null);
        const still = !current || current.agent.archivedAt ? false : (current.agent.pendingPermissions ?? []).some((request) => request.id === gate.permission!.requestId);
        if (!still) await this.onPermissionResolved(gate.permission.agentId, gate.permission.requestId, "the request no longer exists");
      }
    }
  }

  /** The agent on another host that started an agent of this daemon, when it works for a run: the list has it in a label only. */
  private hostedParent(labels: Record<string, string> | undefined): string | null {
    const [parent, server] = [labels?.["paseo.parent-agent-id"], labels?.["paseo.parent-server-id"]];
    return parent !== undefined && server !== undefined && this.remoteOf(agentKey(parent, server)) ? parent : null;
  }

  /** Open gates and asks across the runs (see overseer.ts). */
  attention(filter: GateFilter = {}) {
    return listAttention(this.store.list(), Date.now(), filter);
  }

  // ---------------------------------------------------------------- events

  async subscribeEvents(agentId: string, types: string[], filter: Record<string, string | number | boolean>, delivery: "idle" | "steer" = "idle"): Promise<Subscription> {
    try {
      const { runId, treeRunId } = filter;
      if (treeRunId !== undefined && typeof treeRunId !== "string") throw new UserError("treeRunId must be a run ID");
      for (const id of [runId, treeRunId]) {
        if (typeof id !== "string" || this.store.get(id) || this.isReservedRun(id)) continue;
        await this.loadLaunchJobs();
        if (!this.store.get(id) && !this.launchJobs.has(id) && !this.isReservedRun(id)) {
          throw new UserError(`unknown run "${id}"`);
        }
      }
      return await this.bus.subscribe(agentId, { kind: "agent", target: agentId }, types, filter, delivery);
    } catch (error) {
      throw error instanceof BusError ? new UserError(error.message) : error;
    }
  }

  async unsubscribeEvents(agentId: string, id: string): Promise<void> {
    await this.bus.unsubscribe(agentId, id).catch((error: unknown) => {
      throw error instanceof BusError ? new UserError(error.message) : error;
    });
  }

  /** One pass: producers emit what changed, then the bus delivers what has waited out its debounce. */
  async watchEvents(now = Date.now()): Promise<void> {
    if (this.eventScan) {
      const elapsed = now - this.eventScan.startedAt;
      if (elapsed < SCAN_STALE_MS) return;
      console.error(`[playbooks] the event scan has not finished in ${Math.round(elapsed / 1000)}s: starting a new one`);
    }
    const scan = { startedAt: now };
    this.eventScan = scan;
    const isCurrent = () => this.eventScan === scan;
    try {
      await this.deferralPass(now).catch((error) => console.error("[playbooks] deferral pass failed:", errorText(error)));
      if (!isCurrent()) return;
      await this.producer.scan(this.store.list(), now);
      if (!isCurrent()) return;
      await this.bus.flush(now);
      if (!isCurrent()) return;
      await this.watchManagers(now, isCurrent).catch((error) => console.error("[playbooks] manager watch failed:", errorText(error)));
      if (!isCurrent()) return;
      await this.wardenPass(now).catch((error) => console.error("[playbooks] warden pass failed:", errorText(error)));
      if (!isCurrent()) return;
      await this.wardenPrPass(now).catch((error) => console.error("[playbooks] warden PR pass failed:", errorText(error)));
      if (!isCurrent()) return;
      if (this.store.list().some((run) => run.gates.some((gate) => (gate.kind === "permission" || gate.kind === "manager_question") && gate.status === "pending"))) await this.sweepPermissions(false);
      if (!isCurrent()) return;
      // Fan-out children end in other runs: the scan is what notices them (no tokens, no agent).
      if (this.store.list().some((run) => isActive(run) && Object.values(run.steps).some((state) => state.fanout && state.status === "running"))) await this.tick();
    } finally {
      if (isCurrent()) this.eventScan = null;
    }
  }

  private managerWatchAt = 0;
  /** When the watchdog first saw each busy-marked manager idle (memory only: see the stale-mark check). */
  private readonly busyIdleSince = new Map<string, number>();
  private wardenAt = 0;
  /** When the warden last looked at each run (memory only: a restart looks again, and the persisted findings stop a storm). */
  private readonly wardenSeen = new Map<string, number>();

  /**
   * The warden (ADR 2026-11-18-warden): at most every WARDEN_CHECK_MS, from the event scan, the runs whose `warden.enabled`
   * is true and whose own `interval` passed get one deterministic pass (at most WARDEN_MAX_RUNS_PER_PASS, the longest
   * waiting first). A run with the warden off is never touched: with no `warden` block nothing here does any work.
   * Detection is deterministic. New findings join the affected run manager's wake-ups.
   */
  private async wardenPass(now: number): Promise<void> {
    if (now - this.wardenAt < WARDEN_CHECK_MS) return;
    const due = this.store
      .list()
      .filter((run) => run.playbook.warden.enabled && isActive(run) && !run.archivedAt)
      .filter((run) => now - (this.wardenSeen.get(run.id) ?? 0) >= run.playbook.warden.intervalMs)
      .sort((a, b) => (this.wardenSeen.get(a.id) ?? 0) - (this.wardenSeen.get(b.id) ?? 0))
      .slice(0, WARDEN_MAX_RUNS_PER_PASS);
    if (due.length === 0) return;
    this.wardenAt = now;
    const iso = new Date(now).toISOString();
    const origins = new Map<string, Promise<string | null>>();
    const managers = new Map<string, Promise<"running" | "idle" | "gone">>();
    const io: WardenIo = {
      originSha: (run) => {
        const wt = run.worktree;
        if (!wt || wt.state === "removed" || !wt.base.startsWith("origin/")) return Promise.resolve(null);
        const key = `${run.workspaceDir}|${wt.base}`;
        if (!origins.has(key)) origins.set(key, this.wardenOriginSha(run, wt));
        return origins.get(key)!;
      },
      manager: async (run) => {
        if (isManagerless(run) || isPipeline(run) || !run.managerAgentId) return null;
        const id = run.managerAgentId;
        if (!managers.has(id)) managers.set(id, this.wardenManagerState(id));
        return managers.get(id)!;
      },
      managerQuota: async (run) => (run.managerAgentId ? this.wardenManagerQuota(run.managerAgentId) : false),
      managerUnblock: (run) => this.wardenManagerUnblock(run),
    };
    let slowIndex: SlowIndex | null = null;
    for (const listed of due) {
      this.wardenSeen.set(listed.id, now);
      try {
        const config = listed.playbook.warden;
        // Closed hours (ADR 2026-11-23-closed-hours-shared) pause the time thresholds: the run's own resolved schedule.
        const closed = this.limitsOf(listed).quota.closedHours ?? null;
        const found: Candidate[] = [];
        const guarded = async (name: string, check: () => Promise<Candidate[]> | Candidate[]) => {
          try {
            found.push(...(await check()));
          } catch (error) {
            console.error(`[playbooks] warden check ${name} failed on ${listed.id}:`, errorText(error));
          }
        };
        const { staleDefinition, managerBlocked, loops, slow, gateOpen, stalled, held } = config.checks;
        if (staleDefinition.action !== "none") await guarded("stale_definition", async () => staleDefinitionCandidate(listed, await io.originSha(listed), staleDefinition.afterMs, now, staleDefinition.action as Act, closed));
        if (managerBlocked.action !== "none") await guarded("manager_blocked", async () => managerBlockedCandidates(listed, await io.manager(listed), managerBlocked.action as Act));
        if (loops.action !== "none") await guarded("loops", () => loopCandidates(listed, loops.above, loops.action as Act));
        if (slow.action !== "none") await guarded("slow", () => slowCandidates(listed, (slowIndex ??= new SlowIndex(this.store.list())).of(listed, now), slow.action as Act, now, closed));
        if (gateOpen.action !== "none") await guarded("gate_open", () => gateOpenCandidates(listed, gateOpen.afterMs, now, gateOpen.action as Act, closed));
        if (stalled.action !== "none") {
          await guarded("stalled", async () => {
            const info = stalledInfo(listed);
            if (!info || now - info.idleSince < stalled.afterMs) return [];
            const manager = await io.manager(listed);
            const quotaBlocked = manager === null || manager === "running" ? false : (await io.managerQuota(listed)) || listed.managerQuotaBlockedId === listed.managerAgentId;
            return stalledCandidates(listed, info, stalled.afterMs, now, manager, quotaBlocked, stalled.action as Act, closed, quotaBlocked ? await io.managerUnblock(listed) : null);
          });
        }
        if (held.action !== "none") await guarded("held", () => heldCandidates(listed, this.store.list(), held.afterMs, now, held.action as Act, closed));
        // The state is written before any effect: a crash or a failed effect never repeats a report.
        const reported = await this.store.mutate(listed.id, (run) => {
          const { next, report } = diffFindings(run.warden.findings, found, iso, config.cooldownMs);
          const before = JSON.stringify(run.warden.findings);
          run.warden.findings = next;
          if (JSON.stringify(next) !== before) engine.noteEvent(run, "warden", null, `${report.length} finding(s) reported, ${Object.keys(next).length} open`, iso);
          for (const entry of report) if (entry.fresh && entry.candidate.action === "refresh_scripts") entry.finding.acted = "refresh_scripts";
          return report;
        });
        for (const { finding, candidate, fresh } of reported) {
          // slow, gate_open: step.slow and gate.stale already announce them; the finding only joins the panel and the summary.
          if (finding.check !== "slow" && finding.check !== "gate_open") {
            await this.bus.emit("warden.finding", { ...runFieldsOf(listed), check: finding.check, subject: finding.subject, detail: finding.detail, since: finding.since }, { runId: listed.id, source: "runs" }).catch((error: unknown) => console.error("[playbooks] could not emit warden.finding:", errorText(error)));
          }
          if (fresh && candidate.action === "refresh_scripts") {
            await this.refreshScripts(listed.id, `the warden found: ${finding.detail}`, "warden").catch((error: unknown) => console.error(`[playbooks] warden refresh_scripts of ${listed.id} failed:`, errorText(error)));
          }
        }
        if (reported.length > 0) {
          await this.wardenNudgeManager(listed.id, wardenSummary([{ runId: listed.id, playbook: listed.playbook.id, runName: listed.name ?? null, findings: reported.map((entry) => entry.finding) }]));
        }
      } catch (error) {
        console.error(`[playbooks] warden pass on ${listed.id} failed:`, errorText(error));
      }
    }
  }

  private wardenPrAt = 0;
  private readonly wardenPrSeen = new Map<string, number>();
  private wardenPrStore: WardenPrStore | null = null;

  /**
   * The PR pass checks open PRs owned by runs in projects that enable PR checks in their defaults.
   * Findings are persisted per project and routed to each owning run's manager.
   */
  private async wardenPrPass(now: number): Promise<void> {
    if (now - this.wardenPrAt < WARDEN_CHECK_MS) return;
    this.wardenPrAt = now;
    const runsByProject = new Map<string, Run[]>();
    for (const run of this.store.list()) {
      if (run.archivedAt) continue;
      const runs = runsByProject.get(run.projectId) ?? [];
      runs.push(run);
      runsByProject.set(run.projectId, runs);
    }
    const store = (this.wardenPrStore ??= new WardenPrStore(path.join(this.options.dataDir ?? path.dirname(this.store.dir), "warden-prs.json")));
    for (const [projectId, runs] of runsByProject) {
      try {
        if (now - (this.wardenPrSeen.get(projectId) ?? 0) < 60_000) continue;
        let project: Awaited<ReturnType<Runtime["projectOf"]>> | null = null;
        for (const workspaceId of new Set(runs.map((run) => run.workspaceId))) {
          project = await this.projectOf(workspaceId).catch(() => null);
          if (project?.projectId === projectId) break;
          project = null;
        }
        const setting = project ? await wardenPrSetting(project.root) : null;
        if (!project || !setting || now - (this.wardenPrSeen.get(projectId) ?? 0) < setting.intervalMs) continue;
        this.wardenPrSeen.set(projectId, now);
        const { prs, failedRepos, rulesets } = await this.wardenPrRead(project.root, setting.checks, runs, projectId);
        const candidates = prCandidates(prs, runs, setting.checks, now, rulesets, this.limitSwitches.isOff(projectId, "offHours") ? null : setting.closedHours !== undefined ? setting.closedHours : (await this.userQuotaLayer()).quota?.closedHours ?? null);
        const iso = new Date(now).toISOString();
        const existing = await store.read(projectId);
        const { next, report } = diffFindings(existing, candidates, iso, setting.cooldownMs);
        // A repository that could not be read keeps what was found there: its findings are neither cleared nor repeated.
        for (const [key, finding] of Object.entries(existing)) if (failedRepos.some((repo) => finding.subject?.startsWith(`${repo}#`))) next[key] = finding;
        // The state is written before the message: a failed send never repeats a report.
        await store.write(projectId, next);
        const notices = new Map<string, WardenFinding[]>();
        for (const { finding } of report) {
          if (!finding.runId) continue;
          const findings = notices.get(finding.runId) ?? [];
          findings.push(finding);
          notices.set(finding.runId, findings);
        }
        for (const [runId, findings] of notices) {
          const summary = wardenPrSummary(findings);
          try {
            await this.wardenNudgeManager(runId, summary);
          } catch (error) {
            console.error(`[playbooks] warden PR summary for ${runId} failed:`, errorText(error));
          }
        }
      } catch (error) {
        console.error(`[playbooks] warden PR pass on project ${projectId} failed:`, errorText(error));
      }
    }
  }

  /**
   * What the PR checks read from GitHub (`gh`): the open PRs of each repository to scan (the project root's repository unless
   * `repos` is set; `repos.names` plus, with `from_runs`, the repositories of the project's runs' PR URLs), and the required
   * checks of each base branch's ruleset when `required_checks.from_ruleset` is set. With `repos`, a repository that fails is
   * logged and skipped (`failedRepos`); so is a ruleset that cannot be read (that branch then has its static names only).
   * Nothing is read when only `failed_run` is configured.
   */
  private async wardenPrRead(root: string, config: WardenPrConfig, runs: Run[], projectId: string): Promise<{ prs: OpenPr[]; failedRepos: string[]; rulesets: Map<string, string[]> }> {
    const prs: OpenPr[] = [];
    const failedRepos: string[] = [];
    const rulesets = new Map<string, string[]>();
    const { fixStep: _fix, reviewBot: _bot, failedRuns: _failed, unowned: _unowned, repos, ...checks } = config;
    if (!Object.values(checks).some((value) => value !== null)) return { prs, failedRepos, rulesets };
    const list = this.options.listOpenPrs ?? listOpenPrs;
    if (!repos) prs.push(...(await list(root, null)));
    else {
      const names = [...new Set([...repos.names, ...(repos.fromRuns ? runs.flatMap(reposOfRun) : [])])];
      for (const repo of names) {
        try {
          prs.push(...(await list(root, repo)));
        } catch (error) {
          failedRepos.push(repo);
          console.error(`[playbooks] warden PR checks (project ${projectId}): skipped repository ${repo}: ${errorText(error)}`);
        }
      }
    }
    const ownedPrs = prs.filter((pr) => ownerOf(pr, runs));
    if (config.requiredChecks?.fromRuleset) {
      const read = this.options.rulesetChecks ?? rulesetChecks;
      for (const pr of ownedPrs) {
        const key = rulesetKey(pr.repo, pr.baseRefName);
        if (!pr.repo || !pr.baseRefName || rulesets.has(key)) continue;
        rulesets.set(key, []);
        try {
          rulesets.set(key, await read(pr.repo, pr.baseRefName));
        } catch (error) {
          console.error(`[playbooks] warden PR checks (project ${projectId}): required checks of ${pr.repo}@${pr.baseRefName} not read, using the configured names only: ${errorText(error)}`);
        }
      }
    }
    return { prs: ownedPrs, failedRepos, rulesets };
  }

  /** The commit origin/<base> is at after a fetch; null when it cannot be read (offline, no such ref). */
  private async wardenOriginSha(run: Run, wt: RunWorktree): Promise<string | null> {
    const repo = await this.repoOf(run, wt);
    const fresh = await freshRefInfo(repo, wt.base.slice("origin/".length));
    if (fresh.fetchError || fresh.ref !== wt.base) return null;
    return await resolveCommit(repo, fresh.ref);
  }

  private async wardenManagerState(id: string): Promise<"running" | "idle" | "gone"> {
    if (this.retiredManagers.has(id)) return "gone";
    const agent = (await this.api().agents.ref(id).refresh().catch(() => null))?.agent;
    if (!agent || agent.archivedAt || agent.status === "closed" || agent.status === "error") return "gone";
    return agent.status === "running" || agent.status === "initializing" || agent.activeTurn || this.busyManagers.has(id) ? "running" : "idle";
  }

  /** Whether the manager's last turn ended on its provider's out-of-tokens notice (it is stopped until the quota returns). */
  private async wardenManagerQuota(id: string): Promise<boolean> {
    const page = await this.api().agents.ref(id).timeline.refetch({ direction: "tail", limit: 30 }).catch(() => null);
    if (!page) return false;
    const entries = page.entries as never;
    return isQuotaError(failureText(entries)) || isQuotaMessage(lastAssistantText(entries));
  }

  /** Why and until when a run's manager cannot work: the exhausted providers of its chain and the earliest end of a mark or reset of a usage window. */
  private async wardenManagerUnblock(run: Run): Promise<ManagerUnblock> {
    const recovery = await this.managerRecovery(run.playbook);
    const targets = this.managerTargets(run.playbook, recovery.fallback);
    const blocks = await this.usageBlocks(run.playbook, targets).catch(() => new Map<string, UsageBlock>());
    return managerUnblock(run, targets, blocks, Date.now());
  }

  private async wardenNudgeManager(runId: string, text: string): Promise<void> {
    const run = this.store.get(runId);
    if (!run?.managerAgentId || run.archivedAt || isManagerless(run) || isPipeline(run)) return;
    const state = await this.wardenManagerState(run.managerAgentId);
    if (state === "gone") return;
    await this.enqueue(runId, [text]);
    if (state === "idle") await this.deliver(runId);
  }

  /**
   * The manager watchdog (manager.nudge; ADR 2026-11-18-manager-waiting-watchdog), looked at every MANAGER_WATCH_CHECK_MS
   * from the event scan: for each active, unpaused run with a manager,
   * - a question or permission request open on the manager for `after` is announced once (`manager.question_pending`);
   * - a reported step that waited `after` (then 2x, 4x ..., capped at `max_interval`) prompts the manager, only when it is
   *   idle with no open question and no open gate held by a human or a role; the second prompt without progress emits
   *   `step.waiting_manager_stuck` (once per report).
   * The state (prompts sent, when) is in the run (`managerWatch`), so a restart neither forgets nor repeats it.
   */
  private async watchManagers(now: number, isCurrent: () => boolean): Promise<void> {
    if (now - this.managerWatchAt < MANAGER_WATCH_CHECK_MS) return;
    const runs = this.store.list().filter((run) => isActive(run) && !run.archivedAt && !isPaused(run) && !isPipeline(run) && !isManagerless(run) && run.managerAgentId);
    if (runs.length === 0) return;
    this.managerWatchAt = now;
    const iso = new Date(now).toISOString();
    const snapshots = new Map<string, { status: string; activeTurn: unknown; pendingPermissions?: Array<PermissionRequestLike & { kind: string }> } | null>();
    for (const listed of runs) {
      if (!isCurrent()) return;
      const runId = listed.id;
      const managerId = listed.managerAgentId;
      const policy = listed.playbook.managerNudge;
      const reportedOf = (run: Run) =>
        Object.entries(run.steps)
          .filter(([id, state]) => state.status === "reported" && isStepLive(run, id) && state.attempts.at(-1)?.endedAt)
          .map(([id, state]) => ({ stepId: id, attempt: state.attempts.at(-1)! }));
      // Progress (a step moved or reported again) or a watchdog turned off: forget what was counted.
      const stale = (run: Run) => {
        const live = policy.enabled ? reportedOf(run) : [];
        return Object.entries(run.managerWatch.steps).filter(([id, w]) => live.find((entry) => entry.stepId === id)?.attempt.endedAt !== w.reportedAt).map(([id]) => id);
      };
      if (stale(listed).length > 0 || (!policy.enabled && listed.managerWatch.question)) {
        await this.store.mutate(runId, (run) => {
          for (const id of stale(run)) delete run.managerWatch.steps[id];
          if (!policy.enabled) run.managerWatch.question = null;
        });
      }
      if ((!policy.enabled && !listed.managerRecoveryPrompt) || this.retiredManagers.has(managerId) || listed.managerQuotaBlockedId === managerId) continue;
      if (!snapshots.has(managerId)) {
        const current = await this.api().agents.ref(managerId).refresh().catch(() => null);
        if (!isCurrent()) return;
        snapshots.set(managerId, current && !current.agent.archivedAt ? (current.agent as never) : null);
      }
      if (!isCurrent()) return;
      const manager = snapshots.get(managerId);
      if (!manager) continue; // gone: the lost-manager logic handles it
      // A busy mark with no turn behind it is stale, and it stopped every wake-up and this watchdog for good: the mark is
      // set before a send and cleared by the turn's end, which a `/compact` that produced no turn (a failed one, say), a
      // failed send or a restart after the send never delivers. Idle on two scans is enough to tell: a real send's turn
      // starts within one.
      if (!this.busyManagers.has(managerId)) this.busyIdleSince.delete(managerId);
      else if (manager.status === "running" || manager.status === "initializing" || manager.activeTurn) this.busyIdleSince.delete(managerId);
      else {
        const firstIdle = this.busyIdleSince.get(managerId);
        if (firstIdle === undefined) this.busyIdleSince.set(managerId, now);
        else if (now - firstIdle >= MANAGER_WATCH_CHECK_MS) {
          this.busyManagers.delete(managerId);
          this.busyIdleSince.delete(managerId);
          console.log(`[playbooks] dropped the stale busy mark of ${managerId}: idle on two watchdog scans, so one of its sends never ended a turn`);
        }
      }
      const pending = manager.pendingPermissions ?? [];
      const question = this.store.get(runId)!.managerWatch.question;
      if (pending.length > 0 && !policy.enabled) continue;
      if (pending.length === 0) {
        if (question) await this.store.mutate(runId, (run) => void (run.managerWatch.question = null));
      } else {
        if (!question) await this.store.mutate(runId, (run) => void (run.managerWatch.question ??= { since: iso, emitted: false }));
        const since = Date.parse((question ?? { since: iso }).since);
        if (now - since >= policy.afterMs) {
          const marked = await this.store.mutate(runId, (run) => {
            if (!run.managerWatch.question || run.managerWatch.question.emitted) return false;
            run.managerWatch.question.emitted = true;
            return true;
          });
          if (marked) {
            const text = describePermission(pending[0]!, "the manager").summary;
            await this.bus.emit("manager.question_pending", { ...runFieldsOf(listed), managerAgentId: managerId, pendingMs: now - since, question: text }, { runId, source: "runs" });
          }
        }
        continue; // blocked on someone else: a prompt cannot help
      }
      if (manager.status === "running" || manager.status === "initializing" || manager.activeTurn || this.busyManagers.has(managerId)) continue;
      const current = this.store.get(runId)!;
      if (!current.managerRecoveryPrompt && (!policy.enabled || blockedOnGate(current))) continue;
      // A queued wake-up that was not sent when it was queued (a stale busy mark, a failed send, a restart) is sent here:
      // without this it waited for good, and this watchdog skipped the run for the same reason (a non-empty inbox).
      if (current.inbox.length > 0 || current.managerRecoveryPrompt) {
        await this.deliver(runId).catch((error: unknown) => console.error(`[playbooks] could not deliver the queued wake-ups of ${runId} from the manager watch:`, errorText(error)));
        continue;
      }
      const due = reportedOf(current)
        .map(({ stepId, attempt }) => {
          const w = current.managerWatch.steps[stepId];
          const same = w?.reportedAt === attempt.endedAt;
          const count = same ? w.count : 0;
          const from = Date.parse(same && w.lastAt ? w.lastAt : attempt.endedAt!);
          return { stepId, attempt, count, due: nudgeDue(policy, count, from, now) };
        })
        .filter((entry) => entry.due);
      if (due.length === 0 || this.nudging.has(runId)) continue;
      this.nudging.add(runId);
      try {
        const sent = await this.store.mutate(runId, (run) => {
          if (isPaused(run)) return [];
          const out: Array<{ stepId: string; attempt: number; outcome: string; summary: string; waitedMin: number; waitedMs: number; count: number; stuck: boolean }> = [];
          for (const entry of due) {
            const state = run.steps[entry.stepId];
            const live = state?.attempts.at(-1);
            const endedAt = live?.endedAt;
            if (state?.status !== "reported" || !live || !endedAt || endedAt !== entry.attempt.endedAt) continue;
            const w = run.managerWatch.steps[entry.stepId];
            const mine = w?.reportedAt === endedAt ? w : { reportedAt: endedAt, count: 0, lastAt: null as string | null, stuckEmitted: false };
            // A second look at the same count (another path nudged meanwhile) must not send again.
            if (mine.count !== entry.count) continue;
            mine.count += 1;
            mine.lastAt = iso;
            const stuck = mine.count >= STUCK_AFTER_NUDGES && !mine.stuckEmitted;
            if (stuck) mine.stuckEmitted = true;
            run.managerWatch.steps[entry.stepId] = mine;
            const waitedMs = Math.max(0, now - Date.parse(endedAt));
            out.push({ stepId: entry.stepId, attempt: live.n, outcome: live.report?.outcome ?? live.turnEnd ?? "none", summary: live.report?.summary ?? live.lastMessage ?? "", waitedMin: Math.round(waitedMs / 60_000), waitedMs, count: mine.count, stuck });
          }
          return out;
        });
        if (sent.length === 0) continue;
        // A manager whose session cannot call the plugin's tools cannot act on the report, however often it is
        // prompted: reopen its session once, and hand the run over when that does not give it the tools.
        const repair = await this.managerOperation(runId, () => this.repairManagerSession(runId, managerId)).catch((error: unknown) => {
          console.error(`[playbooks] could not repair the session of manager ${managerId}:`, errorText(error));
          return "none" as const;
        });
        if (repair === "replaced") continue;
        this.busyManagers.add(managerId);
        try {
          await this.managerOperation(runId, async () => {
            const live = this.store.get(runId)!;
            if (live.managerAgentId !== managerId || live.managerQuotaBlockedId === managerId) return;
            await this.api().agents.ref(managerId).send(`${MANAGER_WAKEUP_ROLE}\n\n${managerWaitingNudge(runId, sent)}`, { activeTurnBehavior: "steer" });
          });
          this.wokenManagers.add(managerId);
        } catch (error) {
          this.busyManagers.delete(managerId);
          console.error(`[playbooks] could not prompt manager of ${runId} about its reported steps:`, errorText(error));
          continue;
        }
        for (const entry of sent.filter((item) => item.stuck)) {
          await this.bus.emit("step.waiting_manager_stuck", { ...runFieldsOf(current), stepId: entry.stepId, attempt: entry.attempt, outcome: entry.outcome, summary: entry.summary.slice(0, 500), waitingMs: entry.waitedMs, nudges: entry.count, managerAgentId: managerId }, { runId, source: "runs" });
        }
      } finally {
        this.nudging.delete(runId);
      }
    }
  }

  /** Run ids with a watchdog prompt in flight: a run never gets two at once. */
  private readonly nudging = new Set<string>();

  /** Managers already replaced because their session could not call the plugin's tools: never a second time. */
  private readonly managerTakeovers = new Set<string>();

  /**
   * The plugin tool the manager's own timeline shows it could not call, or null.
   *
   * Read-only, and only for an idle manager: a session mid-turn has not finished saying what it can do.
   */
  private async managerToolGap(agentId: string, after: string | null): Promise<string | null> {
    const handle = this.api().agents.ref(agentId);
    const snapshot = await handle.refresh().catch(() => null);
    const agent = snapshot?.agent;
    if (!agent || agent.archivedAt) return null;
    if (agent.status !== "idle" || agent.activeTurn || (agent.pendingPermissions?.length ?? 0) > 0) return null;
    const page = await handle.timeline.refetch({ direction: "tail", limit: 30 }).catch(() => null);
    if (!page) return null;
    const entries = page.entries as unknown as Array<{ timestamp?: string; item?: Record<string, unknown> }>;
    const threshold = after === null ? null : Date.parse(after);
    const eligible = threshold === null ? entries : entries.filter((entry) => Date.parse(entry.timestamp ?? "") > threshold);
    return missingManagerTool(eligible, MANAGER_TOOL_NAMES);
  }

  /**
   * A manager whose session cannot call the plugin's tools stops its run until a human notices. The plugin
   * reloads that session once (a reload restarts the provider process, which re-reads the tool catalog), and,
   * when a new missing-tool failure occurs after the reload, hands the run to a new manager from the playbook's tier.
   * Returns what it did: `none` leaves the run to the watchdog's prompt.
   */
  private async repairManagerSession(runId: string, managerId: string): Promise<"none" | "reloaded" | "replaced"> {
    const run = this.store.get(runId);
    if (!run || run.managerAgentId !== managerId || !isActive(run) || isPaused(run) || isManagerless(run)) return "none";
    const tool = await this.managerToolGap(managerId, run.managerWatch.sessionReloadAt);
    if (!tool) return "none";
    if (run.managerWatch.sessionReloadAt === null) {
      try {
        await this.api().agents.ref(managerId).reload();
      } catch (error) {
        console.error(`[playbooks] could not reload the session of manager ${managerId}:`, errorText(error));
        return "none";
      }
      const at = nowIso();
      console.log(`[playbooks] reloaded the session of manager ${managerId} of ${runId}: its own timeline shows it cannot call ${tool}`);
      await this.store.mutate(runId, (current) => {
        if (current.managerAgentId !== managerId) return;
        current.managerWatch.sessionReloadAt = at;
        engine.noteEvent(current, "manager_session_reloaded", null, `its session could not call ${tool}; the plugin reopened it (a reload re-reads the tool catalog)`, at);
      });
      return "reloaded";
    }
    // The reload did not give the session the tools: another prompt only burns tokens.
    if (this.managerTakeovers.has(managerId)) return "none";
    if (!(await this.replaceManagerWithoutTools(runId, managerId, tool))) return "none";
    this.managerTakeovers.add(managerId);
    return "replaced";
  }

  /** Hands a run whose manager cannot call the plugin's tools to a new manager from the playbook's tier. */
  private async replaceManagerWithoutTools(runId: string, managerId: string, tool: string): Promise<boolean> {
    const run = this.store.get(runId);
    if (!run || run.managerAgentId !== managerId) return false;
    const replacement = await this.createReplacementManager(run.workspaceId, run.playbook).catch((error: unknown) => {
      console.error(`[playbooks] could not create a manager for ${runId} in place of ${managerId}:`, errorText(error));
      return null;
    });
    if (!replacement) return false;
    const replaced = await this.store.mutate(runId, (current) => {
      if (current.managerAgentId !== managerId || !isActive(current) || isPaused(current)) return false;
      engine.replaceManager(current, replacement.id, `its session could not call the plugin's tool ${tool}`, nowIso());
      return true;
    });
    if (!replaced) {
      await this.api().agents.ref(replacement.id).archive().catch(() => undefined);
      return false;
    }
    // Never archive the old manager: Paseo archives an agent's children with it.
    const current = this.store.get(runId)!;
    this.busyManagers.delete(managerId);
    this.wokenManagers.delete(managerId);
    this.gateManagers.delete(managerId);
    const reported = Object.entries(current.steps).filter(([, state]) => state.status === "reported").map(([id]) => id);
    const note = reported.length > 0 ? `\n\nSteps waiting for complete_step: ${reported.join(", ")}. Read them with get_run (view "full" shows their reports) and complete them.` : "";
    await replacement
      .send(`${managerTakeover(current, engine.readySteps(current), `in place of a manager whose session could not call the playbook's tools (${tool})`)}${note}`)
      .catch((error: unknown) => console.error(`[playbooks] could not hand ${runId} to its new manager ${replacement.id}:`, errorText(error)));
    return true;
  }

  /** A page of any agent's timeline, newest first when no cursor is given, else the entries before it. `reader`: the agent that asks (see `agentToRead`). */
  async readTimeline(named: string, options: { limit: number; before?: { epoch: string; seq: number } }, reader?: string) {
    const { agentId, host } = this.hostedAgents().length > 0 ? await this.agentToRead(named, reader) : { agentId: named, host: null };
    if (host) return this.readRemoteTimeline(host, agentId, options);
    const handle = this.api().agents.ref(agentId);
    const page = await handle
      .timeline.refetch(options.before ? { direction: "before", cursor: options.before, limit: options.limit } : { direction: "tail", limit: options.limit })
      .catch((error: unknown) => {
        throw new UserError(`cannot read agent "${agentId}": ${error instanceof Error ? error.message : String(error)}`);
      });
    return { entries: page.entries, hasOlder: page.hasOlder, startCursor: page.startCursor };
  }

  /**
   * The agent an id means to the one that asks, when hosts have agents too: the one with this id in the runs it manages, else the one of
   * this daemon, else the only one on a host. `serverId/id` names one for sure, and is asked for when a run has two.
   */
  private async agentToRead(named: string, reader: string | undefined): Promise<{ agentId: string; host: StepHost | null }> {
    const exact = this.remoteOf(named);
    if (exact) return exact;
    const slash = named.lastIndexOf("/");
    if (slash > 0 && (await this.hosts.isOwnDaemon(named.slice(0, slash)).catch(() => false))) return { agentId: named.slice(slash + 1), host: null };
    const namesakes = this.hostedNamesakes(named);
    if (namesakes.length === 0) return { agentId: named, host: null };
    const unclear = (found: HostedAgent[], here: boolean) => new UserError(`${found.length + (here ? 1 : 0)} agents have the id "${named}": ${found.map((agent) => `"${hostedKey(agent)}" is the one on host "${agent.host.serverId}"`).join(", ")}${here ? ', and the one of this daemon has the id of this daemon (list_hosts) before the "/" instead' : ""}. Name the one you mean this way`);
    const mine = reader === undefined ? [] : this.runsOfManager(reader);
    const [here, there] = [mine.some((run) => hasAgentHere(run, named)), this.hostedNamesakes(named, mine)];
    if (there.length + (here ? 1 : 0) > 1) throw unclear(there, here);
    if (there.length === 1) return there[0]!;
    if (here || this.knowsHere(named) || (await this.api().agents.ref(named).refresh().catch(() => null))) return { agentId: named, host: null };
    if (namesakes.length > 1) throw unclear(namesakes, false);
    return namesakes[0]!;
  }

  /** `readTimeline` for a step agent on another host. */
  private async readRemoteTimeline(host: StepHost, agentId: string, options: { limit: number; before?: { epoch: string; seq: number } }) {
    try {
      const page = await this.hosts.repeatable(host, (api) => api.agents.ref(agentId).timeline
        .refetch(options.before ? { direction: "before", cursor: options.before, limit: options.limit } : { direction: "tail", limit: options.limit }));
      return { entries: page.entries, hasOlder: page.hasOlder, startCursor: page.startCursor };
    } catch (error) {
      throw new UserError(`cannot read agent "${agentId}": ${hostText(errorText(error))}`);
    }
  }

  /** A run a tool only reads: any run, whoever manages it. Writes go through ownedRun. */
  readableRun(callerId: string, runId: string | undefined): Run {
    if (!runId) return this.ownedRun(callerId, runId);
    const run = this.store.get(runId);
    if (!run) {
      for (const [workspaceId, reservations] of this.reservations) {
        const reservation = reservations.find((entry) => entry.runId === runId && entry.verifiedLaunch);
        if (reservation) throw new UserError(`run "${runId}" is still starting in workspace ${workspaceId}. Repeat the same start to resume a readiness failure; if manager creation failed, inspect the workspace before using recover_launch.`);
      }
    }
    if (!run && this.isReservedRun(runId)) throw new UserError(`run "${runId}" is still starting: its Playbook Manager creates the run record within a minute; ask again then (do not start it again)`);
    if (!run) throw new UserError(`unknown run "${runId}"`);
    return run;
  }

  /** The step an agent works for. */
  private stepRunOf(agent: AgentKey): { run: Run; stepId: string } | null {
    for (const run of this.store.list()) {
      const found = engine.findAttemptByAgent(run, agent);
      if (found) return { run, stepId: found.stepId };
    }
    return null;
  }

  async orphaned(run: Run): Promise<boolean> {
    if (isManagerless(run)) return false;
    if (!run.managerAgentId) return true;
    // A transport error is not proof of orphanhood.
    const snapshot = await this.api().agents.ref(run.managerAgentId).refresh();
    return !snapshot || Boolean(snapshot.agent.archivedAt) || snapshot.agent.status === "closed";
  }

  private async projectRootFor(agentId: string, projectId: string) {
    if (this.worksForRun(await this.keyHere(agentId))) throw new UserError("Only a coordinator conversation can target a project.");
    const coordinator = await this.projectManagerRegistry.findByAgent(agentId);
    if (coordinator && coordinator.projectId !== projectId) throw new UserError("That project is outside this coordinator's scope.");
    const { projects } = await this.api().projects.list();
    const target = projects.find(project => project.projectId === projectId);
    if (!target?.projectRootPath) throw new UserError("Unknown or inaccessible local project.");
    return target.projectRootPath;
  }

  async verifiedTarget(agentId: string, projectId: string) {
    return this.verifiedProjectPlaybooks(projectId, await this.projectRootFor(agentId, projectId));
  }

  async adoptRun(agent: { id: string; workspaceId: string | null }, runId: string, takeOver = false, expectedManagerId?: string) {
    const run = this.store.get(runId);
    if (!run) throw new UserError("Unknown run.");
    if (this.worksForRun(await this.keyHere(agent.id))) throw new UserError("A worker cannot adopt runs.");
    const coordinator = await this.projectManagerRegistry.findByAgent(agent.id);
    if (coordinator && coordinator.projectId !== run.projectId) throw new UserError("That run is outside this coordinator's scope.");
    if (!agent.workspaceId || (await this.lookupWorkspace(agent.workspaceId))?.projectId !== run.projectId) await this.projectRootFor(agent.id, run.projectId);
    return this.transferManager(runId, agent.id, takeOver, expectedManagerId, true);
  }

  private async transferManager(runId: string, agentId: string, takeOver: boolean, expected: string | undefined, requireExpected: boolean) {
    return this.managerOperation(runId, async () => {
      await this.store.mutate(runId, async run => {
        if (!isActive(run) || run.archivedAt || isManagerless(run)) throw new UserError("Only active managed runs or pipelines can be adopted.");
        if (run.managerAgentId === agentId) return;
        if (expected !== undefined && expected !== run.managerAgentId) throw new UserError("Manager changed. Check get_run before retrying.");
        if (!await this.orphaned(run) && (!takeOver || (requireExpected && !expected))) {
          throw new UserError("A live manager owns this run. Pass takeOver: true" + (requireExpected ? " with its expectedManagerId." : "."));
        }
        engine.replaceManager(run, agentId, "conversation adoption", nowIso());
        run.callerManagerId = agentId;
        run.managerQuotaBlockedId = null;
        run.managerRecoveryPrompt = null;
      });
      return this.store.get(runId)!;
    });
  }

  pipelineState(run: Run) {
    if (!isPipeline(run)) return {};
    return { batches: this.batchesOf(run.id).filter(batch => isActive(batch) || this.followUpsPending(batch.id).length > 0).map(batch => ({
      runId: batch.id, stage: batch.batch!.stage, status: batch.status, managerAgentId: batch.managerAgentId,
      gates: batch.gates.filter(g => g.status === "pending").map(g => ({ id: g.id, stepId: g.stepId, summary: g.summary })),
      jobs: batch.jobs.map(job => job.id), pendingFollowUps: this.followUpsPending(batch.id).map(job => job.id),
    })) };
  }

  /** The run a manager tool refers to; must belong to that manager. */
  ownedRun(managerId: string, runId: string | undefined): Run {
    const candidates = runId ? [] : this.runsOfManager(managerId).filter(isActive);
    if (candidates.length > 1) throw new UserError(`Several active runs (${candidates.map(run => run.id).join(", ")}). Pass runId.`);
    const run = runId ? this.store.get(runId) : candidates[0] ?? this.runsOfManager(managerId)[0];
    if (!run) throw new UserError(runId ? `unknown run "${runId}"` : "you have no run; call start_playbook first");
    if (isManagerless(run)) throw new UserError(`run ${run.id} has no Playbook Manager (manager.mode: none): the plugin starts its steps, applies the reports, opens the gates and stops the run on a failure by itself. Nothing to start, complete, nudge or request; a human decides its gates in the panel`);
    if (this.recoveringManagers.has(managerId)) throw new UserError("manager recovery is in progress; retry after ownership is settled");
    if (run.managerAgentId !== managerId) throw new UserError(`run ${run.id} belongs to another manager`);
    return run;
  }

  // ---------------------------------------------------------------- manager wake-ups

  private async enqueue(runId: string, lines: string[]): Promise<void> {
    if (lines.length === 0) return;
    // No manager (manager.mode: none): nobody reads an inbox; the plugin acts on the run's state itself.
    const target = this.store.get(runId);
    if (target && isManagerless(target)) return;
    await this.store.mutate(runId, (run) => {
      run.inbox.push(`[playbooks] ${run.id} · ${lines.join(" ")}`);
    });
  }

  /** Sends queued wake-ups to the manager when it is idle, merged into one prompt. A paused run keeps them until resume. */
  async deliver(runId: string): Promise<void> {
    return this.managerOperation(runId, () => this.deliverManager(runId));
  }

  private async deliverManager(runId: string): Promise<void> {
    const run = this.store.get(runId);
    // Automatic handoffs may have created an unowned pipeline.
    if (!run || !run.managerAgentId || isManagerless(run) || (run.inbox.length === 0 && !run.managerRecoveryPrompt) || run.managerQuotaBlockedId === run.managerAgentId || isPaused(run) || this.busyManagers.has(run.managerAgentId)) return;
    if (this.retiredManagers.has(run.managerAgentId)) return;
    const inbox = [...run.inbox];
    const takeover = run.managerRecoveryPrompt;
    const text = [MANAGER_WAKEUP_ROLE, `[playbooks] ${run.id} · ${run.playbook.id} · workspace ${run.workspaceId}. Pass runId "${run.id}" on manager commands.`, takeover, ...inbox].filter(Boolean).join("\n\n");
    if (!text) return;
    try {
      this.busyManagers.add(run.managerAgentId);
      await this.api().agents.ref(run.managerAgentId).send(text, { activeTurnBehavior: "steer" });
      this.wokenManagers.add(run.managerAgentId);
      await this.store.mutate(runId, (current) => {
        if (current.managerRecoveryPrompt === takeover) current.managerRecoveryPrompt = null;
        if (inbox.every((line, index) => current.inbox[index] === line)) current.inbox.splice(0, inbox.length);
      });
    } catch (error) {
      this.busyManagers.delete(run.managerAgentId);
      console.error(`[playbooks] could not wake manager of ${runId}:`, errorText(error));
    }
  }

  /** Tracked for every agent: a manager's first turn starts before its run exists. */
  /** The manager just read the full run state: queued wake-ups are stale. */
  async clearInbox(runId: string, managerId?: string): Promise<void> {
    if ((this.store.get(runId)?.inbox.length ?? 0) === 0) return;
    await this.store.mutate(runId, (run) => {
      if (!managerId || run.managerAgentId === managerId) run.inbox = [];
    });
  }

  onTurnStarted(agentId: string): void {
    this.busyManagers.add(agentId);
  }

  async onManagerTurnEnded(agentId: string): Promise<void> {
    this.busyManagers.delete(agentId);
    if (this.retiredManagers.has(agentId)) return this.archiveStepAgent(agentId);
    // A manager that ends its turn with a hand-off pending (see chaseFollowUps) is woken again, or retired once none is.
    await this.chaseFollowUps();
    // A step left ready for it while it was mid-turn (never a silent stall).
    for (const run of this.runsOfManager(agentId)) await this.noticeReadySteps(run.id).catch((error: unknown) => console.error("[playbooks] ready-step notice failed:", errorText(error)));
    for (const run of this.runsOfManager(agentId)) await this.deliver(run.id);
    await this.compactManager(agentId);
    // Event notices held while this agent was in its turn (unless the above started a new one).
    if (!this.busyManagers.has(agentId)) await this.bus.flush();
  }

  /**
   * Sends `/compact` to a manager that is idle with nothing queued, after it handled a wake-up
   * or a gate decision, when the run's `manager.compact` asks for it. Sent like any message
   * (not as an agent), which is what makes Claude Code run it as a command. Never mid-turn, and
   * never while a wake-up waits: the next wake-up would find a manager compacting.
   */
  private async compactManager(agentId: string): Promise<void> {
    const woke = this.wokenManagers.has(agentId);
    const gate = this.gateManagers.has(agentId);
    if (!woke && !gate) return;
    if (this.busyManagers.has(agentId) || this.retiredManagers.has(agentId)) return;
    const runs = this.runsOfManager(agentId).filter((run) => isActive(run));
    if (runs.length !== 1 || runs.some((run) => isPaused(run) || run.inbox.length > 0)) return;
    this.wokenManagers.delete(agentId);
    this.gateManagers.delete(agentId);
    const policy = runs[0]!.playbook.managerCompact;
    if (policy === "never" || (policy === "on_gate_decided" && !gate)) return;
    try {
      if (typeof policy === "object") {
        const current = await this.api().agents.ref(agentId).refresh();
        // A zero (or missing) reading is the one right after a compaction: not a size.
        const used = current?.agent.lastUsage?.contextWindowUsedTokens ?? 0;
        if (used <= policy.above_tokens) return;
      }
      await this.managerOperation(runs[0]!.id, async () => {
        const live = this.store.get(runs[0]!.id)!;
        if (live.managerAgentId !== agentId || live.managerQuotaBlockedId === agentId || isPaused(live)) return;
        this.busyManagers.add(agentId);
        await this.api().agents.ref(agentId).send("/compact");
      });
    } catch (error) {
      this.busyManagers.delete(agentId);
      console.error(`[playbooks] could not compact manager ${agentId}:`, errorText(error));
    }
  }

  private async applyEffects(runId: string, effects: Pick<engine.Effects, "cancelAgents" | "archiveAgents">, cleanup?: "commit" | "recover"): Promise<void> {
    let failed = false;
    for (const agentId of effects.cancelAgents) {
      this.clearTimeout(agentId);
      // Archiving stops it too.
      if (effects.archiveAgents.includes(agentId)) continue;
      if (isScriptAttempt(agentId)) {
        this.stopScript(agentId);
        continue;
      }
      if (isHandoffAttempt(agentId)) {
        await this.withdrawHandoff(runId, agentId, "its hand-off step was canceled or reset");
        continue;
      }
      if (isFanoutAttempt(agentId)) {
        await this.cancelFanoutChildren(runId, agentId, "its fan-out step was canceled or reset, or its run ended").catch((error) => {
          if (!cleanup) throw error;
          failed = true;
          console.error(`[playbooks] fan-out cleanup of ${runId} failed:`, errorText(error));
        });
        continue;
      }
      const remote = this.remoteOf(agentId, runId);
      if (remote) {
        if (!(await this.stopRemoteAgent(remote.agentId, remote, false))) failed = true;
        continue;
      }
      const agent = this.api().agents.ref(agentId);
      if (cleanup === "recover") {
        // A crash can also occur after an interrupt but before clearing the receipt.
        const current = await agent.refresh();
        if (!current || current.agent.archivedAt || current.agent.status !== "running") continue;
      }
      await agent.reload().catch((error) => {
        failed = true;
        console.error(`[playbooks] could not stop agent ${agentId}:`, errorText(error));
      });
    }
    for (const agentId of effects.archiveAgents) {
      await this.archiveStepAgent(agentId, runId, () => { failed = true; });
    }
    if (cleanup && failed) throw new Error("Agent cleanup pending recovery");
  }

  /** Archives a step agent the run no longer needs, which ends its session; already archived is fine. */
  private async archiveStepAgent(agentId: AgentKey, runId?: string, onFailure?: () => void): Promise<void> {
    if (isUnstartedAttempt(agentId)) return;
    const remote = this.remoteOf(agentId, runId);
    if (remote) {
      if (!(await this.stopRemoteAgent(remote.agentId, remote, true))) onFailure?.();
      return;
    }
    const agent = this.api().agents.ref(agentId);
    try {
      const current = await agent.refresh();
      if (!current || current.agent.archivedAt) return;
      await agent.archive();
    } catch (error) {
      onFailure?.();
      console.error(`[playbooks] could not archive agent ${agentId}:`, errorText(error));
    }
  }

  /**
   * What the receipt of a cancellation still has to end. It names agents of this daemon only: the orders for those on other hosts are
   * saved with it, in `remoteStops`. A receipt written before that names them too, by an id without its host.
   */
  private cleanupOf(run: Run, receipt: Pick<engine.Effects, "cancelAgents" | "archiveAgents">): Pick<engine.Effects, "cancelAgents" | "archiveAgents"> {
    const keys = (ids: string[]) => ids.flatMap((id) => {
      const hosted = hasAgentHere(run, id) ? [] : hostedAgentsOf(run).filter((agent) => agent.agentId === id).map(hostedKey);
      return hosted.length > 0 ? [...new Set(hosted)] : [id];
    });
    return { cancelAgents: keys(receipt.cancelAgents), archiveAgents: keys(receipt.archiveAgents) };
  }

  // ---------------------------------------------------------------- gate deciders

  /** The pending or closed gate whose role decider is this agent. */
  private deciderOf(agent: AgentKey): { run: Run; gate: Gate } | null {
    for (const run of this.store.list()) {
      const gate = run.gates.find((candidate) => deciderAgent(candidate) === agent);
      if (gate) return { run, gate };
    }
    return null;
  }

  /** Starts the role decider of each open gate that has none yet, and stops those of gates closed without them. */
  private async runDeciders(): Promise<void> {
    for (const run of this.store.list()) {
      for (const gate of run.gates) {
        const agent = deciderAgent(gate);
        // Its own decision is stopped when its turn ends, not during the tool call.
        if (!agent || gate.status === "pending" || gate.decidedVia === "role" || this.stoppedDeciders.has(agent)) continue;
        this.stoppedDeciders.add(agent);
        await this.archiveStepAgent(agent, run.id);
      }
      if (!isActive(run) || isPaused(run) || isPipeline(run)) continue;
      for (const gate of run.gates) {
        if (gate.status !== "pending" || gate.decider.by !== "role" || gate.deciderAgentId || gate.escalated !== null) continue;
        if (this.deciderHost(run, gate)) {
          // Beside the tick, which does not wait for another host.
          if (!this.startingDeciders.has(`${run.id}/${gate.id}`)) {
            void this.startDecider(run.id, gate.id)
              .catch((error: unknown) => (this.disposed ? undefined : this.escalate(run.id, gate.id, `its agent could not start: ${hostText(errorText(error), HOST_ERROR_MAX)}`)))
              .catch((error: unknown) => console.error(`[playbooks] could not leave gate ${gate.id} of ${run.id} to a human:`, errorText(error)));
          }
          continue;
        }
        await this.startDecider(run.id, gate.id).catch((error: unknown) => this.escalate(run.id, gate.id, `its agent could not start: ${errorText(error)}`));
      }
    }
  }

  private async startDecider(runId: string, gateId: string): Promise<void> {
    const key = runId + "/" + gateId;
    const pending = this.startingDeciders.get(key);
    if (pending) return pending;
    const activation = this.restricting.get(runId);
    // Each gate has its own reservation. Re-read state after a simultaneous
    // activation has committed or failed, even if no further tick arrives.
    const dispatch = activation
      ? activation.catch(() => undefined).then(() => this.dispatchDecider(runId, gateId))
      : this.dispatchDecider(runId, gateId);
    this.startingDeciders.set(key, dispatch);
    try {
      await dispatch;
    } finally {
      this.startingDeciders.delete(key);
    }
  }

  private async dispatchDecider(runId: string, gateId: string): Promise<void> {
    const run = this.store.get(runId)!;
    const gate = run.gates.find((candidate) => candidate.id === gateId)!;
    guardDecider(run, gate, null);
    const role = run.playbook.roles[gate.decider.role ?? ""];
    if (!role) throw new UserError(`role "${gate.decider.role}" is not in the run's playbook`);
    await verifyResources(role, engine.workDir(run));
    const choices = choicesOfGate(gate, engine.stepDef(run, gate.stepId));
    const host = this.deciderHost(run, gate);
    if (host) return this.dispatchRemoteDecider(run, gate, role, choices, host);
    const config = await this.stepAgentConfig(run, { id: gate.stepId, agent: gate.decider.agent ?? role.agent }, GATE_TOOL_NAMES);
    guardDecider(this.store.get(runId)!, gate, null);
    const agent = await this.api()
      .workspaces.ref(run.workspaceId)
      .agents.create({
        config: withCodexQuestionGuidance({ ...config, systemPrompt: gateDeciderSystemPrompt(run.playbook, gate, role, choices, run) }),
        ...this.workerParent(run),
        title: `${run.playbook.title} · ${role.title} · ${gate.id}`,
        labels: { [RUN_LABEL]: run.id, [GATE_LABEL]: gate.id },
      });
    try {
      await this.store.mutate(runId, (current) => {
        guardDecider(current, gate, null);
        engine.startGateDecider(current, gateId, agent.id, nowIso());
      });
      guardDecider(this.store.get(runId)!, gate, agent.id);
    } catch (error) {
      await this.archiveStepAgent(agent.id).catch(() => undefined);
      throw error;
    }
    await agent.send(gateDeciderPrompt(run, gate, choices));
  }

  /** The other host a gate's role decider runs on; null for the plugin's own daemon. */
  private deciderHost(run: Run, gate: Gate): StepHost | null {
    return (gate.decider.agent ?? run.playbook.roles[gate.decider.role ?? ""]?.agent)?.host ?? null;
  }

  /** `dispatchDecider` on another host. It has no tools of the plugin: its decision is read from its conversation. */
  private async dispatchRemoteDecider(run: Run, gate: Gate, role: Role, choices: GateChoice[], host: StepHost): Promise<void> {
    if (run.planningOnly) throw new UserError("Planning only: a decider on another host is not guarded");
    const agentSettings = gate.decider.agent ?? role.agent ?? {};
    const step = { ...engine.stepDef(run, gate.stepId), agent: agentSettings, route: undefined };
    const { targets, free, blocks } = await this.remoteTargets(run, step, host);
    const target = free ?? targets[0]!;
    await this.noteHostUsageSkips(run, step, host, targets.slice(0, targets.indexOf(target)).flatMap((candidate) => {
      const block = blocks.get(targetName(candidate));
      return block ? [{ name: targetName(candidate), block }] : [];
    }));
    const config = await this.hosts.repeatable(host, (api) => this.remoteStepConfig(run, step, api, target));
    await this.archiveOrphans(run.id, host, { gate: gate.id });
    const owed = owedPrompt(remoteDeciderPrompt(run, gate, choices), run.id, gate.id);
    const agent = await this.createRemoteAgent(run.id, host, {
      config: withCodexQuestionGuidance({ ...config, systemPrompt: remoteDeciderSystemPrompt(run.playbook, gate, role, choices, host) }),
      title: `${run.playbook.title} · ${role.title} · ${gate.id}`,
      labels: { [RUN_LABEL]: run.id, [GATE_LABEL]: gate.id },
    });
    try {
      await this.store.mutate(run.id, (current) => {
        const live = current.gates.find((candidate) => candidate.id === gate.id);
        if (!isActive(current) || live?.status !== "pending" || live.escalated !== null || live.deciderAgentId) throw new UserError("the gate no longer waits for a decider");
        engine.startGateDecider(current, gate.id, agent.id, nowIso());
        live.remoteDecider = { host, since: nowIso(), owed };
        current.version = HOSTED_RUN_VERSION;
      });
      await agent.send(owed.text).catch((error: unknown) => {
        throw new UserError(hostFailure(host, "did not take the question", error));
      });
      await this.clearDeciderOwed(run.id, gate.id);
    } catch (error) {
      if (!this.disposed) await this.stopRemoteAgent(agent.id, { host, runId: run.id }, true);
      throw error;
    }
    this.remoteDeciders.watch(run.id, gate.id, agent.id);
  }

  /** The host of a gate's decider has its question. */
  private async clearDeciderOwed(runId: string, gateId: string, resent = false): Promise<void> {
    await this.store.mutate(runId, (run) => {
      const decider = run.gates.find((candidate) => candidate.id === gateId)?.remoteDecider;
      if (!decider) return;
      delete decider.owed;
      if (resent) decider.since = nowIso();
    });
  }

  /** report_gate_decision: the role decider picks a choice, or leaves the gate to a human. */
  async reportGateDecision(agentId: string, input: { decision: string; comment: string }): Promise<string> {
    const found = this.deciderOf(await this.keyHere(agentId));
    if (!found) throw new UserError("not found: you are not deciding a gate of a playbook run");
    return this.decideAsRole(found.run.id, found.gate.id, input);
  }

  /** What the role decider of a gate says of it. */
  private async decideAsRole(runId: string, gateId: string, input: { decision: string; comment: string }): Promise<string> {
    const run = this.store.get(runId)!;
    const gate = run.gates.find((candidate) => candidate.id === gateId)!;
    if (gate.status !== "pending") return `Gate ${gate.id} is already decided (${gate.status}${gate.decidedVia ? ` via ${gate.decidedVia}` : ""}). Stop here: end your turn.`;
    if (gate.escalated !== null) return `Gate ${gate.id} was already left to a human. Stop here: end your turn.`;
    if (!input.comment.trim()) throw new UserError("comment: give your reason");
    if (input.decision === "escalate") {
      await this.escalate(run.id, gate.id, input.comment);
      return `Gate ${gate.id} is left to a human. Stop here: end your turn.`;
    }
    const role = gate.decider.role ?? "?";
    const result = await this.decideGate(run.id, gate.id, { decision: input.decision, comment: input.comment.trim(), by: role, via: "role", now: nowIso() });
    if (!result.alreadyDecided) {
      const current = this.store.get(run.id)!;
      // Quiet while the run goes on by itself: the decision is in the run log.
      if (this.managerNeeded(current)) {
        await this.enqueue(run.id, [
          `Gate ${gate.stepId} ${input.decision} by role "${role}": "${input.comment.trim()}".`,
          current.status === "running" ? `Ready: ${engine.readyList(current, engine.readySteps(current)) || "none"}.` : `Run is ${current.status}.`,
        ]);
        await this.deliver(run.id);
      }
    }
    return `Decision "${input.decision}" recorded for gate ${gate.id}. Stop here: end your turn.`;
  }

  /** escalate_gate: the manager of a manager-decided gate hands it to a human before asking one in chat. */
  async escalateByManager(managerId: string, runId: string, ref: string, reason: string): Promise<string> {
    const run = this.ownedRun(managerId, runId);
    const gate = engine.findGate(run, ref);
    if (!gate) throw new UserError(`no gate "${ref}" in run ${run.id}`);
    if (gate.status !== "pending") return `Gate ${gate.id} is already decided (${gate.status}${gate.decidedVia ? ` via ${gate.decidedVia}` : ""}). Nothing to escalate.`;
    if (gate.decider.by !== "manager") throw new UserError(`gate "${gate.id}" is decided by ${engine.deciderText(gate.decider)}, not by you: ask a human as usual, no escalate_gate`);
    if (gate.escalated !== null) return `Gate ${gate.id} was already left to a human. Ask one.`;
    if (!reason.trim()) throw new UserError("reason: say why you leave it to a human");
    await this.store.mutate(run.id, (current) => engine.escalateGate(current, gate.id, reason, nowIso()));
    const current = this.store.get(run.id)!;
    const updated = current.gates.find((candidate) => candidate.id === gate.id)!;
    return `Gate ${gate.id} is left to a human. ${askHumanText(updated, choicesOfGate(updated, engine.stepDef(current, updated.stepId)))}`;
  }

  /** The manager or role decider leaves the gate to a human: the manager is told to ask one. */
  private async escalate(runId: string, gateId: string, reason: string): Promise<void> {
    const escalated = await this.store.mutate(runId, (current) => engine.escalateGate(current, gateId, reason, nowIso()));
    if (!escalated) return;
    const run = this.store.get(runId)!;
    const gate = run.gates.find((candidate) => candidate.id === gateId)!;
    await this.enqueue(runId, [
      `${engine.deciderText(gate.decider)} left gate ${gate.id} ("${gate.stepId}") to a human: ${gate.escalated}.`,
      askHumanText(gate, choicesOfGate(gate, engine.stepDef(run, gate.stepId))),
    ]);
    await this.deliver(runId);
    // A batch's gate is now announced to the runs whose jobs it carries.
    if (run.batch) await this.tick();
  }

  private async onDeciderTurnEnded(runId: string, gateId: string, agentId: string, outcome: "completed" | "failed" | "canceled"): Promise<void> {
    const run = this.store.get(runId);
    const gate = run?.gates.find((candidate) => candidate.id === gateId);
    if (!run || !gate) return;
    if (gate.status === "pending" && gate.escalated === null) {
      if (outcome === "completed" && !this.remindedDeciders.has(agentId) && !isPaused(run)) {
        this.remindedDeciders.add(agentId);
        const sent = await this.api()
          .agents.ref(agentId)
          .send(gateDecisionReminder(gate.id))
          .then(() => true, () => false);
        if (sent) return;
      }
      await this.escalate(runId, gateId, outcome === "completed" ? "its agent ended without a decision" : `its agent's turn ${outcome}`);
    }
    if (this.stoppedDeciders.has(agentId) || engine.stepDef(run, gate.stepId).archiveAgents === false) return;
    this.stoppedDeciders.add(agentId);
    await this.archiveStepAgent(agentId);
  }

  /** After a daemon restart: a role decider cut mid-turn is asked to carry on; one that is gone escalates. */
  private async reconcileDeciders(runId: string): Promise<void> {
    for (const gate of this.store.get(runId)?.gates ?? []) {
      if (gate.status !== "pending" || !gate.deciderAgentId || gate.escalated !== null) continue;
      if (gate.remoteDecider) {
        // This restart did not cut its turn: wait for it again, or read what it decided meanwhile.
        this.remoteDeciders.watch(runId, gate.id, gate.deciderAgentId);
        continue;
      }
      const agent = await this.api().agents.ref(gate.deciderAgentId).refresh().catch(() => null);
      if (agent?.agent.status === "running") continue;
      if (!agent || agent.agent.archivedAt) {
        await this.escalate(runId, gate.id, "its agent was lost in a daemon restart");
        continue;
      }
      this.remindedDeciders.add(gate.deciderAgentId);
      const sent = await this.api()
        .agents.ref(gate.deciderAgentId)
        .send(gateDecisionReminder(gate.id))
        .then(() => true, () => false);
      if (!sent) await this.escalate(runId, gate.id, "its agent could not be resumed after a daemon restart");
    }
  }

  // ---------------------------------------------------------------- manager tools

  async startPlaybook(
    manager: { id: string; workspaceId: string | null; cwd: string },
    playbookId: string,
    inputs: Record<string, unknown>,
    options: { playbook?: Playbook; name?: string; hold?: boolean; priority?: number; quotaExempt?: boolean; recoveredLaunchId?: string; verifiedLaunchId?: string; inPlaceLaunchId?: string; external?: ExternalRunCheckout; pauseForKickoffRecovery?: boolean; kickoffAfterSave?: boolean; callerManager?: boolean; beforeCreate?: (runId: string) => Promise<void> } = {},
  ): Promise<Run> {
    if (!manager.workspaceId) throw new UserError("this agent has no workspace");
    const workspaceId = manager.workspaceId;
    const recovering = this.recoveringLaunches.get(workspaceId);
    if (recovering && recovering !== (options.recoveredLaunchId ?? options.verifiedLaunchId ?? options.inPlaceLaunchId)) throw new UserError("a launch is in progress in this workspace");
    this.workspaceStarts.set(workspaceId, (this.workspaceStarts.get(workspaceId) ?? 0) + 1);
    try {
      return await this.createRunInWorkspace({ ...manager, workspaceId }, playbookId, inputs, options);
    } finally {
      const count = this.workspaceStarts.get(workspaceId)!;
      if (count === 1) this.workspaceStarts.delete(workspaceId);
      else this.workspaceStarts.set(workspaceId, count - 1);
    }
  }

  private async createRunInWorkspace(
    manager: { id: string; workspaceId: string; cwd: string },
    playbookId: string,
    inputs: Record<string, unknown>,
    options: NonNullable<Parameters<Runtime["startPlaybook"]>[3]>,
  ): Promise<Run> {
    const workspace = await this.lookupWorkspace(manager.workspaceId);
    if (!workspace) throw new UserError("workspace not found");
    const workspaceDir = workspace.workspaceDirectory ?? manager.cwd;
    const repo = options.external?.checkout.repo ?? workspaceDir;
    let reservation = options.inPlaceLaunchId ? undefined : this.reservationFor(workspace.id, playbookId, inputs);
    const fingerprint = createHash("sha256").update(this.inFlightKey(workspace.projectId, playbookId, inputs)).digest("hex");
    const kickoff = kickoffMetadata(workspace.metadata);
    const stored = options.external ? null : kickoff
      ? await this.pendingKickoff(kickoff.fingerprint, kickoff.runId)
      : await this.matchingKickoff(fingerprint, workspace.id);
    const pending = stored?.workspaceId === workspace.id ? stored : null;
    if (pending && kickoff && (kickoff.fingerprint !== fingerprint || kickoff.runId !== pending.runId)) {
      throw new UserError("The playbook and inputs must match the pending manager kickoff.");
    }
    if (pending && (kickoff || !reservation) && !options.recoveredLaunchId) {
      const agent = manager.id ? (await this.api().agents.ref(manager.id).refresh())?.agent : null;
      if (agent?.workspaceId !== workspace.id || agent.labels?.[MANAGER_LABEL] !== "true" ||
          agent.labels?.[LAUNCH_RECOVERY_LABEL] !== pending.runId ||
          agent.labels?.[LAUNCH_RECOVERY_INPUTS_LABEL] !== fingerprint ||
          await currentRef(workspaceDir) !== pending.branch) {
        throw new UserError("The original manager and checkout must match this launch's saved kickoff.");
      }
    }
    const expected = options.recoveredLaunchId ?? options.verifiedLaunchId;
    if (expected && reservation?.runId !== expected) throw new UserError("the workspace launch reservation changed");
    let playbook: Playbook | null = options.playbook ?? (reservation && reservation.playbook.id === playbookId ? reservation.playbook : null);
    if (!playbook) {
      const loaded = await loadPlaybooks(workspaceDir, { projectId: workspace.projectId });
      const found = findEntry(loaded.entries, playbookId);
      if ("error" in found) throw new UserError(found.error);
      const entry = found.entry;
      if (!entry) throw new UserError(`no playbook "${playbookId}" in this workspace (have: ${loaded.entries.map((e) => e.id).join(", ") || "none"})`);
      if (!entry.playbook) throw new UserError(`playbook "${playbookId}" is invalid:\n${entry.errors.join("\n")}`);
      playbook = entry.playbook;
    }
    if (playbook.startAfter?.length && reservation?.checkedAttempt && reservation.parent) {
      const verified = engine.resolveRunInputs(playbook, inputs);
      if (reservation.projectId !== workspace.projectId || reservation.playbook !== playbook ||
          !verified.ok || canonicalJson(verified.inputs) !== canonicalJson(reservation.inputs))
        throw new UserError("The checked child launch requires its original definition and inputs.");
      this.assertClaimedChild(reservation.parent, reservation.runId, reservation.checkedAttempt, reservation.inputs, playbook);
    } else if (playbook.startAfter?.length) {
      await this.loadLaunchJobs();
      const launch = reservation && this.launchJobs.get(reservation.runId);
      if (!launch?.deferred || launch.workspaceId !== workspace.id ||
          (launch.status !== "starting" && launch.status !== "recovery-required")) {
        throw new UserError("This playbook must satisfy its start prerequisites in a new workspace.");
      }
    }
    this.checkWorkspaceFree(workspace.id, playbook.isolation.mode === "worktree");
    if (playbook.singleton) return this.startPipeline(workspaceDir, workspace.projectId, playbook);
    this.checkConcurrency(playbook, workspace.projectId);
    if (pending && !reservation && !options.inPlaceLaunchId) {
      const resolved = engine.resolveRunInputs(playbook, inputs);
      if (!resolved.ok) throw new UserError(resolved.errors.join("; "));
      reservation = { ...pending, playbook, inputs: resolved.inputs, projectId: workspace.projectId, created: true };
    }
    const runId = options.inPlaceLaunchId ?? reservation?.runId ?? `run_${shortId()}`;
    const pinned = options.verifiedLaunchId ? reservation?.verifiedLaunch : undefined;
    const verifiedBase = options.external?.checkout ?? (pinned ? { sha: pinned.sha, ref: pinned.ref ?? pinned.sha } : undefined);
    const created = playbook.isolation.mode === "worktree" ? await this.createRunWorktree(runId, playbook, repo, reservation?.branch ?? null, verifiedBase) : undefined;
    const worktree = created && (options.external ? { ...created.worktree, sourceRepo: repo } : created.worktree);
    // The run's rules are the base branch's as of now, read from its own worktree: no need to fast-forward the workspace.
    const chosen = options.external ? { playbook, definition: options.external.definition } : verifiedBase
      ? { playbook, definition: isGlobalPlaybook(playbook.id)
        ? { source: "global" as const, ref: null, sha: null, note: null, warning: null }
        : { source: "origin" as const, ...verifiedBase, note: null, warning: null } }
      : created ? await chooseDefinition({ projectId: workspace.projectId, playbook, worktreeDir: created.worktree.path, baseRef: created.worktree.base, baseSha: created.worktree.baseSha, fetchError: created.fetchError }) : undefined;
    if (chosen) playbook = { ...chosen.playbook, managerMode: playbook.managerMode };
    let run: Run;
    try {
      run = engine.newRun({
        id: runId,
        playbook,
        workspaceId: workspace.id,
        workspaceDir,
        projectId: workspace.projectId,
        branch: worktree?.branch ?? reservation?.branch ?? (await currentRef(workspaceDir)),
        // manager.mode: none: the run has no manager agent (the plugin drives it); `manager` here is only the caller.
        managerAgentId: playbook.managerMode === "none" ? "" : manager.id,
        workspaceCreated: reservation?.created === true && (!options.recoveredLaunchId || Boolean(reservation.callerId || this.launchJobs.get(runId)?.followUp)),
        ...(worktree ? { worktree } : {}),
        ...(chosen ? { definition: chosen.definition } : {}),
        name: runName(options.name),
        ...(reservation?.parent ? { parent: reservation.parent } : {}),
        ...((options.priority ?? reservation?.priority) !== undefined ? { priority: (options.priority ?? reservation?.priority)! } : {}),
        ...this.inheritedPriority(reservation?.parent),
        ...this.inheritedExemptFlag(reservation?.parent),
        // Exempt when asked (start_playbook, or the reservation the caller made), or when the parent run is (children inherit).
        ...((options.quotaExempt ?? reservation?.quotaExempt) || this.parentExempt(reservation?.parent) ? { quotaExempt: true } : {}),
        inputs,
        now: nowIso(),
      });
      if (reservation?.callerId === manager.id || options.callerManager) run.callerManagerId = manager.id;
      // start_playbook with autoStart: false: the manager starts the steps ready now; later ones start by themselves.
      if (options.hold) run.held = engine.readySteps(run);
      if (worktree?.workspaceSnapshot === null) {
        const now = nowIso();
        engine.noteEvent(run, "guard_not_armed", null, ISOLATION_BASELINE_ERROR, now);
        engine.failRun(run, ISOLATION_BASELINE_ERROR, now);
      }
      if ((options.verifiedLaunchId || options.inPlaceLaunchId || options.kickoffAfterSave) && run.managerAgentId && !isTerminal(run.status)) {
        const kickoff = managerTakeover(run, options.hold ? [] : engine.readySteps(run), options.verifiedLaunchId ? "from the project's verified origin checkout" : undefined);
        run.managerRecoveryPrompt = options.hold ? `${kickoff}\nLeave the ready steps unstarted until asked to start them.` : kickoff;
      }
      if (options.pauseForKickoffRecovery && isActive(run)) engine.pauseRun(run, nowIso());
      await options.beforeCreate?.(run.id);
      if (reservation?.playbook.startClaim &&
          (canonicalJson(playbook.startClaim ?? null) !== canonicalJson(reservation.playbook.startClaim) ||
           canonicalJson(playbook.startAfter ?? []) !== canonicalJson(reservation.playbook.startAfter)))
        throw new UserError("The launch claim or prerequisites changed in the selected checkout. Revalidate this launch.");
      if (reservation?.checkedAttempt && reservation.parent)
        this.assertClaimedChild(reservation.parent, reservation.runId, reservation.checkedAttempt, run.inputs, playbook);
      await this.store.create(run);
      if (this.launchJobs.has(run.id)) await this.announceLaunch(run.id, "saved");
    } catch (error) {
      if (worktree) await this.dropWorktree(runId, worktree, repo, true).catch(() => undefined);
      throw error;
    } finally {
      this.creatingWorktrees.delete(runId);
    }
    if (reservation) this.dropReservation(workspace.id, reservation);
    const followUp = this.launchJobs.get(run.id)?.followUp;
    if (followUp) await this.confirmFollowUp(run, followUp).catch((error: unknown) =>
      console.error(`[playbooks] could not confirm follow-up ${run.id}:`, errorText(error)));
    if (pending?.runId === runId) {
      await rm(this.kickoffFile(fingerprint, runId), { force: true }).catch(() => {
        console.error(`[playbooks] could not remove the completed kickoff receipt for ${runId}`);
      });
    }
    if (worktree?.workspaceSnapshot === null || options.pauseForKickoffRecovery) return run;
    if (run.definition?.warning) {
      await this.store.mutate(run.id, (current) => engine.noteEvent(current, "definition_fallback", null, current.definition?.warning ?? "", nowIso()));
      await this.announceDefinitionFallback(run.id, "start");
    }
    await this.admitQueued(run.id);
    return this.store.get(run.id)!;
  }

  // ---------------------------------------------------------------- isolated runs (isolation: worktree)

  /**
   * One non-isolated run may own a workspace; any number of isolated runs may share it, because
   * they work in worktrees. The two do not mix: a non-isolated run edits the checkout that the
   * isolated runs' guard watches.
   */
  private workspaceConflict(workspaceId: string, isolated: boolean, exceptRunId?: string): Run | undefined {
    return this.store.list().find((run) => run.id !== exceptRunId && run.workspaceId === workspaceId && isActive(run) && (!isolated ? true : run.playbook.isolation.mode !== "worktree"));
  }

  private checkWorkspaceFree(workspaceId: string, isolated: boolean, exceptRunId?: string): void {
    const other = this.workspaceConflict(workspaceId, isolated, exceptRunId);
    if (!other) return;
    const otherIsolated = other.playbook.isolation.mode === "worktree";
    throw new UserError(
      isolated
        ? `this workspace has an active run without isolation (${other.id}), which works in the workspace checkout: wait for it to end`
        : otherIsolated
          ? `this workspace has an active isolated run (${other.id}); a run without isolation edits the checkout those runs guard: wait for it to end, or set \`isolation: worktree\` on this playbook`
          : `this workspace already has an active run (${other.id}); one active run per workspace (several runs may share a workspace only with \`isolation: worktree\`)`,
    );
  }

  /** `git worktree add` for the run, under the plugin's data directory; the guard's baseline is taken here. */
  private async createRunWorktree(runId: string, playbook: Playbook, workspaceDir: string, takenBranch: string | null, verifiedBase?: { ref: string; sha: string }): Promise<{ worktree: RunWorktree; fetchError: string | null }> {
    const id = runId.replace(/^run_/, "");
    let branch = worktreeBranch(playbook.id, id);
    if (branch === takenBranch) branch = `${branch}-wt`;
    this.creatingWorktrees.add(runId);
    try {
      const created = await createWorktree({ workspaceDir, worktreesDir: this.worktreesDir, runId, branch, isolation: playbook.isolation, ...(verifiedBase ? { verifiedBase } : {}) });
      const { fetchError, ...worktree } = created;
      return { worktree: { ...worktree, state: "active" }, fetchError };
    } catch (error) {
      this.creatingWorktrees.delete(runId);
      throw new UserError(`could not create the run's worktree (isolation: worktree): ${errorText(error)}`);
    }
  }

  /**
   * The run's worktree, ready for work: the one that exists, or (an ended run's was deleted) a new one
   * on the run's branch (kept locally or pushed) or fresh off the base. The guard's baseline is retaken.
   * Null for a run that is not isolated.
   */
  private async ensureWorktree(run: Run, workspaceDir: string): Promise<RunWorktree | null> {
    const wt = run.worktree;
    if (!wt) return null;
    const repo = wt.sourceRepo ?? workspaceDir;
    const workspaceSnapshot = await checkoutSnapshot(repo);
    if (workspaceSnapshot === null) {
      await this.store.mutate(run.id, (current) => engine.noteEvent(current, "guard_not_armed", null, ISOLATION_BASELINE_ERROR, nowIso()));
      throw new UserError(ISOLATION_BASELINE_ERROR);
    }
    if (wt.state !== "removed" && existsSync(wt.path)) return { ...wt, state: "active", keptFor: null, workspaceSnapshot };
    this.creatingWorktrees.add(run.id);
    try {
      const created = await createWorktree({ workspaceDir: repo, worktreesDir: this.worktreesDir, runId: run.id, branch: wt.branch, isolation: run.playbook.isolation, reuseBranch: true, workspaceSnapshot,
        ...(wt.sourceRepo ? { verifiedBase: { ref: wt.base, sha: wt.baseSha } } : {}) });
      const { fetchError: _fetchError, ...recreated } = created;
      return { ...wt, ...recreated, base: wt.base, baseSha: wt.baseSha, state: "active", keptFor: null };
    } catch (error) {
      throw new UserError(`could not recreate the run's worktree: ${errorText(error)}`);
    } finally {
      this.creatingWorktrees.delete(run.id);
    }
  }

  /** The repository a run's worktree belongs to: read from the worktree itself, else the workspace. */
  private async repoOf(run: Run, worktree: RunWorktree): Promise<string> {
    return worktree.sourceRepo ?? (await repoOfWorktree(worktree.path))?.repo ?? run.workspaceDir;
  }

  /**
   * Isolated run ended: deletes its worktree (and its branch, unless that holds unpushed commits).
   * Kept, with the reason in the history, when the run failed and `workspace.keep_failed` is true,
   * when the worktree has uncommitted changes or commits made during a canceled run that are not
   * pushed, or when the original checkout changed during the run.
   */
  private async cleanupEndedWorktrees(): Promise<void> {
    let pressure: boolean | null = null;
    const underPressure = async () => (pressure ??= (await (this.options.diskUsedFraction ?? diskUsedFraction)(this.worktreesDir)) >= DISK_PRESSURE);
    for (const candidate of this.store.list()) {
      const wt = candidate.worktree;
      if (!wt || !isTerminal(candidate.status) || isActive(candidate)) continue;
      // A worktree kept for a failure or an isolation violation is looked at again; any other kept one stays.
      if (wt.state === "kept" && wt.keptFor !== "failed" && wt.keptFor !== "violation") continue;
      if (wt.state === "removed") continue;
      if (!this.cleanupBackoff.ready(candidate.id)) continue;
      const retained = candidate.status === "failed" && candidate.playbook.workspace.keepFailed;
      // A failure keep goes once the retention window has passed or the disk is under pressure; a violation keep is checked at every sweep.
      if (wt.state === "kept" && wt.keptFor === "failed" && !this.failedRetentionOver(candidate) && !(await underPressure())) continue;
      try {
        if (await this.runAgentsBusy(candidate)) continue;
        // Another active run still works in this very worktree: it is not ours to delete.
        if (this.store.list().some((other) => other.id !== candidate.id && isActive(other) && other.worktree && other.worktree.state !== "removed" && other.worktree.path === wt.path)) continue;
        const expired = retained && (this.failedRetentionOver(candidate) || (await underPressure()));
        // Under disk pressure a violation keep no longer holds the worktree (a dirty one still does).
        const keep = await this.worktreeKeepReason(candidate, wt, expired, wt.keptFor === "violation" && (await underPressure()));
        if (keep) {
          await purgeScratch(this.worktreesDir, wt.path).catch((error) => console.error(`[playbooks] could not purge the scratch directories of ${candidate.id}:`, errorText(error)));
          if (wt.state === "kept" && (wt.keptFor ?? null) === (keep.keptFor ?? null)) continue;
          await this.store.mutate(candidate.id, (run) => {
            run.worktree = { ...wt, state: "kept", keptFor: keep.keptFor ?? null };
            engine.noteEvent(run, "worktree_kept", null, `worktree ${wt.path} kept: ${keep.reason}`, nowIso());
            if (keep.violation) engine.noteEvent(run, "isolation_violation", null, keep.violation, nowIso());
          });
          if (keep.violation && isManagerless(candidate)) {
            // Nobody to tell (manager.mode: none): the ended run is marked failed, so the panel and the ProjectPlaybooksManager's run.failed event show it.
            await this.store.mutate(candidate.id, (run) => engine.failCompletedRun(run, `Isolation violated: ${sourceCheckoutLabel(wt.sourceRepo)} changed (${keep.violation}) although the run works in its worktree; the worktree ${wt.path} is kept`, nowIso()));
            continue;
          }
          if (keep.violation) {
            await this.enqueue(candidate.id, [`Isolation guard: the run ended but ${sourceCheckoutLabel(wt.sourceRepo)} changed (${keep.violation}) although the run works in its worktree. Tell the human; the worktree ${wt.path} is kept.`]);
            await this.deliver(candidate.id);
          }
          continue;
        }
        const removed = await this.dropWorktree(candidate.id, wt, await this.repoOf(candidate, wt), false);
        this.cleanupBackoff.clear(candidate.id);
        await this.dropRunScripts(candidate.id);
        await this.store.mutate(candidate.id, (run) => {
          run.worktree = { ...wt, state: "removed" };
          run.scripts = null;
          engine.noteEvent(run, "worktree_removed", null, `worktree ${wt.path} removed${removed.keptBranch ? `; branch ${removed.keptBranch} kept: it has commits that are not pushed` : `; branch ${wt.branch} deleted`}`, nowIso());
        });
      } catch (error) {
        await this.noteCleanupFailure(candidate.id, wt, error);
      }
    }
  }

  /** Waits (growing) between the tries to remove an ended run's worktree; after the last one the worktree is kept, marked "cleanup failed". */
  private readonly cleanupBackoff = new Backoff([60_000, 300_000, 900_000]);

  private async noteCleanupFailure(runId: string, wt: RunWorktree, error: unknown): Promise<void> {
    const reason = await describeRemovalError(error);
    const { attempt, waitMs } = this.cleanupBackoff.fail(runId);
    if (waitMs !== null) {
      console.error(`[playbooks] could not clean up the worktree of ${runId} (attempt ${attempt}); retrying in ${Math.round(waitMs / 60_000)} min: ${reason}`);
      return;
    }
    console.error(`[playbooks] could not clean up the worktree of ${runId} after ${attempt} attempts, giving up (the worktree is kept): ${reason}`);
    await this.store
      .mutate(runId, (run) => {
        run.worktree = { ...wt, state: "kept" };
        engine.noteEvent(run, "worktree_kept", null, `cleanup failed: ${reason}; worktree ${wt.path} kept, remove it by hand`, nowIso());
      })
      .catch((failure) => console.error(`[playbooks] could not record the failed cleanup of ${runId}:`, errorText(failure)));
  }

  /** Whether a failed run ended long enough ago that its worktree is no longer worth keeping. */
  private failedRetentionOver(run: Run): boolean {
    const ended = [...run.history].reverse().find((event) => event.type === "run_failed")?.at ?? run.updatedAt;
    return Date.now() - Date.parse(ended) >= (this.options.failedRetentionMs ?? FAILED_RETENTION_MS);
  }

  private async worktreeKeepReason(run: Run, wt: RunWorktree, expired = false, skipViolation = false): Promise<{ reason: string; violation?: string; keptFor?: "failed" | "violation" } | null> {
    const checkoutChanged = `${sourceCheckoutLabel(wt.sourceRepo)} changed during the run (checked again at every sweep; the worktree goes once it is repaired or the disk is under pressure)`;
    // A worktree already kept for a violation is checked first, so a repaired checkout releases it even when the run is also a retained failure.
    if (wt.keptFor === "violation" && !skipViolation && wt.workspaceSnapshot) {
      const violation = await checkoutViolationSince(wt.sourceRepo ?? run.workspaceDir, wt.workspaceSnapshot);
      // Unreadable now: unknown, so the keep stays as it is (no new event) until a sweep can read the checkout.
      if (violation === UNREADABLE_CHECKOUT) return { reason: checkoutChanged, keptFor: "violation" };
      if (violation) return { reason: checkoutChanged, violation, keptFor: "violation" };
    }
    if (run.status === "failed" && run.playbook.workspace.keepFailed && !expired) return { reason: `the run failed and workspace.keep_failed is true (removed ${Math.round((this.options.failedRetentionMs ?? FAILED_RETENTION_MS) / 3_600_000)}h after the failure, or earlier when the disk is under pressure)`, keptFor: "failed" };
    if (wt.workspaceSnapshot && !skipViolation && wt.keptFor !== "violation") {
      const violation = await checkoutViolationSince(wt.sourceRepo ?? run.workspaceDir, wt.workspaceSnapshot);
      // Unreadable (after retries) is infrastructure, not a violation: no violation keep is recorded for it.
      if (violation && violation !== UNREADABLE_CHECKOUT) return { reason: checkoutChanged, violation, keptFor: "violation" };
    }
    if (existsSync(wt.path)) {
      const dirty = await dirtyPaths(wt.path, wt.linked);
      if (run.status === "canceled" && (await gitOutput(wt.path, ["rev-list", "--max-count=1", "HEAD", `^${wt.baseSha}`, "--not", "--remotes"])).trim()) return { reason: "it has unpushed commits" };
      if (dirty.length > 0) return { reason: `it has uncommitted changes (${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", …" : ""}); remove it by hand once they are saved`, keptFor: undefined };
    }
    return null;
  }

  /** Whether an agent of the run still runs (a canceled run's agents stop shortly after). */
  private async runAgentsBusy(run: Run): Promise<boolean> {
    const listed = await this.api().agents.list({ filter: { projectKeys: [run.projectId] } });
    return listed.entries.some(({ agent }) => agent.labels?.[RUN_LABEL] === run.id && !agent.archivedAt && (agent.status === "running" || agent.status === "initializing"));
  }

  /**
   * Orphans: a directory of the worktrees folder whose run is gone (or says it was removed) is deleted
   * with its git metadata, so a crash, a deleted run or a daemon restart cannot leave one behind.
   * Uncommitted changes of an orphan are dropped (nobody can claim it) and logged; its branch goes
   * unless it holds unpushed commits. Returns the directories removed.
   */
  async sweepWorktrees(): Promise<string[]> {
    const removed: string[] = [];
    const runs = new Map(this.store.list().map((run) => [run.id, run]));
    for (const name of await listWorktreeDirs(this.worktreesDir)) {
      if (this.creatingWorktrees.has(name)) continue;
      const record = runs.get(name);
      if (record?.worktree && record.worktree.state !== "removed") continue;
      const dir = path.join(this.worktreesDir, name);
      try {
        const origin = await repoOfWorktree(dir);
        const linked = origin ? await linkedSubmodules(dir) : [];
        await this.teardownWorktree(dir, origin?.repo ?? this.worktreesDir);
        const result = await removeWorktree({ repo: origin?.repo ?? this.worktreesDir, dir, worktreesDir: this.worktreesDir, branch: origin?.branch ?? null, linked, force: true, ...(record?.worktree ? { baseSha: record.worktree.baseSha } : {}) });
        removed.push(dir);
        console.log(`[playbooks] removed orphan worktree ${dir}${result.dropped.length ? ` (dropped uncommitted: ${result.dropped.slice(0, 10).join(", ")})` : ""}${result.keptBranch ? `; kept branch ${result.keptBranch}` : ""}`);
      } catch (error) {
        console.error(`[playbooks] could not remove orphan worktree ${dir}:`, errorText(error));
      }
    }
    for (const name of await readdir(this.runScriptsDir).catch(() => [] as string[])) {
      const record = runs.get(name);
      if (record?.worktree && record.worktree.state !== "removed") continue;
      await this.dropRunScripts(name);
    }
    for (const repo of new Set(this.store.list().map((run) => run.worktree?.sourceRepo ?? run.workspaceDir))) {
      await pruneWorktrees(repo);
    }
    return removed;
  }

  /** Removes the per-run script copy of `refresh_scripts` (and its half-written temp dirs); never fails. */
  private async dropRunScripts(runId: string): Promise<void> {
    await rm(path.join(this.runScriptsDir, runId), { recursive: true, force: true }).catch(() => undefined);
    for (const name of await readdir(this.runScriptsDir).catch(() => [] as string[])) {
      if (name.startsWith(`.${runId}.`)) await rm(path.join(this.runScriptsDir, name), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Why an ended run cannot be restarted from any step (so refresh_scripts has nothing to prepare), else null. */
  private refreshBlocker(run: Run): string | null {
    if (isPipeline(run)) return "a singleton pipeline is not restarted";
    if (run.batch) return `a batch of pipeline ${run.batch.pipelineId} is not restarted`;
    let first: string | null = null;
    for (const step of run.playbook.steps) {
      const blocker = restartBlocker(run, step.id);
      if (blocker === null) return null;
      first ??= blocker;
    }
    return first ?? "it has no step";
  }

  /**
   * `refresh_scripts`: copies the run's `<relDir>/scripts/` tree from a freshly fetched origin/<branch> into
   * `<data>/run-scripts/<runId>`, which script steps then run from. On an active run the step definitions stay pinned.
   * On an ended run that restart_run can reopen, the definition is re-read from the same source too (when its steps
   * are the same), so a restart picks up the current scripts and rules; history and outputs are kept. The source is
   * origin/<branch>; when the playbook there is invalid (or missing), the workspace checkout is the source, said in `note`.
   */
  async refreshScripts(runId: string, reason: string, by: string): Promise<RefreshResult> {
    if (this.restricting.has(runId) || this.store.get(runId)?.planningOnly) {
      throw new UserError("Planning only: the pinned definition and scripts cannot be refreshed");
    }
    this.refreshingScripts.set(runId, (this.refreshingScripts.get(runId) ?? 0) + 1);
    try {
      return await this.refreshScriptsNow(runId, reason, by);
    } finally {
      const remaining = this.refreshingScripts.get(runId)! - 1;
      if (remaining) this.refreshingScripts.set(runId, remaining);
      else this.refreshingScripts.delete(runId);
    }
  }

  private async refreshScriptsNow(runId: string, reason: string, by: string): Promise<RefreshResult> {
    invalidateDisplayCache();
    const run = this.store.get(runId);
    if (!run) throw new UserError(`unknown run "${runId}"`);
    if (isGlobalPlaybook(run.playbook.id)) throw new UserError("global scripts are loaded from the daemon's playbook library and have no project git ref to refresh from");
    const ended = !isActive(run);
    if (ended) {
      const blocker = this.refreshBlocker(run);
      if (blocker) throw new UserError(`run ${runId} has ended (${run.status}) and cannot be restarted (${blocker}): its scripts are not run again`);
    }
    const wt = run.worktree;
    if (!wt || (wt.state === "removed" && !ended)) throw new UserError(`run ${runId} has no worktree: its scripts already run from the workspace checkout`);
    if (!wt.base.startsWith("origin/")) throw new UserError(`run ${runId}'s worktree was created from "${wt.base}", not from origin/<branch>: there is no fresh remote ref to refresh from`);
    const branch = wt.base.slice("origin/".length);
    const dirs = new Set<string>();
    for (const step of run.playbook.steps) if (step.kind === "script" && step.script) dirs.add(path.posix.dirname(step.script));
    if (dirs.size === 0) throw new UserError(`run ${runId} has no script step`);
    const repo = await this.repoOf(run, wt);
    const fresh = await freshRefInfo(repo, branch);
    if (fresh.fetchError) throw new UserError(`could not fetch origin/${branch}: ${fresh.fetchError}`);
    if (fresh.ref !== wt.base) throw new UserError(`no ref ${wt.base} after the fetch (got ${fresh.ref})`);
    const originSha = await resolveCommit(repo, fresh.ref);

    // An ended run re-reads its definition from origin, else (origin's playbook unusable) from the workspace checkout.
    let source: "origin" | "workspace" = "origin";
    let why: string | null = null;
    let next: Playbook | null = null;
    if (ended) {
      const read = await readAtRef(repo, fresh.ref, { projectId: run.projectId });
      if ("error" in read) why = `the playbooks of ${fresh.ref} could not be read: ${shortReason(read.error)}`;
      else {
        const entry = read.loaded.entries.find((candidate) => candidate.id === run.playbook.id);
        if (!entry) why = `${fresh.ref} has no playbook "${run.playbook.id}"`;
        else if (!entry.playbook) why = `${fresh.ref} is invalid: ${shortReason(entry.errors[0] ?? "unknown error")}`;
        else if (!isAdoptable(entry)) why = `"${run.playbook.id}" on ${fresh.ref} is no longer an isolated, non-singleton playbook`;
        else next = entry.playbook;
      }
      if (why) {
        source = "workspace";
        const local = await loadPlaybooks(run.workspaceDir, { projectId: run.projectId }).catch(() => null);
        const entry = local?.entries.find((candidate) => candidate.id === run.playbook.id);
        next = isAdoptable(entry) ? entry.playbook : null;
      }
    }
    const notes: string[] = [];
    if (why) notes.push(`${workspaceWarning(why)}; the scripts were copied from the workspace checkout too`);
    let definition: RefreshResult["definition"] = "pinned";
    let record: RunDefinition | null = null;
    if (ended) {
      const mismatch = next ? definitionMismatch(run.playbook, next) : null;
      if (!next) notes.push("no valid playbook to read the definition from: the run keeps its pinned definition");
      else if (mismatch) notes.push(`the definition was not replaced: ${mismatch}; the run keeps its pinned definition (only the scripts were refreshed)`);
      else {
        definition = JSON.stringify(next) === JSON.stringify(run.playbook) ? "unchanged" : "refreshed";
        record = source === "origin"
          ? { source: "origin", ref: fresh.ref, sha: originSha, note: null, warning: null }
          : { source: "workspace", ref: null, sha: null, note: `${why}; using the workspace checkout's playbook`, warning: workspaceWarning(why!) };
      }
    }
    const scriptsSha = source === "origin" ? originSha : (await gitOutput(run.workspaceDir, ["rev-parse", "HEAD"]).catch(() => "workspace")).trim();
    const before = run.scripts?.sha ?? null;
    const label = source === "origin" ? fresh.ref : "the workspace checkout";
    const scriptsSame = source === "origin" && run.scripts?.source === "origin" && before === originSha && existsSync(run.scripts.dir);
    const definitionChanged = record !== null && JSON.stringify(record) !== JSON.stringify(run.definition);
    const result = (changed: boolean): RefreshResult => ({ ref: label, sha: scriptsSha, before, changed, source, definition, note: notes.length > 0 ? notes.join("; ") : null });
    if (scriptsSame && !definitionChanged) return result(false);
    const final = path.join(this.runScriptsDir, runId);
    if (!scriptsSame) {
      await mkdir(this.runScriptsDir, { recursive: true });
      const tmp = await mkdtemp(path.join(this.runScriptsDir, `.${runId}.`));
      try {
        if (source === "origin") await exportPaths(repo, fresh.ref, [...dirs], tmp);
        else {
          for (const rel of dirs) {
            const from = path.join(run.workspaceDir, rel);
            if (existsSync(from)) await cp(from, path.join(tmp, rel), { recursive: true });
          }
        }
        // A script finds its checkout root with `git rev-parse --show-toplevel` (scratch dir `<root>/.tmp`): the copy must be one.
        await gitOutput(tmp, ["init", "-q"]).catch(() => undefined);
        // Written aside and renamed, so a running check never sees a half-written copy.
        const old = `${tmp}.old`;
        await rename(final, old).catch(() => undefined);
        await rename(tmp, final);
        await rm(old, { recursive: true, force: true }).catch(() => undefined);
      } catch (error) {
        await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
        throw new UserError(`could not copy the scripts of ${label}: ${errorText(error)}`);
      }
    }
    await this.store.mutate(runId, (current) => {
      if (!scriptsSame) current.scripts = { sha: scriptsSha, dir: final, refreshedAt: nowIso(), source };
      if (record && next && definition !== "pinned") {
        current.playbook = next;
        current.definition = record;
      }
      const defText = ended ? `; definition ${definition === "pinned" ? "kept pinned" : definition === "unchanged" ? "unchanged" : `re-read from ${label}`}` : "";
      engine.noteEvent(current, "scripts_refreshed", null, `scripts refreshed from ${label} by ${by}: ${before ?? wt.baseSha} -> ${scriptsSha}${defText}${reason ? ` (${reason})` : ""}${notes.length > 0 ? `. ${notes.join("; ")}` : ""}`, nowIso());
      if (record?.warning) engine.noteEvent(current, "definition_fallback", null, record.warning, nowIso());
    });
    if (record?.warning) await this.announceDefinitionFallback(runId, "refresh_scripts");
    return result(true);
  }

  /** Emits `run.definition_fallback` for a run whose definition came from the workspace checkout; never fails. */
  private async announceDefinitionFallback(runId: string, trigger: "start" | "refresh_scripts"): Promise<void> {
    const run = this.store.get(runId);
    const warning = run?.definition?.warning;
    if (!run || !warning) return;
    await this.bus.emit("run.definition_fallback", { ...runFieldsOf(run), warning, source: "workspace", trigger }, { runId, source: "runs" }).catch((error: unknown) => console.error("[playbooks] could not emit run.definition_fallback:", errorText(error)));
  }

  /** Removes a run's worktree and records nothing; callers write the history. */
  private async dropWorktree(runId: string, worktree: RunWorktree, repo: string, force: boolean): Promise<{ keptBranch: string | null; dropped: string[] }> {
    const dir = worktree.path || worktreePath(this.worktreesDir, runId);
    await this.teardownWorktree(dir, repo);
    return removeWorktree({ repo, dir, worktreesDir: this.worktreesDir, branch: worktree.branch, linked: worktree.linked, baseSha: worktree.baseSha, force });
  }

  /** Runs the repository's `worktree.teardown` (its `paseo.json`) in a worktree about to be removed; failures are logged and never block the removal. */
  private async teardownWorktree(dir: string, repo: string): Promise<void> {
    const result = await runWorktreeTeardown({ dir, repo });
    for (const failure of result.failed) console.error(`[playbooks] worktree teardown failed in ${dir} (${failure.command}): ${failure.reason}`);
  }

  private reservationFor(workspaceId: string, playbookId: string, inputs: Record<string, unknown>): Reservation | undefined {
    const list = this.reservations.get(workspaceId) ?? [];
    const same = (r: Reservation) => r.playbook.id === playbookId;
    return list.find((r) => same(r) && JSON.stringify(r.inputs) === JSON.stringify(inputs)) ?? list.find(same) ?? list[0];
  }

  private addReservation(workspaceId: string, reservation: Reservation): void {
    this.reservations.set(workspaceId, [...(this.reservations.get(workspaceId) ?? []), reservation]);
  }

  private dropReservation(workspaceId: string, reservation: Reservation): void {
    const rest = (this.reservations.get(workspaceId) ?? []).filter((r) => r !== reservation);
    if (rest.length > 0) this.reservations.set(workspaceId, rest);
    else this.reservations.delete(workspaceId);
  }

  /** Slots are shared: active runs of the playbook, and blocks of it that other runs hold. */
  private checkConcurrency(playbook: Playbook, projectId: string): void {
    if (playbook.concurrency === undefined) return;
    const holders = slotHolders(this.store.list(), projectId, playbook.id);
    if (holders.length >= playbook.concurrency) {
      throw new ConcurrencyError(
        `playbook "${playbook.id}" allows ${playbook.concurrency} active run(s) in this project; active: ${holders.join(", ")}`,
      );
    }
  }

  /**
   * Starts the blocks that were waiting for a `concurrency` slot and can enter now, oldest
   * first. Called wherever a run may have released a slot. The caller's own run is not
   * announced: its manager reads the result of the call.
   */
  private async admitQueued(callerRunId?: string): Promise<void> {
    for (const { runId, prefix } of planAdmissions(this.store.list())) {
      const admitted = await this.store.mutate(runId, (run) => engine.admitBlock(run, prefix, nowIso()));
      if (admitted.length === 0 || runId === callerRunId) continue;
      const run = this.store.get(runId)!;
      // Agent steps start by themselves (tick); the manager is told only of those it must start or open.
      const mine = new Set(engine.readyForManager(run));
      const toStart = admitted.filter((id) => mine.has(id));
      if (toStart.length === 0) continue;
      await this.enqueue(runId, [`A concurrency slot is free: ${toStart.join(", ")} ${toStart.length === 1 ? "is" : "are"} now ready. Start ${toStart.length === 1 ? "it" : "them"} with start_step.`]);
      await this.deliver(runId);
    }
    // Every place that may make steps ready ends here, so the plugin's own work starts here too.
    await this.tick();
  }

  /**
   * A step a `goto` with `delay` sent back waits, pending, until its `waitUntil` (kept in the run, so a restart resumes it).
   * Due ones are made ready here, before the phases that start ready steps; for the others one timer per step runs the
   * tick again when they are due. A paused run keeps its delayed steps: the tick that resume runs releases them.
   */
  private async releaseDelayed(): Promise<void> {
    for (const listed of this.store.list()) {
      if (!isActive(listed) || isPaused(listed) || isPipeline(listed)) continue;
      for (const { stepId, due } of engine.delayedSteps(listed)) {
        const key = `${listed.id}/${stepId}/${due}`;
        const wait = Date.parse(due) - Date.now();
        if (wait > 0) {
          if (this.delayTimers.has(key)) continue;
          const timer = setTimeout(() => {
            this.delayTimers.delete(key);
            void this.tick().catch((error: unknown) => console.error("[playbooks] tick after a loop-back delay failed:", errorText(error)));
          }, wait);
          this.delayTimers.set(key, timer);
          continue;
        }
        const effects = await this.store.mutate(listed.id, (current) => {
          if (!isActive(current) || isPaused(current)) return null;
          return this.withStops(current, engine.releaseDelayed(current, nowIso()).effects);
        });
        if (effects) {
          await this.applyEffects(listed.id, effects);
          const after = this.store.get(listed.id);
          if (after && effects.notes.length > 0 && this.managerNeeded(after)) {
            await this.enqueue(listed.id, effects.notes);
            await this.deliver(listed.id);
          }
        }
      }
      for (const key of [...this.delayTimers.keys()]) {
        const [rid, sid, due] = key.split("/");
        if (rid === listed.id && this.store.get(rid)?.steps[sid!]?.waitUntil !== due) {
          clearTimeout(this.delayTimers.get(key));
          this.delayTimers.delete(key);
        }
      }
    }
  }

  private limitKick: ReturnType<typeof setTimeout> | null = null;

  /** Re-checks held runs soon (a burst of events makes one tick); the 15 s timer stays as the fallback. */
  private kickLimits(): void {
    if (this.limitKick) return;
    this.limitKick = setTimeout(() => {
      this.limitKick = null;
      if (this.store.list().some((run) => run.rateHold)) void this.tick().catch((error) => console.error("[playbooks] tick for held runs failed:", errorText(error)));
    }, this.options.limitKickMs ?? 250);
    (this.limitKick as unknown as { unref?: () => void }).unref?.();
  }

  /** Starts ready script and hand-off steps, ends the jobs of ended singleton runs, and starts boarding runs. */
  private async tick(): Promise<void> {
    if (this.ticking) {
      this.tickAgain = true;
      return;
    }
    this.ticking = true;
    try {
      do {
        this.tickAgain = false;
        for (const key of this.workspaceRetries.keys()) {
          const [runId, stepId] = key.split("/") as [string, string];
          const run = this.store.get(runId);
          if (!run || !isActive(run) || run.steps[stepId]?.status !== "ready") this.clearWorkspaceRetry(key);
        }
        await this.tickPhase("releaseDelayed", () => this.releaseDelayed());
        await this.tickPhase("releaseHolds", () => this.releaseHolds());
        await this.tickPhase("retryBlockedManagers", () => this.retryBlockedManagers());
        await this.tickPhase("driveManagerless", () => this.driveManagerless());
        await this.tickPhase("settleGateChats", () => this.settleGateChats());
        await this.tickPhase("askGatesInChat", () => this.askGatesInChat());
        await this.tickPhase("startScripts", () => this.startScripts());
        await this.tickPhase("driveAdmissions", () => this.driveAdmissions());
        await this.tickPhase("startHandoffs", () => this.startHandoffs());
        await this.tickPhase("driveFanouts", () => this.driveFanouts());
        await this.tickPhase("startReadyAgents", () => this.startReadyAgents());
        await this.tickPhase("noticeReadySteps", () => this.noticeReadySteps());
        await this.tickPhase("runDeciders", () => this.runDeciders());
        await this.tickPhase("noticeBatchGates", () => this.noticeBatchGates());
        await this.tickPhase("endBatches", () => this.endBatches());
        await this.tickPhase("confirmFollowUps", () => this.confirmSavedFollowUps());
        await this.tickPhase("chaseFollowUps", () => this.chaseFollowUps());
        await this.tickPhase("startBatches", () => this.startBatches());
        await this.tickPhase("cleanupEndedWorktrees", () => this.cleanupEndedWorktrees());
        this.kickArchives();
      } while (this.tickAgain);
    } finally {
      this.ticking = false;
    }
  }


  // ---------------------------------------------------------------- rate limiting (ADR 2026-11-20-rate-limiting)

  /** `quota_limits` of config.yaml (or the deprecated `rate_limits`), re-read at most every 5 s so a change applies without a reload. */
  private async userQuotaLayer(): Promise<QuotaLimitsLayer> {
    const now = Date.now();
    if (!this.rateConfig || now - this.rateConfig.at > 5_000) this.rateConfig = { at: now, value: await readQuotaLimitsLayer().catch(() => ({})) };
    return this.rateConfig.value;
  }

  /** The user-level limits (built-in defaults under config.yaml): what no project's defaults change. */
  private async rateLimits(): Promise<RateLimitsConfig> {
    return resolveQuotaLimits(await this.userQuotaLayer());
  }

  /**
   * The limits in effect for a run (ADR 2026-11-23-quota-limits-in-defaults): the built-in defaults, then config.yaml, then the
   * `quota_limits` of the run's own playbook defaults (the order `manager_recovery` and the other defaults follow: the folder's defaults win).
   * Uses the layer read by the last `userQuotaLayer()`.
   */
  private limitsOf(run: Run): RateLimitsConfig {
    return withSwitches(resolveQuotaLimits(this.rateConfig?.value, run.playbook.quotaLimits), this.limitSwitches.state(run.projectId));
  }

  /**
   * Switches a project's burn rate limiting or off hours off, or back on (ADR 2026-12-01-project-limit-switches). It overrides what resolves; the
   * playbook defaults and config.yaml are not edited. Applied at once: the runs are looked at again, so a run held by the limit is released.
   */
  async setLimitSwitch(projectId: string, kind: LimitSwitchKind, off: boolean, by: string): Promise<{ changed: boolean; off: boolean }> {
    const changed = this.limitSwitches.set(projectId, kind, off);
    if (changed) {
      await this.limitSwitches.save();
      console.log(`[playbooks] ${kind === "burnRate" ? "burn rate limiting" : "off hours"} ${off ? "switched off" : "switched back on"} for project ${projectId} by ${by}`);
      await this.tick();
    }
    return { changed, off };
  }

  /** Steps being started right now (agent created, attempt not yet running), other than `exceptKey`: they count against the step limit. */
  private reservedStarts(exceptKey: string): number {
    let count = 0;
    for (const key of this.startingSteps) {
      if (key === exceptKey) continue;
      const [runId, stepId] = key.split("/");
      if (this.store.get(runId!)?.steps[stepId!]?.status !== "running") count += 1;
    }
    return count;
  }

  /**
   * Whether rate limiting holds `run` from starting a step now: the verdict (also recorded in the run, announced when it changes)
   * or null, which also lifts a hold the run had. Only agent and script steps count and are held; a gate, a hand-off or a
   * fan-out is never held (a fan-out's own step would deadlock the runs it started). `starting` reserves the quota of work that passes.
   */
  private async rateCheck(run: Run, exceptKey = "", quota = true, start?: PaceStart): Promise<HoldVerdict | null> {
    await this.userQuotaLayer();
    const config = this.limitsOf(run);
    // A run exempt from burn rate limiting (ADR 2026-11-23-quota-exempt-runs) is never held: no cap, no exhausted or unavailable window, no
    // headroom queue, no pace pause, and so no hold notice. It still reserves its estimated cost, which the others' headroom loses.
    if (run.quotaExempt) {
      this.reserveExempt(run, config);
      await this.applyHold(run.id, null);
      return null;
    }
    let verdict: HoldVerdict | null = null;
    if (config.steps !== null || config.playbooks !== null) verdict = limitVerdict(run, this.store.list(), config, this.reservedStarts(exceptKey));
    if (!verdict && quota && config.quota.pacing) verdict = this.paceVerdict(this.store.get(run.id) ?? run, config, exceptKey !== "");
    if ((verdict?.kind === "pace" || verdict?.kind === "headroom") && !start?.pinned) {
      const current = this.store.get(run.id) ?? run;
      for (const stepId of start ? [start.stepId] : engine.readySteps(current)) {
        const alternative = await this.paceFallback(current, stepId, verdict, config, start ? exceptKey : undefined);
        if (!alternative) continue;
        if (start) start.fallback = alternative;
        verdict = null;
        break;
      }
    }
    await this.noteUnreported(run.id, config);
    // A check that skips the quota (script starts) never lifts a quota hold: it only looked at the limits, so the hold it did not look at stays.
    if (!verdict && !quota && this.store.get(run.id)?.rateHold && ["quota", "headroom", "pace"].includes(this.store.get(run.id)!.rateHold!.kind)) return null;
    await this.applyHold(run.id, verdict);
    return verdict;
  }

  /** Whether a step of this run on another host can start while the quota of this daemon holds the others. */
  private canStartElsewhere(run: Run, hold: HoldVerdict): boolean {
    return hold.kind !== "steps" && hold.kind !== "playbooks" && run.playbook.steps.some((step) => run.steps[step.id]?.status === "ready" && stepHost(step));
  }

  private canPaceFallback(run: Run, step: Step): boolean {
    return step.kind === "agent" && !stepHost(step) && Boolean(step.role) && (step.paceOnHold ?? run.playbook.paceOnHold) === "fallback";
  }

  /** Admit just this step on an alternate while keeping the pending steps' usual demand. */
  private async paceFallback(run: Run, stepId: string, hold: HoldVerdict, config: RateLimitsConfig, startKey?: string): Promise<PaceFallback | null> {
    const step = engine.stepDef(run, stepId);
    if (!this.canPaceFallback(run, step)) return null;
    if (run.steps[stepId]?.status !== "ready" || run.steps[stepId]?.nextModel) return null;
    if (this.stepProvider(run, stepId) !== hold.provider) return null;
    const [primary, ...alternates] = await this.stepCandidates(run, step);
    if (!primary || primary.provider !== hold.provider) return null;
    const targets = alternates.filter(({ provider, model }) => provider !== primary.provider && model);
    if (targets.length === 0) return null;
    const blocks = await this.usageBlocks(run.playbook, targets);
    const current = this.store.get(run.id);
    if (!current || current.steps[stepId]?.status !== "ready" || current.steps[stepId]?.nextModel) return null;
    if (startKey && limitVerdict(current, this.store.list(), config, this.reservedStarts(startKey))) return null;

    // Check and reserve synchronously so concurrent starts see one another's demand.
    this.refreshAdmittedNeeds();
    this.pruneQuotaReservations();
    const context = this.planContext(config);
    const candidates = this.rateCandidates(current);
    const exhausted = engine.activeExhausted(current);
    for (const { target, provider, model, explicitMode } of targets) {
      if (!model || exhausted.includes(`${provider}/${model}`) || blocks.has(`${provider}/${model}`)) continue;
      const probe = context.probe(provider, current);
      if (probe.state !== "ok" || probe.rooms.length === 0 || probe.rooms.some((room) => roomHeadroom(room) <= context.reserved(provider, room.id))) continue;
      const plan = planHeadroom(candidates.map((candidate) =>
        candidate.run.id === current.id ? { ...candidate, demand: new Map([[provider, 1]]) } : candidate
      ), {
        ...context,
        runCost: (candidate, provider, windowId) => candidate.id === current.id
          ? this.costs.remainingNeed(candidate.playbook.id, provider, windowId, [{ stepId, running: false, elapsedMs: 0 }])?.points ?? null
          : context.runCost?.(candidate, provider, windowId) ?? null,
      });
      const est = plan.admitted.get(current.id);
      if (!est) continue;
      if (startKey) this.reservedQuota.set(`pace-start:${startKey}`, { runId: current.id, est, spent: {}, at: Date.now(), endedAt: null });
      return { target, provider, model, reason: hold.reason, explicitMode };
    }
    return null;
  }

  /**
   * The reservation of a run exempt from burn rate limiting, taken once when its first step starts: its estimated cost per window
   * (steps still to run × the playbook's measured cost), so the headroom the other runs see shrinks by it. Nothing here can hold the
   * run: it is not a candidate of the queue, nor part of the pace plan; later `refreshAdmittedNeeds` keeps the figure current.
   */
  private reserveExempt(run: Run, config: RateLimitsConfig): void {
    if (!config.quota.pacing || this.reservedQuota.has(`run:${run.id}`)) return;
    this.pruneQuotaReservations();
    const ctx = this.planContext(config);
    const est: Record<string, number> = {};
    const demand = this.rateDemand(run);
    for (const [provider, count] of demand) {
      const probe = ctx.probe(provider, run);
      if (probe.state !== "ok") continue;
      for (const room of probe.rooms) {
        const { cost, estimated } = candidateCost({ run, priority: 0, demand }, room, ctx, count);
        if (estimated && cost > ZERO_COST_POINTS) est[windowKey(provider, room.id)] = cost;
      }
    }
    this.reservedQuota.set(`run:${run.id}`, { runId: run.id, est, spent: {}, at: Date.now(), endedAt: null });
  }

  private planContext(config: RateLimitsConfig): PlanContext {
    return {
      now: Date.now(),
      config,
      probe: (provider, run) => this.pacer.probe(provider, run ? this.limitsOf(run).quota : config.quota),
      stepCost: (run, provider, windowId) => this.costs.stepCost(run.playbook.id, provider, windowId),
      runCost: (run, provider, windowId) => this.costs.remainingNeed(run.playbook.id, provider, windowId, this.rateSteps(run).get(provider) ?? [])?.points ?? null,
      reserved: (provider, windowId) => {
        const key = windowKey(provider, windowId);
        let total = 0;
        for (const entry of this.reservedQuota.values()) total += Math.max(0, (entry.est[key] ?? 0) - (entry.spent[key] ?? 0));
        return total;
      },
    };
  }

  /** The provider of a running pace fallback, or the provider the step normally starts on. */
  private stepProvider(run: Run, stepId: string): string {
    const step = engine.stepDef(run, stepId);
    const state = run.steps[stepId];
    const attempt = state?.status === "running" || state?.status === "reported" ? state.attempts.at(-1) : undefined;
    if (attempt?.target && (step.route || attempt.agents[0]?.why === "pace_fallback")) return splitTarget(attempt.target)[0];
    if (step.kind !== "agent") return DEFAULT_PROVIDER;
    if (step.route) {
      try {
        return splitTarget(this.routedStepModel(run, step)!.target)[0];
      } catch {
        // Inputs of future steps may be unset until their producers finish.
      }
    }
    return step.agent.provider ?? DEFAULT_PROVIDER;
  }

  /** A run is admitted once an agent step of it has started, or its quota is reserved. */
  private rateAdmitted(run: Run): boolean {
    return this.reservedQuota.has(`run:${run.id}`) || run.playbook.steps.some((step) => step.kind === "agent" && !stepHost(step) && (run.steps[step.id]?.attempts.length ?? 0) > 0);
  }

  /**
   * Whether the run has waited at a gate for `quota.gate_release_after` or longer, so it holds no quota reservation until it returns
   * (ADR 2026-11-24-gate-waiting-releases-reservation). Waiting, exempt or not, is derived from run state (`gateWaitingSince`); `off` never releases.
   */
  private gateReleased(run: Run): boolean {
    const after = this.limitsOf(run).quota.gateReleaseMs;
    const waiting = gateWaiting(run);
    if (waiting === null || after === null || after === undefined) {
      this.noteReturned(run);
      return false;
    }
    // A deferred (Waiting) gate releases at once; any other open gate after the grace.
    const released = waiting.deferred || Date.now() - waiting.since >= after;
    if (released) this.gateReleasedRuns.set(run.id, null);
    else this.noteReturned(run);
    return released;
  }

  /** A run released earlier that is no longer waiting has returned: its precedence over new starts starts now (and lasts RETURNING_FIRST_MS). */
  private noteReturned(run: Run): void {
    if (!this.gateReleasedRuns.has(run.id)) return;
    const at = this.gateReleasedRuns.get(run.id);
    if (at === null) this.gateReleasedRuns.set(run.id, Date.now());
    else if (!isActive(run) || Date.now() - (at ?? 0) > RETURNING_FIRST_MS) this.gateReleasedRuns.delete(run.id);
  }

  /** Whether the run came back from a gate release recently enough to go before runs that never started. */
  private isReturning(run: Run): boolean {
    const returnedAt = this.gateReleasedRuns.get(run.id);
    return returnedAt !== null && returnedAt !== undefined && Date.now() - returnedAt <= RETURNING_FIRST_MS;
  }

  /** What the run wants to start: providers → steps (all its remaining agent steps: a run is admitted whole). */
  private rateDemand(run: Run): Map<string, number> {
    const demand = new Map<string, number>();
    for (const step of run.playbook.steps) {
      const status = run.steps[step.id]?.status;
      // A step on another host spends that host's quota: it is nowhere in the pacing of this daemon's.
      if (step.kind !== "agent" || stepHost(step) || status === "completed" || status === "skipped") continue;
      const provider = this.stepProvider(run, step.id);
      demand.set(provider, (demand.get(provider) ?? 0) + 1);
    }
    return demand;
  }

  /** The remaining agent steps of the run per provider, with how long a running attempt has run: what `CostHistory.remainingNeed` prices. */
  private rateSteps(run: Run): Map<string, StepNeed[]> {
    const out = new Map<string, StepNeed[]>();
    const now = Date.now();
    for (const step of run.playbook.steps) {
      const state = run.steps[step.id];
      if (step.kind !== "agent" || stepHost(step) || state?.status === "completed" || state?.status === "skipped") continue;
      const open = state?.status === "running" ? state.attempts.findLast((attempt) => !attempt.endedAt) : undefined;
      const provider = this.stepProvider(run, step.id);
      const list = out.get(provider) ?? [];
      list.push({ stepId: step.id, running: open !== undefined, elapsedMs: open ? Math.max(0, now - Date.parse(open.startedAt)) : 0 });
      out.set(provider, list);
    }
    return out;
  }

  /** Runs that wait for headroom, in queue order (the asking run always included). */
  private rateCandidates(asking: Run): RateCandidate[] {
    const runs = this.store.list();
    const out: RateCandidate[] = [];
    for (const run of runs) {
      const isAsking = run.id === asking.id;
      // An exempt run is never in the queue: it blocks nobody (its reservation already took its cost from the headroom).
      if (!isAsking && (run.archivedAt || run.quotaExempt || isPipeline(run) || !isActive(run) || isPaused(run))) continue;
      if (!isAsking && this.rateAdmitted(run)) continue;
      // A run whose reservation was released while it waits at a gate is not in the queue either (ADR 2026-11-24-gate-waiting-releases-reservation).
      if (!isAsking && this.gateReleased(run)) continue;
      if (isAsking) this.gateReleased(run);
      const demand = this.rateDemand(isAsking ? asking : run);
      if (demand.size === 0 && !isAsking) continue;
      out.push({ run: isAsking ? asking : run, priority: runPriority(run, runs), demand, returning: this.isReturning(run) });
    }
    return orderCandidates(out, runs);
  }

  /** The quota hold for work wanting to start, or null; with `reserve`, work that passes has its estimated cost reserved. */
  private paceVerdict(run: Run, config: RateLimitsConfig, reserve: boolean): HoldVerdict | null {
    const providers = [...this.rateDemand(run).keys()];
    if (providers.length === 0) return null;
    this.refreshAdmittedNeeds();
    const ctx = this.planContext(config);
    if (this.rateAdmitted(run)) return exhaustionVerdict(providers, ctx, run).verdict ?? this.paceFit(run, ctx);
    this.pruneQuotaReservations();
    const plan = planHeadroom(this.rateCandidates(run), ctx);
    const hold = plan.holds.get(run.id) ?? null;
    const est = plan.admitted.get(run.id);
    if (!hold && reserve && est && Object.keys(est).length > 0) {
      this.reservedQuota.set(`run:${run.id}`, { runId: run.id, est, spent: {}, at: Date.now(), endedAt: null });
    }
    return hold;
  }

  /**
   * An admitted run between steps (no step running): paused when the capacity the pace allows no longer holds it
   * (ADR 2026-11-21-pause-admitted-runs-to-fit-pace). All admitted runs compete by priority then oldest; the remaining cost of each
   * (its reservation's remainder) is taken from the headroom, and the ones that do not fit are paused; they come back one by one in
   * the same order as the pace relaxes or a run ends. A running step is never interrupted: such a run is only left as it is.
   */
  private paceFit(run: Run, ctx: PlanContext): HoldVerdict | null {
    // A fallback admits one step. Its running attempt does not waive pacing for the rest of the run.
    if (Object.values(run.steps).some((state) => state.status === "running" && !state.attempts.at(-1)?.host && state.attempts.at(-1)?.agents[0]?.why !== "pace_fallback")) return null;
    const runs = this.store.list();
    const admitted: AdmittedRun[] = [];
    for (const other of runs) {
      // An exempt run does not compete: it is not paused, and its reservation counts in `others` (taken from the headroom first).
      if (other.archivedAt || other.parent || other.quotaExempt || isPipeline(other) || !isActive(other) || !this.rateAdmitted(other)) continue;
      const reserved = this.reservedQuota.get(`run:${other.id}`);
      const need: Record<string, number> = {};
      for (const [key, est] of Object.entries(reserved?.est ?? {})) need[key] = Math.max(0, est - (reserved?.spent[key] ?? 0));
      admitted.push({ run: other, priority: runPriority(other, runs), providers: [...this.rateDemand(other).keys()], need });
    }
    const counted = new Set(admitted.map((entry) => `run:${entry.run.id}`));
    const others = (provider: string, windowId: string) => {
      const key = windowKey(provider, windowId);
      let total = 0;
      for (const [id, entry] of this.reservedQuota) if (!counted.has(id) && entry.endedAt === null) total += Math.max(0, (entry.est[key] ?? 0) - (entry.spent[key] ?? 0));
      return total;
    };
    return planPace(admitted, ctx, others).get(run.id) ?? null;
  }

  /**
   * The remaining need of every admitted run, recomputed from the CURRENT cost history (ADR 2026-11-23-admitted-need-from-current-history):
   * per-step cost × its remaining agent steps, minus what its running steps already used. A run admitted before its playbook had a
   * history (so with an empty or zero reservation) becomes pace-able as soon as the history exists. The reservation is stored as
   * est = spent + need, so everything reading `est - spent` (pace, headroom, the quota tab) sees the new figure. A provider whose
   * playbook still has no history keeps what it had (no need: not paced).
   */
  private refreshAdmittedNeeds(): void {
    for (const run of this.store.list()) {
      if (run.archivedAt || isPipeline(run) || !isActive(run) || !this.rateAdmitted(run)) continue;
      // A run waiting at a gate past the grace holds nothing: its reservation is dropped (the cost history stays) and is not rebuilt on
      // every tick; it comes back at the first check after the gate is decided (ADR 2026-11-24-gate-waiting-releases-reservation).
      if (this.gateReleased(run)) {
        this.reservedQuota.delete(`run:${run.id}`);
        continue;
      }
      const need: Record<string, number> = {};
      // The steps priced by expected remaining duration per window key: their running use is already in that figure, so it is not deducted again.
      const timed = new Map<string, Set<string>>();
      for (const [provider, steps] of this.rateSteps(run)) {
        for (const windowId of this.costs.windows(run.playbook.id, provider)) {
          const remaining = this.costs.remainingNeed(run.playbook.id, provider, windowId, steps);
          if (!remaining) continue;
          need[windowKey(provider, windowId)] = remaining.points;
          timed.set(windowKey(provider, windowId), remaining.byDuration);
        }
      }
      if (Object.keys(need).length === 0) continue;
      for (const [key, entry] of this.attemptUse) {
        if (!key.startsWith(`${run.id}/`)) continue;
        const stepId = key.split("/")[1]!;
        for (const [windowId, points] of Object.entries(entry.points)) {
          const k = windowKey(entry.provider, windowId);
          if (k in need && !timed.get(k)?.has(stepId)) need[k] = Math.max(0, need[k]! - points);
        }
      }
      const reserved = this.reservedQuota.get(`run:${run.id}`) ?? { runId: run.id, est: {}, spent: {}, at: Date.now(), endedAt: null };
      reserved.est = Object.fromEntries(Object.entries(need).map(([k, value]) => [k, (reserved.spent[k] ?? 0) + value]));
      reserved.at = Date.now();
      reserved.endedAt = null;
      this.reservedQuota.set(`run:${run.id}`, reserved);
    }
  }

  /** What is learned about a playbook's burn rate, as the Burn rate limiting tab lists it (and resets it). */
  private burnRateView(playbook: { id: string; title?: string | undefined; steps: Array<{ id: string; kind: string }> }): QuotaBurnRate {
    return {
      playbook: playbook.id,
      title: playbook.title ?? playbook.id,
      resetAt: this.costs.resetAt(playbook.id),
      rates: this.costs
        .rows()
        .filter((row) => row.playbook === playbook.id)
        .map((row) => ({ provider: row.provider, window: row.window, burnRate: row.pointsPerHour === null ? null : Math.round(row.pointsPerHour * 100) / 100, steps: Math.round(row.steps), lowConfidence: row.steps < LOW_CONFIDENCE_STEPS || (row.agentMs ?? 0) < LOW_CONFIDENCE_MS })),
      steps: playbook.steps.filter((step) => step.kind === "agent").map((step) => ({ id: step.id, durationMs: this.costs.stepDuration(playbook.id, step.id) === null ? null : Math.round(this.costs.stepDuration(playbook.id, step.id)!), resetAt: this.costs.resetAt(playbook.id, step.id) })),
    };
  }

  /** A reservation whose work ended stays until the next successful usage read (the readings then include its use); an old one is dropped. */
  private pruneQuotaReservations(): void {
    const now = Date.now();
    for (const [id, entry] of this.reservedQuota) {
      if (entry.endedAt === null) {
        const run = this.store.get(entry.runId);
        if (!run || !isActive(run)) entry.endedAt = now;
      }
      if (now - entry.at > 6 * 3_600_000) this.reservedQuota.delete(id);
    }
  }

  /** Sets (or clears) the run's note that a provider it uses reports no usage, so its work is not paced; logs it once per provider. */
  private async noteUnreported(runId: string, config: RateLimitsConfig): Promise<void> {
    const run = this.store.get(runId);
    if (!run) return;
    let note: string | null = null;
    if (config.quota.pacing) {
      const silent = [...this.rateDemand(run).keys()].filter((provider) => this.pacer.probe(provider, config.quota).state === "unreported");
      for (const provider of silent) {
        if (!this.warnedUnreported.has(provider)) console.warn(`[playbooks] rate limiting: provider "${provider}" reports no usage, so its work is not paced`);
        this.warnedUnreported.add(provider);
      }
      if (silent.length > 0) note = `quota pacing is on but ${silent.join(", ")} report${silent.length === 1 ? "s" : ""} no usage: that work is not paced`;
    }
    if (note !== run.rateNote) await this.store.mutate(runId, (current) => void (current.rateNote = note));
  }

  /**
   * Learns what steps cost: each successful usage read's increase per window is shared among the agent attempts running on that
   * provider in the interval, by time overlap. An ended attempt's total joins the playbook's history; the same increase reduces what
   * its reservation still holds back. Reservations of ended work are dropped: the readings include their use now.
   */
  private observeUsage(changes: ReadChange[]): void {
    const runs = this.store.list();
    for (const { provider, before, after } of changes) {
      if (!before?.entry || !after.entry) continue;
      const weights: Array<{ runId: string; stepId: string; n: number; playbookId: string; weight: number }> = [];
      for (const run of runs) {
        if (run.archivedAt || isPipeline(run) || run.updatedAt < new Date(before.at).toISOString()) continue;
        for (const step of run.playbook.steps) {
          if (step.kind !== "agent") continue;
          for (const attempt of run.steps[step.id]?.attempts ?? []) {
            if (attempt.host) continue;
            const started = Date.parse(attempt.startedAt);
            const ended = attempt.endedAt ? Date.parse(attempt.endedAt) : after.at;
            const attemptProvider = attempt.target ? attempt.target.split("/")[0]! : this.stepProvider(run, step.id);
            const overlap = Math.min(ended, after.at) - Math.max(started, before.at);
            if (attemptProvider === provider && overlap > 0) weights.push({ runId: run.id, stepId: step.id, n: attempt.n, playbookId: run.playbook.id, weight: overlap });
          }
        }
      }
      const total = weights.reduce((sum, item) => sum + item.weight, 0);
      if (total <= 0) continue;
      const afterWindows = new Map((after.entry.windows ?? []).map((window) => [window.id, window]));
      for (const window of before.entry.windows ?? []) {
        const next = afterWindows.get(window.id);
        const was = usedPct(window);
        const now = next ? usedPct(next) : null;
        // A window that reset between the readings cannot be compared.
        if (!next || was === null || now === null || Math.abs(Date.parse(next.resetsAt ?? "") - Date.parse(window.resetsAt ?? "")) > 60_000) continue;
        const delta = Math.max(0, now - was);
        for (const item of weights) {
          const key = `${item.runId}/${item.stepId}/${item.n}`;
          const entry = this.attemptUse.get(key) ?? { playbookId: item.playbookId, provider, points: {}, ms: {} };
          const share = (delta * item.weight) / total;
          entry.points[window.id] = (entry.points[window.id] ?? 0) + share;
          // The agent time this attempt was measured over: its overlap with the interval, kept per window like the points.
          entry.ms[window.id] = (entry.ms[window.id] ?? 0) + item.weight;
          this.attemptUse.set(key, entry);
          const reserved = this.reservedQuota.get(`run:${item.runId}`);
          if (reserved) reserved.spent[windowKey(provider, window.id)] = (reserved.spent[windowKey(provider, window.id)] ?? 0) + share;
        }
      }
    }
    let learned = false;
    for (const [key, entry] of [...this.attemptUse]) {
      const [runId, stepId, n] = key.split("/");
      const attempt = this.store.get(runId!)?.steps[stepId!]?.attempts.find((candidate) => String(candidate.n) === n);
      if (attempt && !attempt.endedAt) continue;
      this.costs.add(entry.playbookId, entry.provider, entry.points, entry.ms);
      // The attempt's whole duration (start to end: agent time only, never gate or script time) is the step's expected duration.
      if (attempt?.endedAt) this.costs.addStepTime(entry.playbookId, stepId!, Date.parse(attempt.endedAt) - Date.parse(attempt.startedAt));
      this.attemptUse.delete(key);
      learned = true;
    }
    if (learned) void this.costs.save().catch((error) => console.error("[playbooks] could not save the quota cost history:", errorText(error)));
    this.pruneQuotaReservations();
    for (const [id, entry] of this.reservedQuota) if (entry.endedAt !== null) this.reservedQuota.delete(id);
  }

  /** Records a hold (or its end) in the run and tells the manager when it starts and when it ends. */
  private async applyHold(runId: string, verdict: HoldVerdict | null): Promise<void> {
    const before = this.store.get(runId)?.rateHold ?? null;
    if (!verdict && !before) return;
    if (verdict && before && before.kind === verdict.kind && before.provider === verdict.provider && before.window === verdict.window && before.reason === verdict.reason && before.retryAt === verdict.retryAt && before.position === (verdict.position ?? null)) return;
    let change: "held" | "released" | null = null;
    await this.store.mutate(runId, (run) => void (change = engine.setRateHold(run, verdict, nowIso())));
    const run = this.store.get(runId);
    if (!run) return;
    if (!isActive(run)) return;
    // One notice per hold episode (ADR 2026-11-23-hold-notice-per-episode): the episode lasts until a step starts again, whatever
    // the kind, reason, provider, window or position does in between. The decision and its record are one mutation.
    // A hold that only waits for the provider's usage reading is a condition of the provider, not of the run: no notice (ADR 2026-11-23-provider-usage-unavailable),
    // and the episode stays armed, so a later real hold of the same run is still told once. A switch between the two is a plain update (change null).
    if (verdict && isUnavailableHold(verdict)) return;
    if ((change === "held" || change === null) && verdict) {
      let send = false;
      await this.store.mutate(runId, (current) => {
        if (engine.holdEpisodeState(current) !== "armed") return;
        send = true;
        engine.noteEvent(current, "hold_notice", null, verdict.reason, nowIso());
      });
      if (!send) return;
      await this.enqueue(runId, [`Rate limit hold (${verdict.reason}). The plugin resumes the run by itself: do not start, retry or restart steps, or cancel the run.`]);
      await this.deliver(runId);
    } else if (change === "released") {
      // Only a manager that was told of the hold has something to learn, only once, and only when a step now waits for it.
      let ready: string[] = [];
      let send = false;
      await this.store.mutate(runId, (current) => {
        ready = engine.readyForManager(current);
        if (engine.holdEpisodeState(current) !== "told" || ready.length === 0) return;
        send = true;
        engine.noteEvent(current, "hold_release_notice", null, ready.join(", "), nowIso());
      });
      if (!send) return;
      await this.enqueue(runId, [`Rate limit lifted. Ready for you: ${ready.join(", ")}.`]);
      await this.deliver(runId);
    }
  }

  /**
   * Emits `provider.usage_unavailable` when a provider's usage reading becomes unavailable and `provider.usage_restored` when it
   * is back: on transitions only (ADR 2026-11-23-provider-usage-unavailable). The state is the pacer's; this keeps only what was announced.
   */
  private async syncProviderUsage(): Promise<void> {
    try {
      const states = this.pacer.usageStates((await this.rateLimits()).quota);
      for (const [provider, state] of states) {
        const announced = this.usageAnnounced.get(provider);
        if (!state.available && !announced) {
          const since = new Date(state.since ?? Date.now()).toISOString();
          const reason = state.reason ?? "read failed";
          this.usageAnnounced.set(provider, { since, reason });
          await this.bus.emit("provider.usage_unavailable", { provider, since, reason, failures: state.failures, lastReadAt: state.lastReadAt === null ? null : new Date(state.lastReadAt).toISOString() }, { runId: null, source: "runs" });
        } else if (state.available && announced) {
          this.usageAnnounced.delete(provider);
          await this.bus.emit("provider.usage_restored", { provider, since: announced.since, reason: announced.reason, unavailableMs: Math.max(0, Date.now() - Date.parse(announced.since)) }, { runId: null, source: "runs" });
        }
      }
    } catch (error) {
      console.error("[playbooks] could not announce the provider usage state:", errorText(error));
    }
  }

  /** Per run: when a quota-blocked manager's recovery is tried again, and how many tries have not recovered it (the interval doubles, 30 s to 10 min). */
  private readonly managerRetry = new Map<string, { next: number; failures: number }>();

  /**
   * A manager blocked by its provider's quota in an unfinished run (queued work or not) is
   * recovered by itself (`manager_recovery.retry`, default on): recoverManager runs as if called by hand, but only
   * succeeds once a target of the chain (or `manager_recovery.fallback`) has headroom in the provider's usage reading.
   * Runs from the 15 s limit timer, with a per-run backoff, and reads usage through the shared cache: it never hammers the endpoint.
   */
  private async retryBlockedManagers(): Promise<void> {
    const blocked = new Set<string>();
    for (const listed of this.store.list()) {
      const managerId = listed.managerAgentId;
      if (!managerId || listed.managerQuotaBlockedId !== managerId || !isActive(listed) || listed.archivedAt || isPaused(listed) || isManagerless(listed) || isPipeline(listed)) continue;
      blocked.add(listed.id);
      // No pending-work check (ADR 2026-11-25-blocked-manager-retry-without-pending-work): a manager that must route a step outcome or
      // start a board or hand-off step has nothing queued either, and would stay blocked for good.
      const state = this.managerRetry.get(listed.id) ?? { next: 0, failures: 0 };
      if (Date.now() < state.next || this.recoveringManagers.has(managerId)) continue;
      if (!(await this.managerRecovery(listed.playbook)).retry) continue;
      state.failures += 1;
      state.next = Date.now() + Math.min(30_000 * 2 ** (state.failures - 1), 600_000);
      this.managerRetry.set(listed.id, state);
      const result = await this.recoverManager(listed.id, managerId, "provider quota (automatic retry)", undefined, undefined, true).catch((error: unknown) => {
        console.error(`[playbooks] automatic manager recovery of ${listed.id}:`, errorText(error));
        return null;
      });
      if (result?.changed) this.managerRetry.delete(listed.id);
    }
    for (const id of [...this.managerRetry.keys()]) if (!blocked.has(id)) this.managerRetry.delete(id);
  }

  /** Lifts, by itself, every hold that no longer applies (capacity or quota returned, the run ended); runs again from the timer while any run is held. */
  private async releaseHolds(): Promise<void> {
    for (const listed of this.store.list()) {
      if (!listed.rateHold) continue;
      if (!isActive(listed) || isPaused(listed)) {
        if (!isActive(listed)) await this.applyHold(listed.id, null);
        continue;
      }
      await this.rateCheck(listed);
    }
  }

  /**
   * The quota priority of each active run whose limits have pacing on (resolved like `limitsOf`), for the Runs view; the other runs
   * are absent. A run's own priority is changed with `setRunPriority` whatever pacing says: this only decides who sees the control.
   */
  async priorityViews(runs: Run[]): Promise<Map<string, RunPriorityView>> {
    await this.userQuotaLayer();
    const parents = parentIds(runs);
    return new Map(runs.filter((run) => !run.archivedAt && isActive(run) && (run.quotaExempt || this.limitsOf(run).quota.pacing)).map((run) => [run.id, priorityViewOf(run, runs, parents)]));
  }

  /** The global limits and pacing for the panel: the settings, running steps, the overrides and every held run. */
  async rateLimitStatus(): Promise<{ config: RateLimitsConfig; overrides: Record<string, string>; held: Array<{ runId: string; hold: NonNullable<Run["rateHold"]> }> }> {
    return { config: await this.rateLimits(), overrides: this.pacer.activeOverrides(), held: this.store.list().flatMap((run) => (run.rateHold && isActive(run) ? [{ runId: run.id, hold: run.rateHold }] : [])) };
  }

  /**
   * The Burn rate limiting tab (see `buildQuotaLimitation`): the limits a new run of each given project gets, resolved like a run does
   * (the playbook folder's defaults of the project's main checkout, with isolated playbooks read from their base on origin like `list_playbooks`, then config.yaml, then the built-in ones; one set per distinct result among the project's
   * playbooks), and the pacing's numbers per provider. A reading's freshness is judged at the user-level settings.
   */
  async quotaLimitation(workspaces: Array<{ projectId: string; workspaceId: string }> = []): Promise<QuotaLimitation> {
    const user = await this.rateLimits();
    const layer = this.rateConfig?.value;
    this.pruneQuotaReservations();
    const views = this.pacer.view(user.quota);
    const seen = new Set<string>();
    const projects = await Promise.all(
      workspaces
        .filter(({ projectId }) => !seen.has(projectId) && seen.add(projectId))
        .map(async ({ projectId, workspaceId }) => {
          const workspace = await this.peekWorkspace(workspaceId).catch(() => null);
          if (!workspace) return null;
          // The project's main checkout, not whichever workspace the panel listed first (an old run worktree may predate a change of
          // the defaults); isolated playbooks then come from their base on origin, as `list_playbooks` and a new run resolve them.
          const root = workspace.projectRootPath;
          const loaded = await loadPlaybooksForDisplay(root, { projectId }).catch(() => null);
          const resolved = loaded ? await resolveForNewRun(root, loaded).catch(() => loaded.entries.map((entry) => ({ entry }))) : [];
          const sets = new Map<string, { repos: string[]; config: RateLimitsConfig }>();
          // The largest measured cost of one step among the project's playbooks, per provider and window (the throttle's fallback need).
          const unitCost: Record<string, Record<string, number>> = {};
          const burnRates: QuotaBurnRate[] = [];
          for (const { entry } of resolved) {
            if (!entry.playbook) continue;
            if (!burnRates.some((known) => known.playbook === entry.playbook!.id)) burnRates.push(this.burnRateView(entry.playbook));
            for (const { provider } of views) {
              for (const windowId of this.costs.windows(entry.playbook.id, provider)) {
                const unit = this.costs.stepCost(entry.playbook.id, provider, windowId);
                if (unit === null) continue;
                const byWindow = (unitCost[provider] ??= {});
                byWindow[windowId] = Math.max(byWindow[windowId] ?? 0, unit);
              }
            }
            const config = resolveQuotaLimits(layer, entry.playbook.quotaLimits);
            const key = JSON.stringify(config);
            const set = sets.get(key) ?? { repos: [], config };
            if (!set.repos.includes(entry.repo)) set.repos.push(entry.repo);
            sets.set(key, set);
          }
          return { projectId, disabled: this.limitSwitches.state(projectId), label: workspace.projectDisplayName || path.basename(workspace.projectRootPath), unitCost, burnRates, sets: sets.size > 0 ? [...sets.values()] : [{ repos: [], config: user }] };
        }),
    );
    this.refreshAdmittedNeeds();
    return buildQuotaLimitation({
      projects: projects.filter((project) => project !== null).sort((a, b) => a.label.localeCompare(b.label)),
      nowMs: Date.now(),
      views,
      runs: this.store.list(),
      reservations: [...this.reservedQuota.values()].map((entry) => ({ runId: entry.runId, est: entry.est, spent: entry.spent, endedAt: entry.endedAt })),
      basis: (run, provider, windowId) => {
        const need = this.costs.remainingNeed(run.playbook.id, provider, windowId, this.rateSteps(run).get(provider) ?? []);
        const rate = this.costs.burnRate(run.playbook.id, provider, windowId);
        return need?.allByDuration && rate !== null ? { ms: Math.round(need.ms), burnRate: Math.round(rate * 3_600_000 * 100) / 100 } : null;
      },
    });
  }

  /** "Continue anyway": steps whose run uses `provider` start despite the quota pacing for `minutes` (default 60, at most 1440). */
  async overrideQuota(provider: string, minutes?: number): Promise<{ until: string }> {
    const until = this.pacer.override(provider, minutes === undefined ? undefined : minutes * 60_000);
    await this.tick();
    return { until };
  }

  private clearWorkspaceRetry(key: string) {
    const retry = this.workspaceRetries.get(key);
    if (retry) clearTimeout(retry.timer);
    this.workspaceRetries.delete(key);
  }

  private async deferWorkspaceStart(runId: string, stepId: string, error: unknown): Promise<boolean> {
    const key = `${runId}/${stepId}`;
    const count = this.workspaceRetries.get(key)?.count ?? 0;
    this.clearWorkspaceRetry(key);
    if (this.disposed) return false;
    const delay = error instanceof WorkspacePending
      ? (this.options.workspaceRetryDelaysMs ?? WORKSPACE_RETRY_DELAYS_MS)[count] : undefined;
    if (delay === undefined) {
      if (count > 0) await this.store.mutate(runId, (run) => {
        engine.noteEvent(run, "step_start_retry_ended", stepId, "Automatic Workspace retries ended.", nowIso());
      });
      return false;
    }
    const nextAt = Date.now() + delay;
    const retry = () => {
      if (this.disposed) return;
      const pending = this.workspaceRetries.get(key);
      if (!pending || pending.nextAt !== nextAt) return;
      const remaining = nextAt - Date.now();
      if (remaining > 0) {
        // A timer can wake before the wall-clock deadline checked by startReadyAgents.
        pending.timer = setTimeout(retry, remaining);
        (pending.timer as unknown as { unref?: () => void }).unref?.();
        return;
      }
      void this.tick().catch((error) => console.error("[playbooks] workspace retry tick failed:", errorText(error)));
    };
    const timer = setTimeout(retry, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.workspaceRetries.set(key, { count: count + 1, nextAt, timer });
    await this.store.mutate(runId, (run) => {
      if (run.steps[stepId]?.status === "ready") {
        engine.noteEvent(run, "step_start_deferred", stepId,
          `Waiting for the Workspace. Playbooks will retry the step after ${new Date(nextAt).toISOString()}.`, nowIso());
      }
    });
    return true;
  }

  /**
   * Every ready agent step the plugin starts by itself (all but `manage.auto_start: false` and held ones) is started, with
   * the rendered prompt and inputs and an empty brief, as start_playbook's autoStart does. Idempotent: a step is started
   * only while it is `ready`, and never twice at once (startStep). A step that cannot start stays ready and is left to
   * the manager (noticeReadySteps tells it once). A pending Workspace gets bounded retries first.
   */
  private async startReadyAgents(): Promise<void> {
    if (this.options.autoStartAgents === false) return;
    for (const listed of this.store.list()) {
      if (!isActive(listed) || isPaused(listed) || isPipeline(listed) || isManagerless(listed) || !listed.managerAgentId) continue;
      if (this.restricting.has(listed.id)) continue;
      for (const stepId of engine.readySteps(listed)) {
        const run = this.store.get(listed.id)!;
        if (!isActive(run) || isPaused(run)) break;
        if (run.steps[stepId]?.status !== "ready" || !engine.autoStarts(run, stepId)) continue;
        const key = `${run.id}/${stepId}`;
        if (this.autoStartFailed.has(key) || this.startingSteps.has(key) ||
            (this.workspaceRetries.get(key)?.nextAt ?? 0) > Date.now()) continue;
        if (stepHost(engine.stepDef(run, stepId))) {
          if (this.remoteStartPaused(run, stepId) || this.startsLater(run.id, stepId)) continue;
          this.startDetached(run.id, stepId, () => this.startStep(run.managerAgentId, run.id, stepId, ""), (error) => this.leaveToManager(run.id, stepId, error));
          continue;
        }
        try {
          await this.startStep(run.managerAgentId, run.id, stepId, "");
        } catch (error) {
          // Held by rate limiting: the step stays ready and the plugin starts it when the hold is lifted.
          if (error instanceof RateHeldError) {
            if ((error.hold.kind === "pace" || error.hold.kind === "headroom") && run.playbook.steps.some((step) => run.steps[step.id]?.status === "ready" && this.canPaceFallback(run, step))) continue;
            if (this.canStartElsewhere(run, error.hold)) continue;
            break;
          }
          if (error instanceof SharedCheckoutError) {
            await this.waitForCheckout(run.id, stepId, error);
            continue;
          }
          // Started by someone else meanwhile: nothing failed.
          const current = this.store.get(run.id);
          if (!current || !isActive(current) || isPaused(current) ||
              current.steps[stepId]?.status !== "ready" || this.startingSteps.has(key)) continue;
          if (await this.deferWorkspaceStart(run.id, stepId, error)) continue;
          this.autoStartFailed.set(key, errorText(error));
          console.error(`[playbooks] could not start "${stepId}" of ${run.id} by itself:`, errorText(error));
        }
      }
    }
  }

  /** `startReadyAgents` could not start a step on another host: it is tried again when its Workspace is pending, else left to the manager. */
  private async leaveToManager(runId: string, stepId: string, error: unknown): Promise<void> {
    const key = `${runId}/${stepId}`;
    // Started by someone else meanwhile: nothing failed.
    const current = this.store.get(runId);
    if (!current || !isActive(current) || isPaused(current) ||
        current.steps[stepId]?.status !== "ready" || this.startingSteps.has(key)) return;
    if (await this.deferWorkspaceStart(runId, stepId, error)) return;
    this.autoStartFailed.set(key, errorText(error));
    console.error(`[playbooks] could not start "${stepId}" of ${runId} by itself:`, errorText(error));
  }

  /**
   * Starts a step on another host beside the tick: a host can take minutes to answer, and the steps of this daemon must not wait
   * for it. `startStep` marks the step as starting before it waits for anything, so a later tick does not start it again.
   */
  private startDetached(runId: string, stepId: string, start: () => Promise<unknown>, failed: (error: unknown) => Promise<unknown>): void {
    void start().then(() => undefined, async (error: unknown) => {
      if (this.disposed) return;
      // Its attempt is recorded as failed: the next tick goes on from there.
      if (error instanceof RemoteStepError) return this.tick();
      if (error instanceof SharedCheckoutError) return this.waitForCheckout(runId, stepId, error);
      if (error instanceof RemoteAgentBusyError) return this.waitForStop(runId, stepId, error);
      // Tried again when the hold ends.
      if (error instanceof RateHeldError) return;
      await failed(error);
      await this.tick();
    }).catch((error: unknown) => console.error(`[playbooks] could not handle the failed start of "${stepId}" of ${runId}:`, errorText(error)));
  }

  /**
   * A quiet manager must never mean a stall: a ready step only the manager can move (an agent step that opted out of
   * auto-start, one the plugin could not start, a gate to open) is told to it once, when it is idle. While it is
   * mid-turn nothing is marked: its turn end checks again (onManagerTurnEnded).
   */
  private async noticeReadySteps(runId?: string): Promise<void> {
    if (this.options.autoStartAgents === false) return;
    for (const listed of runId ? [this.store.get(runId)] : this.store.list()) {
      if (!listed || !isActive(listed) || isPaused(listed) || isPipeline(listed) || isManagerless(listed) || !listed.managerAgentId) continue;
      for (const key of [...this.autoStartFailed.keys()]) {
        const [rid, sid] = key.split("/");
        if (rid === listed.id && this.store.get(rid!)?.steps[sid!]?.status !== "ready") this.autoStartFailed.delete(key);
      }
      const waiting = engine.readySteps(listed).filter((id) => !engine.autoStarts(listed, id) || this.autoStartFailed.has(`${listed.id}/${id}`));
      const told = (id: string) => `${listed.id}/${id}/${listed.steps[id]!.attempts.length}/${listed.steps[id]!.loop}`;
      const fresh = waiting.filter((id) => !this.toldReady.has(told(id)));
      if (fresh.length === 0 || this.busyManagers.has(listed.managerAgentId) || this.retiredManagers.has(listed.managerAgentId)) continue;
      for (const id of fresh) this.toldReady.add(told(id));
      // A wake-up already queued carries the ready list.
      if (listed.inbox.length > 0) continue;
      const lines = fresh.map((id) => {
        const step = engine.stepDef(listed, id);
        if (step.kind === "gate") return `Gate step "${id}" is ready: open it with request_gate.`;
        const failed = this.autoStartFailed.get(`${listed.id}/${id}`);
        return failed ? `The plugin could not start "${id}" by itself (${failed}). Inspect the Workspace and confirm that no agent started before using start_step.` : `Step "${id}" is ready and waits for your brief (manage.auto_start: false): start it with start_step.`;
      });
      await this.enqueue(listed.id, lines);
      await this.deliver(listed.id);
    }
  }

  /** Whether the manager has something to decide after a state change: the run ended, a gate is open, or a ready step only it can move. */
  private managerNeeded(run: Run): boolean {
    return !!run.planningOnly?.held || !isActive(run) || isTerminal(run.status) || run.gates.some((gate) => gate.status === "pending") || engine.readyForManager(run).length > 0;
  }

  /** One step of the tick: a failure is reported and the next phases still run (one damaged run must not stop every run's ready steps). */
  private async tickPhase(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      console.error(`[playbooks] tick phase ${name} failed:`, errorText(error));
    }
  }

  // ---------------------------------------------------------------- runs with no manager (manager.mode: none)

  /**
   * The plugin does what a Playbook Manager does, for every active, unpaused run with `manager.mode: none`: normalizes its
   * gates (a manager-decided gate goes to a human), applies the reported steps, opens the gates of ready gate steps and
   * starts the ready agent steps. One pass per tick; each outcome of a pass makes ready steps, so the tick runs again.
   */
  private async driveManagerless(): Promise<void> {
    for (const candidate of this.store.list()) {
      if (!isManagerless(candidate) || !isActive(candidate) || isPaused(candidate)) continue;
      const runId = candidate.id;
      // No manager decides a gate: one that named the manager is a human's.
      await this.store.mutate(runId, (run) => {
        for (const gate of run.gates) if (gate.status === "pending" && gate.decider.by === "manager") gate.decider = { by: "human" };
      });
      for (const step of candidate.playbook.steps) {
        const run = this.store.get(runId)!;
        if (!isActive(run) || isPaused(run)) break;
        if (step.kind === "agent" && run.steps[step.id]!.status === "reported" && isStepLive(run, step.id)) await this.applyReportedByPlugin(runId, step.id);
      }
      for (const stepId of engine.readySteps(this.store.get(runId)!)) {
        const run = this.store.get(runId)!;
        if (!isActive(run) || isPaused(run)) break;
        const step = engine.stepDef(run, stepId);
        if (run.steps[stepId]!.status !== "ready") continue;
        if (step.kind === "gate") {
          await this.store.mutate(runId, (current) => {
            if (current.steps[stepId]!.status !== "ready") return;
            const gate = engine.requestGate(current, stepId, step.title || step.id, nowIso());
            if (gate.decider.by === "manager") gate.decider = { by: "human" };
          });
        } else if (step.kind === "agent") {
          const key = `${runId}/${stepId}`;
          if (this.startingSteps.has(key) || (this.workspaceRetries.get(key)?.nextAt ?? 0) > Date.now()) continue;
          if (stepHost(step)) {
            if (this.remoteStartPaused(run, stepId) || this.startsLater(runId, stepId)) continue;
            this.startDetached(runId, stepId, () => this.startStep("", runId, stepId, ""), async (error) => {
              const current = this.store.get(runId);
              if (!current || !isActive(current) || isPaused(current)) return;
              if (current.steps[stepId]?.status === "ready" && await this.deferWorkspaceStart(runId, stepId, error)) return;
              await this.stopRunByPlugin(runId, `step "${stepId}" could not start: ${errorText(error)}`);
            });
            continue;
          }
          try {
            await this.startStep("", runId, stepId, "");
          } catch (error) {
            if (error instanceof SharedCheckoutError) {
              await this.waitForCheckout(runId, stepId, error);
              continue;
            }
            if (error instanceof RateHeldError) {
              if ((error.hold.kind === "pace" || error.hold.kind === "headroom") && run.playbook.steps.some((step) => run.steps[step.id]?.status === "ready" && this.canPaceFallback(run, step))) continue;
              if (this.canStartElsewhere(run, error.hold)) continue;
              break;
            }
            const current = this.store.get(runId);
            if (!current || !isActive(current) || isPaused(current)) break;
            if (current.steps[stepId]?.status === "ready" &&
                await this.deferWorkspaceStart(runId, stepId, error)) continue;
            await this.stopRunByPlugin(runId, `step "${stepId}" could not start: ${errorText(error)}`);
          }
        }
      }
      // A gate opened above starts its role decider in the same tick (runDeciders follows).
    }
  }

  /**
   * A reported agent step of a run with no manager: every reported outcome is applied as the manager's complete_step would
   * (same checks, same events). A step that ended with no report, or whose agent was lost or stopped, counts as a failure
   * (the YAML's `retries` / `on` decide what follows; a lost or stopped agent stops the run). A failure that ends the run
   * leaves it failed, with the step's text in `failure`.
   */
  private async applyReportedByPlugin(runId: string, stepId: string): Promise<void> {
    const run = this.store.get(runId)!;
    const step = engine.stepDef(run, stepId);
    const attempt = run.steps[stepId]!.attempts.at(-1)!;
    const head = `step "${stepId}" attempt ${attempt.n}`;
    let report = attempt.report;
    if (!report) {
      const why = `${head} ended (${attempt.turnEnd ?? "?"}) without reporting${attempt.lastMessage ? `: ${attempt.lastMessage.slice(0, 500)}` : ""}`;
      if (attempt.turnEnd === "lost" || attempt.turnEnd === "canceled" || !step.outcomes.includes("failure")) return this.stopRunByPlugin(runId, why);
      report = { outcome: "failure", summary: why, outputs: {} };
    }
    if (!step.outcomes.includes(report.outcome)) return this.stopRunByPlugin(runId, `${head} reported "${report.outcome}", which the step does not declare (${step.outcomes.join(", ")}): ${report.summary}`);
    const input = { outcome: report.outcome, summary: report.summary, outputs: report.outputs, now: nowIso() };
    let effects: engine.Effects | null;
    try {
      effects = await this.store.mutate(runId, (current) => {
        const live = current.steps[stepId];
        if (live?.status !== "reported" || live.attempts.at(-1)?.n !== attempt.n || isPaused(current)) return null;
        const done = this.withStops(current, engine.completeStep(current, stepId, input));
        // A run that ends on this report says why: the step's own text, not only that it ended.
        if (current.status === "failed" && current.failure && report.summary && !current.failure.includes(report.summary)) current.failure = `${current.failure}: ${report.summary.slice(0, 500)}`;
        return done;
      });
    } catch (error) {
      return this.stopRunByPlugin(runId, `${head} reported ${report.outcome} but it could not be applied: ${errorText(error)}`);
    }
    if (!effects) return;
    await this.applyEffects(runId, effects);
    await this.admitQueued(runId);
  }

  /** Whether a run (by id) has no manager: for the step agents' tool list. */
  isManagerlessRun(runId: string | undefined): boolean {
    const run = runId ? this.store.get(runId) : undefined;
    return run !== undefined && isManagerless(run);
  }

  /** In-memory: gates with no live agent to ask, so they are not looked at every tick (the panel decides them). */
  private readonly chatSkipped = new Set<string>();

  /**
   * A run with no manager: a human gate is shown in the panel and, when the step agent that precedes it is still alive
   * (not archived, idle), also put to the human in that agent's conversation: the plugin asks it to use AskUserQuestion and
   * then answer_gate. Either surface closes the gate (settleGateChats tidies the other).
   */
  private async askGatesInChat(): Promise<void> {
    for (const run of this.store.list()) {
      if (!isManagerless(run) || !isActive(run) || isPaused(run)) continue;
      for (const gate of run.gates) {
        const key = `${run.id}:${gate.id}`;
        if (!waitsForHuman(gate) || gate.kind === "permission" || gate.kind === "manager_question" || gate.chatAgentId || this.chatSkipped.has(key)) continue;
        const step = engine.stepDef(run, gate.stepId);
        const owners = gate.kind === "ask" ? [gate.stepId] : step.needs;
        const candidates = owners
          .map((id) => ({ id, attempt: run.steps[id]?.attempts.at(-1) }))
          .filter((entry): entry is { id: string; attempt: NonNullable<typeof entry.attempt> } => entry.attempt !== undefined && !isAgentlessAttempt(entry.attempt.agentId) && !entry.attempt.host)
          .sort((a, b) => Date.parse(b.attempt.endedAt ?? b.attempt.startedAt) - Date.parse(a.attempt.endedAt ?? a.attempt.startedAt));
        let target: string | null = null;
        let busy = false;
        for (const { attempt } of candidates) {
          const agent = await this.api().agents.ref(attempt.agentId).refresh().catch(() => null);
          if (!agent || agent.agent.archivedAt) continue;
          if (agent.agent.status !== "idle") busy = true;
          else {
            target = attempt.agentId;
            break;
          }
        }
        if (!target) {
          // A busy agent is asked when its turn ends; none alive: the panel only.
          if (!busy) this.chatSkipped.add(key);
          continue;
        }
        const claimed = await this.store.mutate(run.id, (current) => {
          const live = current.gates.find((candidate) => candidate.id === gate.id);
          if (!live || live.status !== "pending" || live.chatAgentId) return false;
          live.chatAgentId = target;
          return true;
        });
        if (!claimed) continue;
        try {
          await this.api().agents.ref(target).send(gateChatPrompt(run.id, gate, choicesOfGate(gate, step)));
        } catch (error) {
          console.error(`[playbooks] could not put gate ${gate.id} of ${run.id} to agent ${target}:`, errorText(error));
          await this.store.mutate(run.id, (current) => {
            const live = current.gates.find((candidate) => candidate.id === gate.id);
            if (live) live.chatAgentId = null;
          });
          this.chatSkipped.add(key);
        }
      }
    }
  }

  /** A gate that was put to an agent and is now closed: if the panel (or a cancel) closed it, the agent's open question is dismissed. */
  private async settleGateChats(): Promise<void> {
    for (const run of this.store.list()) {
      for (const gate of run.gates) {
        if (!gate.chatAgentId || gate.chatClosed || gate.status === "pending") continue;
        await this.store.mutate(run.id, (current) => {
          const live = current.gates.find((candidate) => candidate.id === gate.id);
          if (live) live.chatClosed = true;
        });
        if (gate.decidedVia === "chat") continue;
        const how = gate.decidedVia ? `in the Playbooks panel: ${gate.status}` : `because the run ${run.status}`;
        await this.dismissQuestions(gate.chatAgentId, `Gate ${gate.id} was closed ${how}. Do not call answer_gate. End your turn.`);
      }
    }
  }

  /** answer_gate: the human answered the gate's question in this step agent's conversation. */
  async answerGateFromChat(agentId: string, input: { gateId: string; decision: string; comment: string | null }): Promise<string> {
    let found: { run: Run; gate: Gate } | null = null;
    for (const run of this.store.list()) {
      const gate = run.gates.find((candidate) => candidate.chatAgentId === agentId && (candidate.id === input.gateId || candidate.stepId === input.gateId));
      if (gate) found = { run, gate };
    }
    if (!found) throw new UserError(`no gate "${input.gateId}" was put to you: nothing to answer`);
    if (found.gate.status !== "pending") return `Gate ${found.gate.id} is already decided (${found.gate.status}${found.gate.decidedVia ? ` via ${found.gate.decidedVia}` : ""}). Do not answer it again: end your turn.`;
    const result = await this.decideGate(found.run.id, found.gate.id, { decision: input.decision, comment: input.comment, by: "a human, in the conversation", via: "chat", now: nowIso() });
    if (result.alreadyDecided) return `Gate ${result.gate.id} was just decided (${result.gate.status} via ${result.gate.decidedVia ?? "?"}). End your turn.`;
    return `Recorded "${input.decision}" for gate ${result.gate.id}. End your turn: the plugin carries on.`;
  }

  /** A run with no manager stops in its failed state: visible in the panel, `run.failed` is emitted, restart_run works. */
  private async stopRunByPlugin(runId: string, reason: string): Promise<void> {
    const run = this.store.get(runId);
    if (!run || isTerminal(run.status)) return;
    await this.failRun(runId, reason);
  }

  // ---------------------------------------------------------------- workspace archiving

  /**
   * `workspace: { archive: on_end }`: archives the workspace the plugin created for a run once the
   * run has ended and nothing else lives there. Every check is programmatic; a refusal is
   * written in the run's history and never fails the run.
   */
  private async archiveEndedWorkspaces(): Promise<void> {
    for (const candidate of this.store.list()) {
      if (candidate.workspaceArchive !== null || !candidate.workspaceCreated || !isTerminal(candidate.status) || isActive(candidate) || candidate.batch || isPipeline(candidate)) continue;
      if (candidate.playbook.workspace.archive !== "on_end") continue;
      const verdict = await this.workspaceArchiveVerdict(candidate.id).catch((error: unknown) => ({ skip: `could not check: ${errorText(error)}` }));
      if (verdict === "wait") continue;
      if (verdict === "ok") {
        const archived = await this.archiveWorkspace(candidate.workspaceId, { runId: candidate.id, policy: "on_end" }).then(() => null, (error: unknown) => errorText(error));
        if (archived === null) {
          await this.store.mutate(candidate.id, (run) => {
            run.workspaceArchive = "done";
            engine.noteEvent(run, "workspace_archived", null, `workspace ${run.workspaceId} archived (workspace.archive: on_end)`, nowIso());
          });
          continue;
        }
        await this.skipWorkspaceArchive(candidate.id, `archive_workspace failed: ${archived}`);
        continue;
      }
      await this.skipWorkspaceArchive(candidate.id, verdict.skip);
    }
  }

  private async skipWorkspaceArchive(runId: string, reason: string): Promise<void> {
    await this.store.mutate(runId, (run) => {
      run.workspaceArchive = "skipped";
      engine.noteEvent(run, "workspace_kept", null, `workspace ${run.workspaceId} not archived: ${reason}`, nowIso());
    });
  }

  /** "ok": archive it; "wait": ask again later (something is still running); otherwise why it is kept. */
  private async workspaceArchiveVerdict(runId: string, retry = false): Promise<"ok" | "wait" | { skip: string }> {
    const run = this.store.get(runId)!;
    if (run.status === "failed" && run.playbook.workspace.keepFailed) return { skip: "the run failed and keep_failed is true" };
    const others = this.store.list().filter((other) => other.id !== run.id && other.workspaceId === run.workspaceId);
    if (others.some((other) => isActive(other))) return "wait";
    const open = others.concat(run).find((other) => other.gates.some((gate) => gate.status === "pending"));
    if (open) return { skip: `run ${open.id} has an open gate` };
    const workspace = await this.lookupWorkspace(run.workspaceId);
    if (!workspace) return { skip: "the workspace no longer exists" };
    const listed = await this.api().agents.list({ filter: { projectKeys: [run.projectId] } });
    const agents = listed.entries.map((entry) => entry.agent).filter((agent) => agent.workspaceId === run.workspaceId && !agent.archivedAt && !agent.internal);
    const runIds = new Set(this.store.list().filter((other) => other.workspaceId === run.workspaceId).map((other) => other.id));
    const foreign = agents.filter((agent) => !(agent.labels?.[MANAGER_LABEL] === "true" || (agent.labels?.[RUN_LABEL] && runIds.has(agent.labels[RUN_LABEL]))));
    if (foreign.length > 0) return { skip: `it holds agents the plugin did not create: ${foreign.map((agent) => agent.id).join(", ")}` };
    if (agents.some((agent) => agent.status === "running" || agent.status === "initializing" || (retry && (agent.pendingPermissions?.length ?? 0) > 0))) return "wait";
    if ((retry || run.status === "canceled") && workspace.workspaceDirectory && workspace.workspaceDirectory !== workspace.projectRootPath) {
      const unsaved = await unsavedWork(workspace.workspaceDirectory, run.status === "canceled");
      if (unsaved) return { skip: unsaved };
    }
    return "ok";
  }

  // ---------------------------------------------------------------- fan-out steps

  /** Starts the ready fan-out steps and moves every running one forward: notices ended child runs, starts pending ones under `max_active`, joins. */
  private async driveFanouts(): Promise<void> {
    for (const listed of this.store.list()) {
      if (!isActive(listed) || isPaused(listed) || isPipeline(listed)) continue;
      await this.driveFanoutsOf(listed).catch((error: unknown) => console.error(`[playbooks] fan-outs of ${listed.id} failed:`, errorText(error)));
    }
  }

  private async driveFanoutsOf(listed: Run): Promise<void> {
    if (this.store.get(listed.id)?.planningOnly) return;
    {
      for (const stepId of engine.readyFanouts(listed)) {
        const begun = await this.store.mutate(listed.id, (current) => {
          if (current.steps[stepId]!.status !== "ready" || isPaused(current)) return null;
          const id = fanoutAttemptId(current.id, stepId, current.steps[stepId]!.attempts.length + 1);
          return { id, ...engine.startFanout(current, stepId, { agentId: id, now: nowIso() }) };
        });
        if (!begun) continue;
        this.armTimeout(this.store.get(listed.id)!, stepId);
        if (begun.error) await this.finishFanout(listed.id, stepId, begun.id, { outcome: "failure", summary: begun.error, outputs: {} });
      }
      for (const step of listed.playbook.steps) {
        if (!step.fanout) continue;
        const attempt = this.store.get(listed.id)?.steps[step.id]?.attempts.at(-1);
        if (attempt && isFanoutAttempt(attempt.agentId) && this.store.get(listed.id)!.steps[step.id]!.status === "running") {
          await this.advanceFanout(listed.id, step.id, attempt.agentId).catch((error: unknown) => console.error(`[playbooks] fan-out "${step.id}" of ${listed.id} failed to advance:`, errorText(error)));
        }
      }
    }
  }

  /** The reservation of a started run whose record does not exist yet, for exactly this playbook and inputs. */
  private reservedSame(projectId: string, playbookId: string, inputs: Record<string, VarValue>): Reservation | undefined {
    return [...this.reservations.values()].flat().find((r) => r.projectId === projectId && r.playbook.id === playbookId && canonicalJson(r.inputs) === canonicalJson(inputs) && !this.store.get(r.runId));
  }

  /**
   * An identical start that is already there: an ACTIVE run of the playbook in the project with the same inputs
   * (canonical JSON: keys in any order), a start whose run record does not exist yet (reservation), or one whose
   * workspace is still being created. None for an ended run.
   */
  private duplicateOf(projectId: string | null, playbookId: string, inputs: Record<string, VarValue>, checkout?: PinnedCheckout): DuplicateStart | undefined {
    const canon = canonicalJson(inputs);
    const same = this.store.list().find((run) => run.projectId === projectId && run.playbook.id === playbookId &&
      run.worktree?.sourceRepo === checkout?.repo && (!checkout || run.worktree?.base === checkout.ref) &&
      !isTerminal(run.status) && canonicalJson(run.inputs) === canon);
    if (same) return { status: "duplicate", runId: same.id, runStatus: same.status, workspaceId: same.workspaceId ?? null, message: `Run ${same.id} of "${playbookId}" is already active with the same inputs.` };
    if (checkout) return undefined;
    const reserved = projectId ? this.reservedSame(projectId, playbookId, inputs) : undefined;
    if (reserved) return { status: "duplicate", runId: reserved.runId, runStatus: "starting", workspaceId: [...this.reservations.entries()].find(([, list]) => list.includes(reserved))?.[0] ?? null, message: reserved.verifiedLaunch
      ? `Run ${reserved.runId} of "${playbookId}" already has a workspace reservation. If manager creation failed, inspect the workspace before using recover_launch.`
      : `Run ${reserved.runId} of "${playbookId}" was started with the same inputs and is still starting (its manager creates the run record within a minute).` };
    const pending = [...this.launchJobs.values()].find(({ reservation, runId, status }) =>
      !this.store.get(runId) && status !== "failed" && status !== "dismissed" && reservation.projectId === projectId &&
      reservation.playbook.id === playbookId && canonicalJson(reservation.inputs) === canon);
    if (pending) return { status: "duplicate", runId: pending.runId, runStatus: pending.status, workspaceId: pending.workspaceId,
      message: `Launch ${pending.runId} already exists. Check get_run for its status.` };
    const flying = this.startsInFlight.get(this.inFlightKey(projectId, playbookId, inputs));
    if (flying) return { status: "duplicate", runId: flying.runId, runStatus: "starting", workspaceId: null, message: `Run ${flying.runId} of "${playbookId}" was started with the same inputs and its workspace is still being created.` };
    return undefined;
  }

  private inFlightKey(projectId: string | null, playbookId: string, inputs: Record<string, unknown>): string {
    return `${projectId ?? ""}\u0000${playbookId}\u0000${canonicalJson(inputs)}`;
  }

  /** Claim and registration happen without yielding. The saved reservation, deferred job or run takes over before release. */
  private readonly pendingClaims = new Map<string, string>();

  private async withStartClaim<T>(projectId: string | null, playbook: Playbook, inputs: Record<string, VarValue>, id: string, force: boolean, start: () => Promise<T>): Promise<T> {
    const claim = playbook.startClaim;
    if (!claim || force) return start();
    const value = String(inputs[claim.input] ?? "").trim().toUpperCase();
    if (!value || !projectId) throw new UserError("A start claim requires a project and a non-empty work key.");
    const key = canonicalJson([projectId, claim.group, value]);
    const owns = (record: Pick<Reservation, "projectId" | "playbook" | "inputs">) => {
      const other = record.playbook.startClaim;
      return record.projectId === projectId && other?.group === claim.group &&
        String(record.inputs[other.input] ?? "").trim().toUpperCase() === value;
    };
    const owner = this.pendingClaims.get(key)
      ?? this.store.list().find(run => run.id !== id && !isTerminal(run.status) && owns(run))?.id
      ?? [...this.reservations.values()].flat().find(r => r.runId !== id && owns(r))?.runId
      ?? [...this.launchJobs.values()].find(job => job.runId !== id && !this.store.get(job.runId) &&
        job.status !== "failed" && job.status !== "dismissed" && owns(job.reservation))?.runId;
    if (owner) throw new UserError(`Work in group "${claim.group}" is already claimed by ${owner}. Inspect its scope and owner before continuing.`);
    this.pendingClaims.set(key, id);
    try { return await start(); }
    finally { this.pendingClaims.delete(key); }
  }

  private assertClaimedChild(link: NonNullable<Run["parent"]>, id: string, attempt: string, inputs: Record<string, VarValue>, playbook: Playbook): void {
    const parent = this.store.get(link.runId);
    const state = parent?.steps[link.stepId];
    const item = state?.fanout?.children.find(child => child.runId === id && child.key === link.key);
    const assigned = item && engine.resolveRunInputs(playbook, item.inputs);
    if (!parent || isPaused(parent) || isTerminal(parent.status) || state?.status !== "running" ||
        state.attempts.at(-1)?.agentId !== attempt || !state.fanout?.admissionLimit ||
        state.fanout.children.filter(child => !engine.isChildDone(child)).length > state.fanout.admissionLimit ||
        engine.stepDef(parent, link.stepId).fanout?.playbook !== playbook.id ||
        !assigned?.ok || canonicalJson(assigned.inputs) !== canonicalJson(inputs) ||
        item?.status !== "starting" || !playbook.startClaim || inputs[playbook.startClaim.input] !== item.key)
      throw new UserError("The checked child no longer holds its original fan-out slot.");
  }

  /** Runs a start in a new workspace with its run id known and registered up front, so an identical start made while the (slow) workspace creation runs finds it. */
  private async trackNewStart<T>(projectId: string | null, playbook: Playbook, inputs: Record<string, VarValue>, start: (runId: string) => Promise<T>, force = false): Promise<T> {
    const key = this.inFlightKey(projectId, playbook.id, inputs);
    const entry = { runId: `run_${shortId()}`, projectId, playbook };
    this.startsInFlight.set(key, entry);
    try {
      return await this.withStartClaim(projectId, playbook, inputs, entry.runId, force, () => start(entry.runId));
    } finally {
      if (this.startsInFlight.get(key) === entry) this.startsInFlight.delete(key);
    }
  }

  /**
   * `start_playbook` `request_id`: the first call with an id (per caller) runs `start`; a call with the same id within 10
   * minutes gets that same outcome (it waits for it when it is still going) instead of starting anything. Same id with
   * another playbook, inputs or target is refused. A failed start forgets its id, so a retry really retries.
   */
  startOnce<T>(callerId: string, requestId: string, fingerprint: string, start: () => Promise<T>): Promise<{ result: T; reused: boolean }> {
    const now = Date.now();
    for (const [k, v] of this.startRequests) if (now - v.at > START_REQUEST_TTL_MS) this.startRequests.delete(k);
    const key = `${callerId}\u0000${requestId}`;
    const known = this.startRequests.get(key);
    if (known) {
      if (known.fingerprint !== fingerprint) return Promise.reject(new UserError(`request_id "${requestId}" was already used by a start_playbook call with other arguments: use a new request_id for a different start`));
      return (known.result as Promise<T>).then((result) => ({ result, reused: true }));
    }
    const result = start();
    const entry = { at: now, fingerprint, result };
    this.startRequests.set(key, entry);
    result.catch(() => {
      if (this.startRequests.get(key) === entry) this.startRequests.delete(key);
    });
    return result.then((r) => ({ result: r, reused: false }));
  }

  private isReservedRun(runId: string): boolean {
    return [...this.reservations.values()].some((list) => list.some((reservation) => reservation.runId === runId));
  }

  private async advanceFanout(runId: string, stepId: string, attemptId: string): Promise<void> {
    const live = (run: Run | undefined) => run?.steps[stepId]?.attempts.at(-1)?.agentId === attemptId && run.steps[stepId]!.status === "running";
    await this.store.mutate(runId, (current) => {
      if (!live(current)) return;
      engine.syncFanout(current, stepId, { now: nowIso(), nowMs: Date.now(), runOf: (id) => this.store.get(id), reserved: (id) => this.isReservedRun(id), startTimeoutMs: FANOUT_START_TIMEOUT_MS });
    });
    if (engine.stepDef(this.store.get(runId)!, stepId).fanout!.pool) await this.advancePool(runId, stepId, live);
    const run = this.store.get(runId);
    if (!live(run)) return;
    const step = engine.stepDef(run!, stepId);
    const state = run!.steps[stepId]!.fanout!;
    for (const child of engine.childrenToStart(state, step.fanout!.maxActive)) {
      // Marked starting before anything is created: a second pass, or a restart, never starts it again.
      const marked = await this.store.mutate(runId, (current) => {
        if (!live(current) || isPaused(current)) return null;
        const latest = current.steps[stepId]!.fanout!;
        const target = engine.childrenToStart(latest, step.fanout!.maxActive).find((candidate) => candidate.key === child.key);
        if (!target || target.status !== "pending") return null;
        target.status = "starting";
        target.runId = `run_${shortId()}`;
        target.startedAt = nowIso();
        engine.noteEvent(current, "fanout_child_starting", stepId, `${target.key}: ${target.runId}`, nowIso());
        return target.runId;
      });
      if (!marked) continue;
      const settle = (change: (target: FanoutChildState) => void) =>
        this.store.mutate(runId, (current) => {
          const target = current.steps[stepId]?.fanout?.children.find((candidate) => candidate.key === child.key);
          if (live(current) && target?.runId === marked && target.status === "starting") change(target);
        });
      try {
        const started = await this.startFromPanel({
          workspaceId: run!.workspaceId,
          playbook: step.fanout!.playbook,
          inputs: child.inputs,
          force: false,
          workspaceName: child.workspaceName,
          child: { runId: marked, parent: { runId, stepId, key: child.key }, attemptId },
        });
        if (started.status === "duplicate") {
          await settle((target) => Object.assign(target, { status: "not_started", runId: null, error: `${started.message} Not started again.`, endedAt: nowIso() }));
        } else {
          await settle((target) => {
            target.workspaceId = started.workspaceId;
          });
        }
      } catch (error) {
        if (error instanceof ConcurrencyError) {
          // Waits for a free slot of the child playbook's `concurrency`.
          await settle((target) => Object.assign(target, { status: "pending", runId: null, startedAt: null }));
          break;
        }
        await settle((target) => Object.assign(target, { status: "not_started", runId: null, error: errorText(error), endedAt: nowIso() }));
      }
    }
    const after = this.store.get(runId)!;
    if (live(after) && engine.fanoutJoined(after.steps[stepId]!.fanout!, step.fanout!.pool)) {
      await this.finishFanout(runId, stepId, attemptId, engine.fanoutResult(after.steps[stepId]!.fanout!));
    }
  }

  /**
   * A work pool's refill: follows the pass in flight (applying its items in one state change when its run completed), and starts
   * the next pass when one is due. At most one pass exists at a time; children that end meanwhile make the follow-up pass due once.
   */
  private async advancePool(runId: string, stepId: string, live: (run: Run | undefined) => boolean): Promise<void> {
    const config = engine.stepDef(this.store.get(runId)!, stepId).fanout!.pool!;
    const emit = async (n: number) => {
      const pass = this.store.get(runId)?.steps[stepId]?.fanout?.pool?.passes.find((candidate) => candidate.n === n);
      if (!pass || pass.status === "starting" || pass.status === "running") return;
      await this.bus
        .emit("fanout.refill", { runId, stepId, n, phase: "ended", status: pass.status, passRunId: pass.runId, doneKeys: pass.keys, added: pass.added, skipped: pass.skipped, error: pass.error }, { runId, source: "fanout" })
        .catch((error: unknown) => console.error("[playbooks] could not emit fanout.refill:", errorText(error)));
    };
    const flying = this.store.get(runId)?.steps[stepId]?.fanout && engine.poolPassInFlight(this.store.get(runId)!.steps[stepId]!.fanout!);
    if (flying) {
      await this.store.mutate(runId, (current) => {
        if (!live(current)) return;
        const synced = engine.syncPass(current, stepId, { now: nowIso(), nowMs: Date.now(), runOf: (id) => this.store.get(id), reserved: (id) => this.isReservedRun(id) || this.startingPasses.has(id), startTimeoutMs: FANOUT_START_TIMEOUT_MS });
        if (synced) engine.applyPass(current, stepId, config, synced.completed, nowIso());
      });
      await emit(flying.n);
    }
    const due = await this.store.mutate(runId, (current) => {
      if (!live(current) || isPaused(current)) return null;
      const state = current.steps[stepId]!.fanout!;
      if (engine.poolCheckLimit(current, stepId, config, nowIso())) return null;
      if (!engine.poolPassDue(state, config, Date.now())) return null;
      const pass = engine.beginPass(current, stepId, config, { runId: `run_${shortId()}`, now: nowIso() });
      const inputs = engine.poolPassInputs(current, stepId, config, pass.n);
      return { pass: { ...pass }, inputs };
    });
    if (!due) return;
    const { pass, inputs } = due;
    const settle = (change: (target: PoolPassState) => void, event = false) =>
      this.store.mutate(runId, (current) => {
        const target = current.steps[stepId]?.fanout?.pool?.passes.find((candidate) => candidate.n === pass.n);
        if (target) change(target);
      }).then(() => (event ? emit(pass.n) : undefined));
    const fail = (error: string) => this.store.mutate(runId, (current) => engine.endPass(current, stepId, "failed", error, nowIso())).then(() => emit(pass.n));
    if (!inputs.ok) return fail(inputs.error);
    this.startingPasses.add(pass.runId!);
    try {
      const started = await this.startFromPanel({
        workspaceId: this.store.get(runId)!.workspaceId,
        playbook: config.playbook,
        inputs: inputs.inputs,
        force: false,
        workspaceName: `Refill #${pass.n}`,
        child: { runId: pass.runId!, parent: { runId, stepId, key: `refill:${pass.n}` } },
      });
      if (started.status === "duplicate") return fail(`${started.message} Not started again.`);
      await settle((target) => {
        target.workspaceId = started.workspaceId;
      });
      await this.bus
        .emit("fanout.refill", { runId, stepId, n: pass.n, phase: "started", status: "running", passRunId: pass.runId, doneKeys: pass.keys, added: [], skipped: 0, error: null }, { runId, source: "fanout" })
        .catch((error: unknown) => console.error("[playbooks] could not emit fanout.refill:", errorText(error)));
    } catch (error) {
      // The pass playbook's `concurrency` is full: the pass waits and does not count.
      if (error instanceof ConcurrencyError) await this.store.mutate(runId, (current) => engine.abandonPass(current, stepId, pass.n));
      else await fail(errorText(error));
    } finally {
      this.startingPasses.delete(pass.runId!);
    }
  }

  /** Records the join's result as the attempt's report and ends it; the step completes now, or on resume if the run is paused. */
  private async finishFanout(runId: string, stepId: string, attemptId: string, result: { outcome: string; summary: string; outputs: Record<string, unknown> }): Promise<void> {
    this.clearTimeout(attemptId);
    await this.store.mutate(runId, (run) => {
      const attempt = run.steps[stepId]?.attempts.at(-1);
      if (attempt?.agentId !== attemptId || run.steps[stepId]!.status !== "running") return;
      engine.recordAutomaticReport(run, attemptId, result, nowIso());
      engine.endTurn(run, attemptId, { turnEnd: "completed", lastMessage: result.summary, now: nowIso() });
    });
    await this.settleScripts(runId);
  }

  /**
   * Stops the children of a fan-out attempt that ended without joining (the run was canceled or failed, the step was reset or
   * timed out): waiting ones are marked not started, active runs are canceled, and a run still being created is never created.
   * Does nothing with `cancel_children: false`; the children then keep running unobserved.
   */
  private async cancelFanoutChildren(runId: string, attemptId: string, reason: string): Promise<void> {
    const run = this.store.get(runId);
    const step = run?.playbook.steps.find((candidate) => candidate.fanout && run.steps[candidate.id]?.attempts.at(-1)?.agentId === attemptId);
    if (!run || !step?.fanout) return;
    const tracked = !!run.cancellationCleanup;
    let pending = false;
    const stopChild = async (child: Run | undefined) => {
      if (!child) return true;
      if (run.cancellationCleanup) {
        const seq = run.cancellationCleanup.childSeq[child.id];
        if (seq === undefined || child.history.some((entry) => entry.seq > seq && entry.type === "run_restarted")) {
          // A different execution owns this ID now. Neither stop it nor report it as canceled.
          await this.store.mutate(runId, (current) => engine.noteEvent(current, "child_stop_superseded", step.id, child.id, nowIso()));
          return false;
        }
      }
      if (isTerminal(child.status)) return true;
      try {
        await this.cancelRun(child.id, `its parent run's fan-out step "${step.id}" stopped: ${reason}`,
          "because its parent run's fan-out stopped", { trackCleanup: tracked });
        return true;
      } catch (error) {
        console.error(`[playbooks] could not cancel child run ${child.id}:`, errorText(error));
        if (!tracked || isTerminal(this.store.get(child.id)?.status ?? child.status)) return true;
        pending = true;
        return false;
      }
    };
    const flying = run.steps[step.id]!.fanout?.pool && engine.poolPassInFlight(run.steps[step.id]!.fanout!);
    if (flying) {
      for (const [workspaceId, list] of this.reservations) {
        const rest = list.filter((reservation) => reservation.runId !== flying.runId);
        if (rest.length !== list.length) rest.length > 0 ? this.reservations.set(workspaceId, rest) : this.reservations.delete(workspaceId);
      }
      const passRun = flying.runId ? this.store.get(flying.runId) : undefined;
      if (await stopChild(passRun)) await this.store.mutate(runId, (current) => engine.endPass(current, step.id, "canceled", reason, nowIso()));
    }
    if (!step.fanout.cancelChildren) {
      if (pending) throw new Error("Refill cancellation pending recovery");
      return;
    }
    const children = run.steps[step.id]!.fanout?.children.filter((child) => !engine.isChildDone(child)) ?? [];
    const outcomes = new Map<string, "canceled" | "not_started">();
    for (const child of children) {
      if (child.status === "pending" || !child.runId) {
        outcomes.set(child.key, "not_started");
        continue;
      }
      for (const [workspaceId, list] of this.reservations) {
        const rest = list.filter((reservation) => reservation.runId !== child.runId);
        if (rest.length !== list.length) rest.length > 0 ? this.reservations.set(workspaceId, rest) : this.reservations.delete(workspaceId);
      }
      const childRun = this.store.get(child.runId);
      if (!(await stopChild(childRun))) continue;
      outcomes.set(child.key, childRun || child.status === "running" ? "canceled" : "not_started");
    }
    await this.store.mutate(runId, (current) => {
      for (const target of current.steps[step.id]!.fanout?.children ?? []) {
        const outcome = outcomes.get(target.key);
        if (!outcome || engine.isChildDone(target)) continue;
        target.status = outcome;
        target.error = reason;
        target.endedAt = nowIso();
      }
      if (outcomes.size) engine.noteEvent(current, "fanout_canceled", step.id, `${outcomes.size} child run(s) stopped: ${reason}`, nowIso());
    });
    if (pending) throw new Error("Child cancellation pending recovery");
  }

  // ---------------------------------------------------------------- replaced fan-out children

  /**
   * What a replacement of `replacedRunId` by a run of `playbookId` would touch, or the reason it is refused. `link` is the
   * item it belongs to; `done` is true when the replacement is already recorded (a repeated call).
   */
  private replacementTarget(replacedRunId: string, newRun: { id: string; playbookId: string | null } | null): { parent: Run; stepId: string; child: FanoutChildState; done: boolean } {
    const found = this.store.list().flatMap((parent) => { const hit = engine.findFanoutItem(parent, replacedRunId); return hit ? [{ parent, ...hit }] : []; })[0];
    if (!found) {
      const known = this.store.get(replacedRunId);
      if (!known) throw new UserError(`unknown run "${replacedRunId}"`);
      const owner = known.parent ? this.store.get(known.parent.runId) : undefined;
      if (!known.parent) throw new UserError(`run ${replacedRunId} is not a child of a fan-out step: only a run a fan-out step started can be replaced (start a new run on its own and leave this one)`);
      throw new UserError(`the fan-out step "${known.parent.stepId}" of run ${known.parent.runId} is no longer running${owner ? ` (${owner.steps[known.parent.stepId]?.status ?? "gone"})` : ""}: an ended fan-out is not reopened. Start the new run on its own`);
    }
    const step = engine.stepDef(found.parent, found.stepId);
    if (!found.current) {
      if (newRun && newRun.id === found.child.runId) return { parent: found.parent, stepId: found.stepId, child: found.child, done: true };
      throw new UserError(`run ${replacedRunId} was already replaced: item "${found.child.key}" now runs as ${found.child.runId}. Pass that run to replace it again`);
    }
    if (step.fanout?.admission) throw new UserError(`fan-out "${found.stepId}" enforces bounded admission. Use restart_run on its original child to preserve the admitted key and inputs.`);
    if (newRun) {
      if (newRun.id === replacedRunId) throw new UserError("a run cannot replace itself (restart_run reopens the same run: the item follows it by itself)");
      if (newRun.playbookId !== null && newRun.playbookId !== step.fanout!.playbook) throw new UserError(`the new run is of "${newRun.playbookId}", but item "${found.child.key}" runs "${step.fanout!.playbook}": a replacement is a run of the same playbook (its inputs may differ)`);
      const other = this.store.get(newRun.id)?.parent ?? [...this.reservations.values()].flat().find((reservation) => reservation.runId === newRun.id)?.parent;
      if (other && !(other.runId === found.parent.id && other.stepId === found.stepId && other.key === found.child.key)) throw new UserError(`run ${newRun.id} already belongs to fan-out item "${other.key}" of run ${other.runId}`);
    }
    return { parent: found.parent, stepId: found.stepId, child: found.child, done: false };
  }

  /** Checks, without changing anything, that a run of `playbookId` can replace `replacedRunId` (start_playbook replaces checks it before it starts a run). */
  checkReplacement(replacedRunId: string, playbookId: string): void {
    this.replacementTarget(replacedRunId, { id: "", playbookId });
  }

  /**
   * replace_child / start_playbook replaces: `newRunId` (a run, or one still being created) becomes the current run of the item
   * `replacedRunId` belongs to. The replaced run is canceled if still active; the item stays running under the new run, takes
   * no second slot, and the fan-out joins only when the last run of the chain ends. Idempotent.
   */
  async replaceChild(input: { runId: string; newRunId: string; reason: string | null; by: string | null; cancelBy: string | null }): Promise<{ parentRunId: string; stepId: string; key: string; previous: string[]; changed: boolean }> {
    const created = this.store.get(input.newRunId);
    const reservation = [...this.reservations.values()].flat().find((candidate) => candidate.runId === input.newRunId);
    const target = this.replacementTarget(input.runId, { id: input.newRunId, playbookId: created?.playbook.id ?? reservation?.playbook.id ?? null });
    const report = (changed: boolean) => {
      const item = engine.findFanoutItem(this.store.get(target.parent.id)!, input.newRunId) ?? engine.findFanoutItem(this.store.get(target.parent.id)!, input.runId);
      return { parentRunId: target.parent.id, stepId: target.stepId, key: target.child.key, previous: item?.child.previous.map((entry) => entry.runId) ?? [], changed };
    };
    if (target.done) return report(false);
    if (!created && !reservation) throw new UserError(`unknown run "${input.newRunId}": start it first (start_playbook), then name it here`);
    const old = this.store.get(input.runId);
    const wasActive = old !== undefined && !isTerminal(old.status);
    const link: NonNullable<Run["parent"]> = { runId: target.parent.id, stepId: target.stepId, key: target.child.key };
    const result = await this.store.mutate(target.parent.id, (current) => {
      const item = engine.findFanoutItem(current, input.runId);
      if (!item?.current) return null;
      // Linked before the old run is canceled: the item never shows as ended, so the scan cannot give its slot away or join without it.
      const state = old && isTerminal(old.status) ? (old.status as "completed" | "failed" | "canceled") : item.child.status === "completed" || item.child.status === "failed" ? item.child.status : "canceled";
      engine.replaceFanoutChild(current, item.stepId, item.child.key, { oldStatus: state, oldEndedAt: old && isTerminal(old.status) ? old.updatedAt : nowIso(), newRunId: input.newRunId, reason: input.reason ?? old?.failure ?? item.child.error, by: input.by, now: nowIso() });
      return { restarts: item.child.previous.length };
    });
    if (!result) throw new UserError(`the fan-out step of run ${target.parent.id} changed while replacing: try again`);
    if (created) {
      const inherited = this.inheritedPriority(link);
      await this.store.mutate(created.id, (current) => {
        current.parent = link;
        if (inherited.priorityOverride !== undefined && current.priorityOverride === null) Object.assign(current, inherited);
        if (this.inheritedExemptFlag(link).inheritChildExempt) current.inheritChildExempt = true;
        if (this.parentExempt(link) && !current.quotaExempt) {
          current.quotaExempt = true;
          engine.noteEvent(current, "quota_exempt", null, `quota: exempt (inherited from parent run ${link.runId})`, nowIso());
        }
      });
    }
    else if (reservation) reservation.parent = link;
    // The old main run may have ended while its replacement was linked. Never stop its after-tasks.
    const latest = this.store.get(input.runId);
    if (wasActive && latest && !isTerminal(latest.status) && !latest.history.some((entry) => entry.seq > old.seq && entry.type === "run_restarted")) {
      await this.cancelRun(input.runId, `replaced by run ${input.newRunId}${input.reason ? `: ${input.reason}` : ""}`, input.cancelBy).catch((error: unknown) => console.error(`[playbooks] could not cancel replaced child run ${input.runId}:`, errorText(error)));
    }
    await this.bus.emit("fanout.child_replaced", { runId: target.parent.id, stepId: target.stepId, key: link.key, replacedRunId: input.runId, newRunId: input.newRunId, reason: input.reason, restarts: result.restarts }, { runId: target.parent.id, source: "fanout" }).catch((error: unknown) => console.error("[playbooks] could not emit fanout.child_replaced:", errorText(error)));
    return report(true);
  }

  /**
   * add_fanout_item / the panel: one more item joins a running fan-out step. It is a `pending` child like any list or refill item:
   * the next tick starts it under `max_active`, and the pool planner sees its key in `pool.known` / `pending` / `active`.
   * `by` is the calling agent (it must manage the run), or null for a human in the panel.
   */
  async addFanoutItem(input: { runId: string; stepId: string; item: unknown; by: string | null }): Promise<{ key: string; status: string }> {
    const run = this.store.get(input.runId);
    if (!run) throw new UserError(`unknown run "${input.runId}"`);
    if (input.by !== null && run.managerAgentId !== input.by) throw new UserError(`only the manager of run ${run.id} (or a human, in the panel) adds an item to its fan-out: you do not manage it`);
    if (!isActive(run)) throw new UserError(`run ${run.id} has ended (${run.status})`);
    const added = await this.store.mutate(run.id, (current) => {
      try {
        return engine.addFanoutItem(current, input.stepId, input.item, nowIso(), input.by === null ? null : `agent ${input.by}`);
      } catch (error) {
        throw error instanceof engine.EngineError ? new UserError(error.message) : error;
      }
    });
    await this.bus.emit("fanout.item_added", { runId: run.id, stepId: input.stepId, key: added.key, by: input.by }, { runId: run.id, source: "fanout" }).catch((error: unknown) => console.error("[playbooks] could not emit fanout.item_added:", errorText(error)));
    // Do not wait for the next poll: a free slot starts the item now.
    void this.tick().catch((error: unknown) => console.error("[playbooks] tick after add_fanout_item failed:", errorText(error)));
    const child = this.store.get(run.id)?.steps[input.stepId]?.fanout?.children.find((candidate) => candidate.key === added.key);
    return { key: added.key, status: child?.status ?? "pending" };
  }

  // ---------------------------------------------------------------- hand-offs and singleton pipelines

  /** Starts the ready hand-off steps of every active, unpaused run: each hands a job to its singleton's pipeline. */
  private async startHandoffs(): Promise<void> {
    for (const run of this.store.list()) {
      if (!isActive(run) || isPaused(run) || isPipeline(run)) continue;
      // A restart may fall between saving the pipeline job and receiving its acknowledgement.
      for (const step of run.playbook.steps) {
        if (!step.handoffReceipt) continue;
        const state = run.steps[step.id];
        const attempt = state?.attempts.at(-1);
        if (state?.status !== "running" || !attempt || attempt.report) continue;
        await this.reconcileReceipt(run.id, step.id, attempt.agentId);
      }
      for (const stepId of engine.readyHandoffs(run)) {
        const attemptId = await this.store.mutate(run.id, (current) => {
          if (current.steps[stepId]!.status !== "ready" || isPaused(current)) return null;
          const id = handoffAttemptId(current.id, stepId, current.steps[stepId]!.attempts.length + 1);
          engine.startAttempt(current, stepId, { agentId: id, brief: "", now: nowIso(), readonlySnapshot: null });
          return id;
        });
        if (!attemptId) continue;
        this.armTimeout(this.store.get(run.id)!, stepId);
        const queued = await this.queueJob(run.id, stepId, attemptId).catch((error: unknown) => errorText(error));
        if (typeof queued === "string") await this.finishHandoff(run.id, stepId, attemptId, { outcome: "failure", summary: `could not hand off: ${queued}`, outputs: {} });
      }
    }
  }

  /** Puts the hand-off's job in its singleton's pipeline (created with its workspace if needed). */
  private async queueJob(runId: string, stepId: string, attemptId: string): Promise<true> {
    const run = this.store.get(runId)!;
    guardPlanning(run, stepId);
    const step = engine.stepDef(run, stepId);
    const loaded = await loadPlaybooks(run.workspaceDir, { projectId: run.projectId });
    const entry = lookup(loaded.entries, step.handoff ?? "");
    if (!entry?.playbook) throw new UserError(entry ? `playbook "${step.handoff}" is invalid: ${entry.errors[0] ?? ""}` : `no playbook "${step.handoff}" in ${run.workspaceDir}`);
    if (!entry.playbook.singleton) throw new UserError(`playbook "${entry.playbook.id}" is not a singleton`);
    const pipeline = await this.pipelineOf(entry.playbook, run.projectId, run.workspaceDir);
    const values = Object.fromEntries(
      Object.entries(engine.stepInputs(run, step)).flatMap(([name, value]) => (value.value === undefined ? [] : [[name, value.value]])),
    );
    // The pipeline's own copy of the playbook is the one that counts.
    const inputs = engine.resolveJobInputs(pipeline.playbook, values);
    if (!inputs.ok) throw new UserError(inputs.errors.join("; "));
    const job: Job = {
      id: `job_${shortId()}`,
      fromRunId: run.id,
      fromPlaybook: run.playbook.id,
      fromManagerAgentId: run.managerAgentId || null,
      fromStepId: stepId,
      attempt: run.steps[stepId]!.attempts.length,
      label: `${run.playbook.title} · ${run.id}`,
      inputs: inputs.inputs,
      status: "open",
      outcome: null,
      summary: null,
      outputs: {},
      createdAt: nowIso(),
      endedAt: null,
      passed: [],
      waiting: [],
      batches: [],
      failedRides: {},
      // A hand-off gives the job away: the pipeline owns it (ADR 2026-11-12-handoff-gives-the-task-away). Only jobs of older runs are not detached.
      detached: true,
      requeued: null,
      requeues: {},
      followUps: [],
      reopens: [],
    };
    let committed = false;
    try {
      if (!step.handoffReceipt) {
        await this.store.mutate(pipeline.id, current => engine.addJob(current, job, nowIso()));
        this.tickAgain = true;
      }
      // For a receipt, serialize cancellation and timeout against admission. Acquire the source
      // first, then the pipeline, and release both before advancing either run.
      const received = await this.store.mutate(runId, async current => {
        const state = current.steps[stepId];
        const attempt = state?.attempts.at(-1);
        if (state?.status !== "running" || attempt?.agentId !== attemptId || attempt.report) return false;
        this.clearTimeout(attemptId);
        if (step.handoffReceipt) {
          guardPlanning(current, stepId);
          const timeout = attemptTimeoutMs(step, attempt);
          const deadline = timeout ? Date.parse(attempt.reopenedAt ?? attempt.startedAt) + timeout + attemptWaitedMs(attempt) : Infinity;
          if (isPaused(current) || isTerminal(current.status) || current.archivedAt)
            return engine.receiveJobResult(current, stepId, attemptId, { outcome: "failure", summary: "Source stopped before admission. No job submitted.", outputs: {} }, nowIso(), true);
          job.fromManagerAgentId = current.managerAgentId || null;
          committed = await this.store.mutate(pipeline.id, target => {
            this.launchShutdown.signal.throwIfAborted();
            if (Date.now() >= deadline) return false;
            engine.addJob(target, job, nowIso());
            return true;
          }, { requirePersistence: true });
          if (!committed)
            return engine.receiveJobResult(current, stepId, attemptId, { outcome: "failure", summary: "Handoff timed out before admission. No job submitted.", outputs: {} }, nowIso(), true);
          this.tickAgain = true;
        }
        return this.acknowledgeJob(current, stepId, attemptId, pipeline, job);
      }, { requirePersistence: !!step.handoffReceipt });
      if (received) await this.settleScripts(runId);
    } catch (error) {
      if (!committed) throw error;
      // The job is already durable. Leave the attempt for reconciliation on the next tick.
      console.error(`[playbooks] receipt for saved job ${job.id} interrupted:`, errorText(error));
    }
    return true;
  }

  private async reconcileReceipt(runId: string, stepId: string, attemptId: string): Promise<void> {
    this.clearTimeout(attemptId);
    const received = await this.store.mutate(runId, current => {
      const state = current.steps[stepId]!;
      const attempt = state.attempts.at(-1);
      if (state.status !== "running" || attempt?.agentId !== attemptId || attempt.report) return false;
      const step = engine.stepDef(current, stepId);
      const matches = this.store.list().filter(p => isPipeline(p) && p.projectId === current.projectId && p.playbook.id === step.handoff)
        .flatMap(pipeline => pipeline.jobs.filter(j => j.detached && j.fromRunId === current.id && j.fromStepId === stepId && j.attempt === attempt.n)
          .map(job => ({ pipeline, job })));
      const saved = matches[0];
      if (matches.length === 1 && saved) return this.acknowledgeJob(current, stepId, attemptId, saved.pipeline, saved.job);
      return engine.receiveJobResult(current, stepId, attemptId, { outcome: "failure", outputs: {},
        summary: "Interrupted handoff without a unique saved job. Reconcile the pipeline before resubmitting." }, nowIso(), true);
    });
    if (received) await this.settleScripts(runId);
  }

  private acknowledgeJob(current: Run, stepId: string, attemptId: string, pipeline: Run, job: Job): boolean {
    const attempt = current.steps[stepId]!.attempts.at(-1)!;
    const step = engine.stepDef(current, stepId);
    attempt.job = { runId: pipeline.id, jobId: job.id };
    attempt.lastMessage = `Handed off to "${pipeline.playbook.title}" (${job.id}).`;
    return engine.receiveJobResult(current, stepId, attemptId, {
      outcome: step.outcomes[0]!,
      summary: `Handed off to "${pipeline.playbook.title}" (${job.id}, pipeline ${pipeline.id}); this run does not wait for it.`,
      outputs: step.handoffReceipt ? { pipeline_id: pipeline.id, job_id: job.id } : {},
    }, nowIso());
  }

  /** The active pipeline of a singleton in the project; created with its workspace when there is none. */
  private async pipelineOf(playbook: Playbook, projectId: string, sourceDir: string, owner?: string): Promise<Run> {
    const active = () => this.store.list().find((run) => isPipeline(run) && !isTerminal(run.status) && run.projectId === projectId && run.playbook.id === playbook.id);
    const existing = active();
    if (existing && !existing.archivedAt) return existing;
    const prior = this.store.list().find(run => isPipeline(run) && run.projectId === projectId && run.playbook.id === playbook.id);
    if (prior) throw new UserError(`Pipeline ${prior.id} is inactive. Inspect it with get_run. It will not be recreated.`);
    const key = `${projectId}|${playbook.id}`;
    // Two hand-offs at once must not create two pipelines.
    let creating = this.creatingPipelines.get(key);
    if (!creating) {
      creating = this.createPipeline(playbook, projectId, sourceDir, owner).finally(() => this.creatingPipelines.delete(key));
      this.creatingPipelines.set(key, creating);
    }
    return creating;
  }

  /** Creates the singleton's shared workspace from its branch, and its pipeline run there. */
  private async createPipeline(playbook: Playbook, projectId: string, sourceDir: string, owner?: string): Promise<Run> {
    const base = playbook.singleton?.branch ?? (await defaultBranch(sourceDir)) ?? undefined;
    if (base) assertBranchName(base, "singleton.branch");
    // Branch off origin's copy: the source checkout's local branch may be far behind.
    const ref = base ? await freshRef(sourceDir, base) : undefined;
    const id = shortId();
    const branch = worktreeBranch(playbook.id, id);
    const created = await this.createWorkspace({
      title: playbook.title,
      ...workspaceMetadata(playbook),
      source: { kind: "worktree", cwd: sourceDir, action: "branch-off", branchName: branch, ...(ref ? { refName: ref } : {}) },
    });
    const workspace = await this.lookupWorkspace(created.id);
    const workspaceDir = workspace?.workspaceDirectory ?? sourceDir;
    const entry = lookup((await loadPlaybooks(workspaceDir, { projectId })).entries, playbook.id);
    if (!entry?.playbook?.singleton) {
      // Nothing will run there: do not leave an empty workspace behind.
      await this.archiveWorkspace(created.id).catch((error) => console.error(`[playbooks] could not archive workspace ${created.id}:`, errorText(error)));
      throw new UserError(entry ? `playbook "${playbook.id}" is not a valid singleton on ${ref ?? "its branch"}: ${entry.errors[0] ?? ""}` : `no playbook "${playbook.id}" on ${ref ?? "its branch"}`);
    }
    const run = engine.newPipelineRun({ id: `run_${id}`, playbook: entry.playbook, workspaceId: created.id, workspaceDir, projectId, branch, now: nowIso() });
    if (owner) run.managerAgentId = run.callerManagerId = owner;
    await this.store.create(run);
    return run;
  }

  /** Start (panel) or start_playbook on a singleton: its pipeline, created with its workspace if needed. */
  private async startPipeline(sourceDir: string, projectId: string, playbook: Playbook, launch?: BackgroundLaunch): Promise<Run> {
    const mode = launch?.managerMode ?? playbook.managerMode;
    if (mode === "none") throw new UserError("A singleton cannot use managerMode none.");
    const owner = mode === "caller" ? launch?.callerId : undefined;
    if (launch?.takeOver && !owner) throw new UserError("takeOver requires caller mode.");
    if (launch?.expectedManagerId && !this.store.list().some(run => isPipeline(run) && run.projectId === projectId && run.playbook.id === playbook.id)) {
      throw new UserError("No pipeline matches expectedManagerId.");
    }
    const run = await this.pipelineOf(playbook, projectId, sourceDir, owner);
    if (owner) return this.transferManager(run.id, owner, launch?.takeOver === true, launch?.expectedManagerId, false);
    await this.tick();
    return this.store.get(run.id)!;
  }

  /** The batches (runs) of a pipeline, newest first. */
  private batchesOf(pipelineId: string): Run[] {
    return this.store.list().filter((run) => run.batch?.pipelineId === pipelineId);
  }

  /** Each free stage of each active pipeline takes its next batch from its waiting list. */
  private async startBatches(): Promise<void> {
    for (const pipeline of this.store.list()) {
      if (!isPipeline(pipeline) || isTerminal(pipeline.status) || isPaused(pipeline)) continue;
      const busy = new Set(this.batchesOf(pipeline.id).filter((batch) => !isTerminal(batch.status)).map((batch) => batch.batch!.stage));
      const due = (pipeline.playbook.singleton?.stages ?? []).filter((stage) => !busy.has(stage.id) && engine.nextBatchJobs(pipeline, stage.id).length > 0);
      if (due.length === 0) continue;
      // Between batches, the workspace follows its branch: a merged change applies from the next batch.
      if (busy.size === 0) await this.refreshPipeline(pipeline.id);
      for (const stage of due) {
        await this.managerOperation(pipeline.id, () => this.startBatch(pipeline.id, stage.id)).catch((error: unknown) => console.error(`[playbooks] batch of "${stage.id}" in ${pipeline.id} could not start:`, errorText(error)));
      }
    }
  }

  /** Fast-forwards an idle pipeline's workspace and reads its playbook again; jobs at a stage that is gone fail. */
  private async refreshPipeline(pipelineId: string): Promise<void> {
    const pipeline = this.store.get(pipelineId)!;
    const ref = pipeline.playbook.singleton?.branch ?? (await defaultBranch(pipeline.workspaceDir));
    if (ref) await fastForward(pipeline.workspaceDir, ref);
    const entry = lookup((await loadPlaybooks(pipeline.workspaceDir, { projectId: pipeline.projectId })).entries, pipeline.playbook.id);
    if (!entry?.playbook?.singleton) return;
    const playbook = entry.playbook;
    const ended = await this.store.mutate(pipelineId, (current) => {
      current.playbook = playbook;
      const stages = new Set(playbook.singleton!.stages.map((stage) => stage.id));
      const lost = current.jobs.filter((job) => job.status === "open" && job.waiting.some((place) => !stages.has(place.stage))).map((job) => job.id);
      return engine.failJobs(current, lost, "its stage was removed from the playbook", nowIso());
    });
    for (const job of ended) await this.deliverJob(job, { outcome: "failure", summary: job.summary ?? "stage removed", outputs: {} });
  }

  /** Only unowned pipelines need a fresh agent for each stage batch. */
  private async startBatch(pipelineId: string, stageId: string): Promise<void> {
    const pipeline = this.store.get(pipelineId)!;
    if (isPaused(pipeline) || pipeline.archivedAt || isTerminal(pipeline.status)) return;
    const jobs = engine.nextBatchJobs(pipeline, stageId);
    if (jobs.length === 0) return;
    const playbook = engine.stagePlaybook(pipeline.playbook, stageId);
    const inherited = pipeline.managerAgentId && !(await this.orphaned(pipeline)) ? pipeline.managerAgentId : null;
    const manager = inherited ? this.api().agents.ref(inherited) : await this.api().workspaces.ref(pipeline.workspaceId).agents.create({
      config: this.managerConfig(playbook, await this.managerSkips(playbook, engine.activeExhausted(pipeline))),
      title: `Playbook Manager · ${playbook.title}`,
      labels: { [MANAGER_LABEL]: "true" },
    });
    const previous = this.batchesOf(pipelineId).find((batch) => batch.batch!.stage === stageId);
    const batch = engine.newBatchRun({ id: `run_${shortId()}`, pipeline, stage: stageId, jobs, managerAgentId: inherited ?? manager.id, now: nowIso() });
    if (inherited) {
      batch.callerManagerId = inherited;
      batch.managerRecoveryPrompt = singletonKickoff(batch, engine.readySteps(batch));
    }
    await this.store.create(batch);
    await this.store.mutate(pipelineId, (current) => engine.joinBatch(current, stageId, batch.id, jobs.map((job) => job.id), nowIso()));
    // The stage's previous batch manager is done: one manager per stage in the workspace.
    if (previous && previous.callerManagerId !== previous.managerAgentId && previous.managerAgentId !== batch.managerAgentId) await this.retireManager(previous.managerAgentId, previous.id);
    for (const job of jobs) await this.noteHandoff(job, `On the "${stageId}" batch (${batch.id}) of "${pipeline.playbook.title}", with ${jobs.length} job(s).`);
    const started = this.store.get(batch.id)!;
    if (inherited) await this.deliver(batch.id);
    else {
      await manager.send(singletonKickoff(started, engine.readySteps(started)));
      this.busyManagers.add(manager.id);
    }
    this.tickAgain = true;
  }

  /**
   * Archives a previous batch's manager, after its current turn: it is often still in the
   * complete_step call that ended its batch, and archiving it there fails that call.
   */
  private async retireManager(agentId: string, batchRunId?: string): Promise<void> {
    // The batch manager tracks outstanding detached jobs even when another manager owns the follow-up. It stays
    // until each has one recorded (or it was reminded FOLLOW_UP_REMINDERS times; see chaseFollowUps).
    if (batchRunId && this.followUpsPending(batchRunId).length > 0 && (this.followUpReminders.get(batchRunId) ?? 0) < FOLLOW_UP_REMINDERS) {
      this.heldManagers.set(agentId, batchRunId);
      return;
    }
    this.heldManagers.delete(agentId);
    if (this.runsOfManager(agentId).some(isActive)) return;
    this.retiredManagers.add(agentId);
    if (!this.busyManagers.has(agentId)) await this.archiveStepAgent(agentId);
  }

  /** The detached jobs this batch settled with an outcome that still have no follow-up recorded. */
  private followUpsPending(batchRunId: string): Job[] {
    const batch = this.store.get(batchRunId);
    const pipeline = batch?.batch ? this.store.get(batch.batch.pipelineId) : undefined;
    return batch && pipeline ? pipeline.jobs.filter((job) =>
      batch.jobs.some((copy) => copy.id === job.id) && this.followUpPending(pipeline, job)) : [];
  }

  /**
   * A batch that ended with detached jobs settled with an outcome and no follow-up (ADR 2026-11-12-pending-follow-ups): its manager
   * is reminded (up to FOLLOW_UP_REMINDERS times, each time it is idle) and, if its retirement was held, retired once
   * every job has a follow-up or the reminders ran out. The batch's jobs stay visible as "hand-off pending".
   */
  private async chaseFollowUps(): Promise<void> {
    for (const batch of this.store.list()) {
      if (!batch.batch || !isTerminal(batch.status)) continue;
      const held = this.heldManagers.get(batch.managerAgentId) === batch.id;
      const pending = this.followUpsPending(batch.id);
      const sent = this.followUpReminders.get(batch.id) ?? 0;
      if (pending.length === 0 || sent >= FOLLOW_UP_REMINDERS || batch.status === "canceled") {
        if (held) await this.retireManager(batch.managerAgentId);
        continue;
      }
      if (!batch.managerAgentId || this.busyManagers.has(batch.managerAgentId) || this.retiredManagers.has(batch.managerAgentId) || batch.inbox.length > 0) continue;
      const manager = await this.api().agents.ref(batch.managerAgentId).refresh().catch(() => null);
      if (!manager || manager.agent.archivedAt) {
        this.followUpReminders.set(batch.id, FOLLOW_UP_REMINDERS);
        continue;
      }
      this.followUpReminders.set(batch.id, sent + 1);
      const lines = pending.map((job) => `- ${job.id} (${job.label}): ${job.outcome}${job.summary ? `, ${job.summary.slice(0, 200)}` : ""}`);
      await this.enqueue(batch.id, [
        `Batch ${batch.id} ended with ${pending.length} detached job(s) awaiting a recorded follow-up (reminder ${sent + 1}/${FOLLOW_UP_REMINDERS}). Confirm who owns each follow-up under your playbook's instructions.\n${lines.join("\n")}\nCheck get_run on the pipeline for each job's followUpLaunches. Recover an existing launch using its original workspace and inputs. Only the assigned owner should start new work with start_playbook (newWorkspace: true, forJob: "<jobId>"). Relay the job ID to that owner and keep the follow-up pending until confirmed. When no work remains, document why with record_followup ({ runId: "${batch.id}", jobId, note: "why" }).`,
      ]);
      await this.deliver(batch.id);
    }
  }

  /** Finds the pipeline that owns a job, by id. */
  private pipelineOfJob(jobId: string): Run {
    const pipeline = this.store.list().find((run) => isPipeline(run) && run.jobs.some((job) => job.id === jobId));
    if (!pipeline) throw new UserError(`no pipeline has a job "${jobId}" (get_run on a batch lists its jobs)`);
    return pipeline;
  }

  jobOrigin(job: Job) {
    const source = this.store.get(job.fromRunId);
    return {
      fromRunId: job.fromRunId, fromStepId: job.fromStepId,
      fromPlaybook: job.fromPlaybook ?? source?.playbook.id ?? null,
      fromManagerAgentId: job.fromManagerAgentId === undefined ? source?.managerAgentId || null : job.fromManagerAgentId,
    };
  }

  async notifyOrigin(sender: string, jobId: string, message: string) {
    const pipeline = this.pipelineOfJob(jobId);
    const job = pipeline.jobs.find(j => j.id === jobId)!;
    const responsible = this.batchesOf(pipeline.id).some(batch => batch.managerAgentId === sender &&
      !batch.archivedAt && batch.jobs.some(j => j.id === jobId) && (isActive(batch) || this.followUpsPending(batch.id).some(j => j.id === jobId)));
    if (!sender || (pipeline.managerAgentId !== sender && !responsible)) throw new UserError("Only the pipeline or responsible batch manager can notify the origin.");
    const origin = this.jobOrigin(job);
    const receipt = { pipelineRunId: pipeline.id, jobId, ...origin };
    const id = origin.fromManagerAgentId;
    if (!id) return { ...receipt, status: "unavailable" };
    const target = this.api().agents.ref(id);
    try {
      const current = await target.refresh();
      if (!current) return { ...receipt, status: "unavailable" };
      if (current.agent.archivedAt) return { ...receipt, status: "archived" };
      await target.send(`[playbooks] Pipeline ${pipeline.id} · job ${jobId} · source ${job.fromRunId}/${job.fromStepId} · update from ${sender} (informational only): ${message}`);
      return { ...receipt, status: "delivered" };
    } catch { return { ...receipt, status: "unavailable" }; }
  }

  followUpPending(run: Run, job: Job): boolean {
    const pipeline = run.batch ? this.store.get(run.batch.pipelineId) : run;
    return Boolean(pipeline && engine.needsFollowUp(pipeline, job, (id) => this.followUpRunSaved(id)));
  }

  private followUpRunSaved(runId: string): boolean {
    const run = this.store.get(runId);
    return Boolean(run && run.failure !== ISOLATION_BASELINE_ERROR);
  }

  private async confirmFollowUp(run: Run, followUp: FollowUpLaunch): Promise<void> {
    if (!this.followUpRunSaved(run.id)) return;
    const pipeline = this.pipelineOfJob(followUp.jobId);
    const job = pipeline.jobs.find(({ id }) => id === followUp.jobId)!;
    if (job.endedAt !== followUp.endedAt || job.reopens.length !== followUp.reopenCount ||
        job.followUps.some(({ runId }) => runId === run.id) || !this.followUpPending(pipeline, job)) return;
    await this.recordFollowUp(job.id, { runId: run.id, note: null, by: followUp.by }, pipeline.id, followUp);
  }

  private async confirmSavedFollowUps(): Promise<void> {
    for (const { runId, followUp } of this.launchJobs.values()) {
      const run = followUp && this.store.get(runId);
      if (run) await this.confirmFollowUp(run, followUp).catch((error: unknown) =>
        console.error(`[playbooks] could not reconcile follow-up ${runId}:`, errorText(error)));
    }
  }

  /** Serializes launches for one settlement and keeps the original durable launch available for recovery. */
  async startJobFollowUp<T>(jobId: string, by: string, start: (followUp: FollowUpLaunch) => Promise<T>): Promise<T> {
    return this.changeLaunchJob(jobId, async () => {
      await this.loadLaunchJobs();
      const pipeline = this.pipelineOfJob(jobId);
      const job = pipeline.jobs.find(({ id }) => id === jobId)!;
      if (!this.followUpPending(pipeline, job)) {
        const saved = job.followUps.flatMap(({ runId }) => runId ? [this.store.get(runId)] : []);
        const failed = saved.find((run) => run?.archivedAt && run.status === "failed");
        if (failed && saved.length === 1 && job.followUps.length === 1) {
          throw new UserError(`Job ${jobId} already has archived failed follow-up ${failed.id} in workspace ${failed.workspaceId}. Check get_run for successors and receipts, then list_runs with all:true and archived:true for restartableFrom. Use restart_run on the first unfinished step with a fresh workspaceId if needed. Do not start a duplicate.`);
        }
        throw new UserError(`Job ${jobId} has no pending follow-up.`);
      }
      const prior = [...this.launchJobs.values()].find(({ followUp }) =>
        followUp?.jobId === jobId && followUp.endedAt === job.endedAt && followUp.reopenCount === job.reopens.length);
      const legacy = job.followUps.find(({ runId }) => runId && !this.followUpRunSaved(runId));
      if (prior || legacy) {
        const runId = prior?.runId ?? legacy!.runId;
        throw new UserError(`Job ${jobId} already has follow-up launch ${runId}. Check get_run and recover the original launch before starting another.`);
      }
      return start({ jobId, by, endedAt: job.endedAt, reopenCount: job.reopens.length });
    });
  }

  async followUpLaunchStates(job: Job) {
    await this.loadLaunchJobs();
    const ids = new Set(job.followUps.flatMap(({ runId }) => runId ? [runId] : []));
    for (const { runId, followUp } of this.launchJobs.values()) {
      if (followUp?.jobId === job.id && followUp.endedAt === job.endedAt && followUp.reopenCount === job.reopens.length) ids.add(runId);
    }
    return Promise.all([...ids].map(async (runId) => {
      const saved = this.store.get(runId);
      if (saved) return { runId, workspaceId: saved.workspaceId, status: saved.status, ...(saved.archivedAt ? { archived: true } : {}), ...(saved.failure ? { error: saved.failure } : {}) };
      const job = await this.pendingLaunch(runId);
      if (job) return job;
      const reservation = [...this.reservations.entries()].find(([, entries]) => entries.some((entry) => entry.runId === runId));
      if (reservation) return { runId, workspaceId: reservation[0], status: "starting" };
      const workspace = await this.workspaces.all().then((items) => items.find(({ metadata }) =>
        kickoffMetadata(metadata)?.runId === runId)).catch(() => undefined);
      return { runId, workspaceId: workspace?.id ?? null, status: "unconfirmed",
        error: "No saved run or launch job. Check the original workspace and manager receipt before retrying." };
    }));
  }

  /** record_followup / start_playbook forJob: what was done for a detached job that ended with an outcome. */
  async recordFollowUp(jobId: string, input: { runId: string | null; note: string | null; by: string | null }, scope?: string, followUp?: FollowUpLaunch): Promise<{ pipeline: Run; job: Job }> {
    const pipeline = this.pipelineOfJob(jobId);
    if (scope) {
      const given = this.store.get(scope);
      if (!given) throw new UserError(`unknown run "${scope}"`);
      if ((given.batch ? given.batch.pipelineId : given.id) !== pipeline.id) throw new UserError(`job ${jobId} belongs to pipeline ${pipeline.id}, not to run ${scope}`);
    }
    try {
      if (input.runId && !this.followUpRunSaved(input.runId)) throw new UserError(`Follow-up run ${input.runId} has no saved start. Check its launch with get_run.`);
      const job = await this.store.mutate(pipeline.id, (current) => {
        const job = current.jobs.find(({ id }) => id === jobId)!;
        if (input.runId && job.followUps.some(({ runId }) => runId === input.runId)) return job;
        if (followUp && (job.endedAt !== followUp.endedAt || job.reopens.length !== followUp.reopenCount || !this.followUpPending(current, job))) return job;
        return engine.recordFollowUp(current, jobId, { ...input, now: nowIso() });
      });
      for (const batch of this.store.list().filter((candidate) => candidate.batch?.pipelineId === pipeline.id && candidate.jobs.some((copy) => copy.id === jobId))) {
        await this.store.mutate(batch.id, (current) => engine.mirrorJob(current, job));
      }
      await this.chaseFollowUps();
      return { pipeline: this.store.get(pipeline.id)!, job };
    } catch (error) {
      if (error instanceof engine.EngineError) throw new UserError(error.message);
      throw error;
    }
  }

  /**
   * Tells the runs whose jobs ride a batch when it waits for a human (a gate or an ask), and
   * again when that is decided (or the batch ends first): their managers pass it on where they
   * report. The decision stays with the batch, in the Playbooks panel.
   */
  private async noticeBatchGates(): Promise<void> {
    for (const batch of this.store.list()) {
      if (!batch.batch) continue;
      const pipeline = this.store.get(batch.batch.pipelineId);
      if (!pipeline) continue;
      const jobs = pipeline.jobs.filter((job) => job.batches.some((ride) => ride.runId === batch.id));
      const where = `the "${batch.batch.stage}" batch (${batch.id}) of "${pipeline.playbook.title}"`;
      for (const gate of batch.gates) {
        const key = `${batch.id}/${gate.id}`;
        // A gate its role decides is announced only if the role leaves it to a human.
        const pending = waitsForHuman(gate) && !isTerminal(batch.status);
        if (pending === this.batchGates.has(key)) continue;
        let text: string;
        if (pending) {
          this.batchGates.add(key);
          const others = jobs.length > 1 ? ` (and ${jobs.length - 1} other job(s))` : "";
          text = `${where}, which carries your job${others}, waits for a human at ${gate.kind === "ask" ? "the ask of" : "gate"} ${gate.stepId}: ${gate.message} It is decided in the Playbooks panel (the "${pipeline.playbook.title}" card), not with resume: pass it on where you report. You are told when it is decided.`;
        } else {
          this.batchGates.delete(key);
          const comment = gate.comment ? `: "${gate.comment}"` : "";
          text = gate.status === "pending" ? `${gate.stepId} of ${where} no longer waits: the batch ${batch.status}.` : `${gate.stepId} of ${where} was decided: ${gate.status} by ${gate.decidedBy ?? "a human"}${comment}.`;
        }
        if (pending && pipeline.managerAgentId) {
          await this.enqueue(pipeline.id, [`Batch ${batch.id} · jobs ${jobs.map(job => job.id).join(", ")} · gate ${gate.id} needs human review in the Playbooks panel. ${gate.message}`]);
          await this.deliver(pipeline.id);
        }
        for (const runId of new Set(jobs.filter((job) => !job.detached).map((job) => job.fromRunId))) {
          const from = this.store.get(runId);
          if (!from || isTerminal(from.status)) continue;
          await this.enqueue(runId, [text]);
          await this.deliver(runId);
        }
        for (const job of jobs.filter((candidate) => candidate.status === "open")) await this.noteHandoff(job, pending ? `Waiting for a human at ${gate.stepId} of ${where} (Playbooks panel).` : `On ${where}.`);
      }
    }
  }

  /** Shows on the handing-off step where its job is. */
  private async noteHandoff(job: Job, text: string): Promise<void> {
    if (job.detached || !this.store.get(job.fromRunId)) return;
    const attemptId = handoffAttemptId(job.fromRunId, job.fromStepId, job.attempt);
    await this.store.mutate(job.fromRunId, (from) => {
      const attempt = from.steps[job.fromStepId]?.attempts.at(-1);
      if (attempt?.agentId === attemptId && from.steps[job.fromStepId]!.status === "running") attempt.lastMessage = text;
    });
  }

  /**
   * Batches that ended move their jobs on (next stages, out of the pipeline, back to the waiting
   * list, or failed); a pipeline that ended fails its open jobs and cancels its batches. The
   * hand-offs of jobs that ended are told.
   */
  private async endBatches(): Promise<void> {
    for (const batch of this.store.list()) {
      if (!batch.batch || !isTerminal(batch.status)) continue;
      const pipeline = this.store.get(batch.batch.pipelineId);
      if (!pipeline || !pipeline.jobs.some((job) => job.batches.some((ride) => ride.runId === batch.id))) continue;
      const ended = await this.store.mutate(pipeline.id, (current) => engine.batchEnded(current, batch, nowIso()));
      for (const job of ended) {
        // A job that passed every stage yet failed (missing outputs) shipped: its hand-off is never retried.
        const shipped = job.status === "failed" && engine.stagesOf(pipeline).every((stage) => job.passed.includes(stage.id));
        await this.deliverJob(job, job.status === "settled" ? { outcome: job.outcome!, summary: job.summary ?? "", outputs: job.outputs } : { outcome: "failure", summary: job.summary ?? "", outputs: {} }, shipped);
      }
      for (const job of this.store.get(pipeline.id)!.jobs.filter((candidate) => candidate.status === "open")) {
        const next = job.waiting.map((place) => `"${place.stage}"`).join(", ");
        if (next) await this.noteHandoff(job, `Waiting at ${next} of "${pipeline.playbook.title}".`);
      }
      this.tickAgain = true;
    }
    for (const pipeline of this.store.list()) {
      if (!isPipeline(pipeline) || !isTerminal(pipeline.status)) continue;
      for (const batch of this.batchesOf(pipeline.id).filter((candidate) => !isTerminal(candidate.status))) {
        await this.cancelRun(batch.id, `its pipeline ${pipeline.id} is ${pipeline.status}`, null).catch(() => undefined);
      }
      if (!pipeline.jobs.some((job) => job.status === "open")) continue;
      const ended = await this.store.mutate(pipeline.id, (current) => engine.failOpenJobs(current, `pipeline ${current.id} ${current.status}${current.failure ? `: ${current.failure}` : ""}`, nowIso()));
      for (const job of ended) await this.deliverJob(job, { outcome: "failure", summary: job.summary ?? "", outputs: {} });
    }
  }

  /** A job's result reaches the step that handed it off (which completes now, or on resume when its run is paused). */
  private async deliverJob(job: Job, result: { outcome: string; summary: string; outputs: Record<string, unknown> }, noRetry = false): Promise<void> {
    // A detached job's result stays on the pipeline: its run moved on long ago.
    if (job.detached || !this.store.get(job.fromRunId)) return;
    await this.finishHandoff(job.fromRunId, job.fromStepId, handoffAttemptId(job.fromRunId, job.fromStepId, job.attempt), result, noRetry);
  }

  private async finishHandoff(runId: string, stepId: string, attemptId: string, result: { outcome: string; summary: string; outputs: Record<string, unknown> }, noRetry = false): Promise<void> {
    this.clearTimeout(attemptId);
    const received = await this.store.mutate(runId, (current) => engine.receiveJobResult(current, stepId, attemptId, result, nowIso(), noRetry));
    if (received) await this.settleScripts(runId);
  }

  /** A hand-off step was canceled, reset or timed out: its job leaves the pipeline, and the batches carrying it are told. */
  private async withdrawHandoff(fromRunId: string, attemptId: string, reason: string): Promise<void> {
    this.clearTimeout(attemptId);
    const from = this.store.get(fromRunId);
    const attempt = from && Object.values(from.steps).flatMap((state) => state.attempts).find((candidate) => candidate.agentId === attemptId);
    if (!attempt?.job || !this.store.get(attempt.job.runId)) return;
    // A detached job belongs to the pipeline: nothing its run does withdraws it.
    if (this.store.get(attempt.job.runId)!.jobs.find((job) => job.id === attempt.job!.jobId)?.detached) return;
    const withdrawn = await this.store.mutate(attempt.job.runId, (current) => engine.withdrawJob(current, attempt.job!.jobId, reason, nowIso()));
    if (!withdrawn) return;
    for (const batchId of withdrawn.batches) {
      const batch = this.store.get(batchId);
      if (!batch) continue;
      await this.store.mutate(batchId, (current) => engine.mirrorJob(current, withdrawn.job));
      if (isTerminal(batch.status)) continue;
      await this.enqueue(batchId, [`Job ${withdrawn.job.id} (from ${withdrawn.job.label}) was withdrawn: ${reason}. Leave it out of the rest of the batch; it no longer needs settle_job.`]);
      await this.deliver(batchId);
    }
  }

  /**
   * requeue_job: a failed or non-success settled, detached job of a pipeline waits again at its stages, with the same id. `runId` is the pipeline,
   * or one of its batches. Idempotent: an open job is left as it is. Any agent may call it (like cancel_run).
   */
  async requeueJob(runId: string, jobId: string, reason: string, fromOutcome: string | null = null): Promise<{ pipeline: Run; job: Job; changed: boolean }> {
    const given = this.store.get(runId);
    if (!given) throw new UserError(`unknown run "${runId}"`);
    const pipeline = given.batch ? this.store.get(given.batch.pipelineId) : given;
    if (!pipeline) throw new UserError(`the pipeline of batch ${given.id} no longer exists`);
    if (!isPipeline(pipeline)) throw new UserError(`run ${pipeline.id} is not a singleton pipeline: it carries no jobs`);
    try {
      const result = await this.store.mutate(pipeline.id, (current) => engine.reopenJob(current, jobId, reason, nowIso(), fromOutcome));
      if (result.changed) await this.tick();
      return { pipeline: this.store.get(pipeline.id)!, ...result };
    } catch (error) {
      if (error instanceof engine.EngineError) throw new UserError(error.message);
      throw error;
    }
  }

  /** A batch's manager settles one of its jobs: sets its outputs, or ends it (its hand-off is told at once). */
  async settleJob(managerId: string, runId: string, jobId: string, input: { outcome?: string | undefined; summary: string; outputs: Record<string, unknown>; blocker?: string | undefined }): Promise<Run> {
    const batch = this.ownedRun(managerId, runId);
    if (!batch.batch) throw new UserError(`run ${batch.id} is not a batch of a singleton pipeline: it carries no job`);
    if (isTerminal(batch.status)) throw new UserError(`batch ${batch.id} is ${batch.status}`);
    const pipelineId = batch.batch.pipelineId;
    if (!this.store.get(pipelineId)) throw new UserError(`the pipeline of batch ${batch.id} no longer exists`);
    const settled = await this.managerOperation(runId, () => {
      this.ownedRun(managerId, runId);
      return this.store.mutate(pipelineId, (current) => engine.settleJob(current, batch.id, jobId, { ...input, now: nowIso() }));
    });
    await this.store.mutate(batch.id, (current) => engine.mirrorJob(current, settled.job));
    if (settled.ended) await this.deliverJob(settled.job, settled.job.status === "settled" ? { outcome: settled.job.outcome!, summary: settled.job.summary ?? "", outputs: settled.job.outputs } : { outcome: "failure", summary: settled.job.summary ?? "", outputs: {} });
    return this.store.get(batch.id)!;
  }

  /**
   * Checks a batch step's `settle` output before the step completes: every entry must apply to
   * the pipeline as it is (tried on a copy). Returns the entries; throws with what is wrong.
   */
  private checkSettle(batch: Run, step: Step, value: unknown): { results: engine.JobResult[]; pipeline: Run | null } {
    if (!batch.batch || !step.settle) return { results: [], pipeline: null };
    const pipeline = this.store.get(batch.batch.pipelineId);
    if (!pipeline) throw new UserError(`the pipeline of batch ${batch.id} no longer exists`);
    const where = `settle.output "${step.settle.output}" of "${step.id}"`;
    try {
      const results = engine.parseJobResults(typeof value === "string" ? value : value === undefined || value === null ? "" : String(value));
      const copy = structuredClone(pipeline);
      for (const result of results) {
        if (result.outcome === undefined && Object.keys(result.outputs).length === 0) continue;
        engine.settleJob(copy, batch.id, result.jobId, { ...result, now: nowIso() });
      }
      return { results, pipeline: copy };
    } catch (error) {
      throw new UserError(`${where}: ${errorText(error)}. Fix the entries (one per job id: \`{ outputs: {...}, outcome?, reason? }\`) and complete the step again.`);
    }
  }

  /**
   * A batch step with `settle` completed: the plugin settles its jobs from that output, as
   * settle_job would (outputs set, or the job ended and its hand-off told). Returns problems.
   */
  private async applySettle(batchId: string, stepId: string, value?: unknown): Promise<string[]> {
    const batch = this.store.get(batchId);
    if (!batch?.batch) return [];
    const step = engine.stepDef(batch, stepId);
    if (!step.settle) return [];
    const state = batch.steps[stepId]!;
    const attempt = state.attempts.at(-1);
    if (!attempt?.outcome || !engine.completesStep(step, attempt.outcome)) return [];
    const key = `${batchId}/${stepId}/${attempt.n}`;
    if (this.settledSteps.has(key)) return [];
    this.settledSteps.add(key);
    const raw = value ?? state.outputs?.[step.settle.output] ?? attempt.report?.outputs?.[step.settle.output];
    let results: engine.JobResult[];
    try {
      results = engine.parseJobResults(typeof raw === "string" ? raw : raw === undefined || raw === null ? "" : String(raw));
    } catch (error) {
      return [`Could not settle jobs from "${stepId}" (${step.settle.output}): ${errorText(error)}. Call settle_job for them.`];
    }
    const problems: string[] = [];
    const settledIds: string[] = [];
    for (const result of results) {
      if (result.outcome === undefined && Object.keys(result.outputs).length === 0) continue;
      try {
        const settled = await this.store.mutate(batch.batch.pipelineId, (current) => engine.settleJob(current, batchId, result.jobId, { ...result, now: nowIso() }));
        await this.store.mutate(batchId, (current) => engine.mirrorJob(current, settled.job));
        if (settled.ended) await this.deliverJob(settled.job, settled.job.status === "settled" ? { outcome: settled.job.outcome!, summary: settled.job.summary ?? "", outputs: settled.job.outputs } : { outcome: "failure", summary: settled.job.summary ?? "", outputs: {} });
        settledIds.push(`${result.jobId}${result.outcome ? ` (${result.outcome})` : ""}`);
      } catch (error) {
        problems.push(`Could not settle ${result.jobId} from "${stepId}": ${errorText(error)}. Call settle_job for it.`);
      }
    }
    if (settledIds.length > 0) problems.unshift(`The plugin settled from "${stepId}": ${settledIds.join(", ")}. Do not call settle_job for these again.`);
    return problems;
  }

  // ---------------------------------------------------------------- script steps

  /** Starts the ready script steps of every active, unpaused run: the plugin runs them, not the manager. */
  private async startScripts(): Promise<void> {
    for (const run of this.store.list()) {
      if (!isActive(run) || isPaused(run)) continue;
      for (const stepId of engine.readyScripts(run)) {
        if (await this.rateCheck(this.store.get(run.id) ?? run, "", false)) break;
        const started = await this.store.mutate(run.id, (current) => {
          if (current.steps[stepId]!.status !== "ready" || isPaused(current)) return null;
          const feedback = current.steps[stepId]!.feedback;
          const id = scriptAttemptId(current.id, stepId, current.steps[stepId]!.attempts.length + 1);
          engine.startAttempt(current, stepId, { agentId: id, brief: "", now: nowIso(), readonlySnapshot: null });
          return { id, feedback };
        });
        if (!started) continue;
        if (started.feedback) this.scriptFeedback.set(started.id, started.feedback);
        this.armTimeout(this.store.get(run.id)!, stepId);
        this.runCheck(run.id, stepId, started.id, "first");
      }
    }
  }

  /** Runs the script once in the run's worktree. "Not yet" schedules the next check; anything else ends the attempt. */
  private runCheck(runId: string, stepId: string, attemptId: string, trigger: string): void {
    const run = this.store.get(runId);
    const attempt = run?.steps[stepId]?.attempts.at(-1);
    if (!run || attempt?.agentId !== attemptId || run.steps[stepId]!.status !== "running") return this.stopScript(attemptId);
    const step = engine.stepDef(run, stepId);
    if (run.planningOnly) return this.stopScript(attemptId);
    if (step.wakeOn && !this.wakers.has(attemptId)) {
      this.wakers.set(attemptId, {
        runId,
        stepId,
        rules: step.wakeOn.map((rule) => ({ types: rule.types.map(globToRegExp), filter: Object.entries(rule.filter) })),
        busy: false,
        dirty: null,
        gapWait: false,
        endedAt: 0,
      });
    }
    const waker = this.wakers.get(attemptId);
    if (waker) {
      // Events before this start are covered by this check.
      waker.busy = true;
      waker.dirty = null;
      waker.gapWait = false;
    }
    const slot = { child: null as ChildProcess | null, next: null as ReturnType<typeof setTimeout> | null };
    this.scripts.set(attemptId, slot);
    let stdout = "";
    let stderr = "";
    const resultCapture = new ScriptResultCapture();
    /** The `where: workspace` fallback line, kept out of stdout (the script's result is read from it); shown in the check's tail. */
    let note = "";
    let settled = false;
    const live = this.scriptLive.get(attemptId) ?? { runningSince: null, trigger: null, tail: "", checks: [] };
    this.scriptLive.set(attemptId, live);
    live.runningSince = nowIso();
    live.trigger = trigger;
    live.tail = "";
    const done = (exit: { code: number | null; signal: string | null }, spawnError?: string) => {
      if (settled) return;
      settled = true;
      slot.child = null;
      // Stopped (canceled, reset by a goto, timed out): whoever stopped it owns the attempt now.
      if (this.scripts.get(attemptId) !== slot) return;
      const check = spawnError
        ? { report: { outcome: "failure", summary: `${step.script}: ${spawnError}`, outputs: {} }, progress: null }
        : scriptResult(step, exit, resultCapture.result(), stderr);
      const result = check.report;
      live.checks.push({
        n: (attempt.checks ?? 0) + 1,
        startedAt: live.runningSince ?? nowIso(),
        endedAt: nowIso(),
        outcome: typeof result === "string" ? result : result.outcome,
        exitCode: exit.code,
        tail: tailOf([note, stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n")),
        trigger,
      });
      if (live.checks.length > SCRIPT_CHECKS_KEPT) live.checks.splice(0, live.checks.length - SCRIPT_CHECKS_KEPT);
      live.runningSince = null;
      live.trigger = null;
      live.tail = "";
      if (waker) waker.endedAt = Date.now();
      this.onCheckEnded(runId, stepId, attemptId, check, tailOf([note, stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n")), result === "not_yet" && step.dependencyWait ? dependencyBlockers(stdout) : null).catch((error: unknown) => console.error(`[playbooks] script check of "${stepId}" failed:`, error));
    };
    try {
      // An isolated run's scripts run in its worktree; one the worktree's commit lacks (uncommitted in the workspace) runs from the workspace.
      // After refresh_scripts, the run's own copy of origin/<branch>'s scripts comes first.
      if (run.version === HOSTED_RUN_VERSION && run.scripts && !existsSync(run.scripts.dir)) {
        // An older plugin that skipped this run dropped them. Another version of the script is not what was asked for.
        return done({ code: null, signal: null }, `the refreshed scripts of this run are gone (${run.scripts.dir}): run refresh_scripts again, then retry the step`);
      }
      const refreshed = run.scripts ? path.join(run.scripts.dir, step.script!) : null;
      const inWorktree = run.worktree ? path.join(run.worktree.path, step.script!) : null;
      // `where: workspace`: only the run's worktree or workspace (the daemon's copies may be inaccessible).
      const resolved = step.where === "workspace"
        ? workspaceScriptFile(step.script!, { worktree: run.worktree?.path ?? null, workspace: run.workspaceDir }, existsSync)
        : { file: path.isAbsolute(step.script!) ? step.script!
          : refreshed && existsSync(refreshed) ? refreshed : inWorktree && existsSync(inWorktree) ? inWorktree : path.join(run.workspaceDir, step.script!) };
      if ("error" in resolved) return done({ code: null, signal: null }, resolved.error);
      const scriptFile = resolved.file;
      if (!existsSync(scriptFile)) {
        // Fail fast with where it looked, instead of a bare ENOENT: a checkout behind origin is the usual cause.
        const dir = engine.workDir(run);
        void gitOutput(dir, ["rev-parse", "HEAD"]).then((sha) => sha.trim(), () => "unknown").then((sha) =>
          done({ code: null, signal: null }, `script file not found: ${scriptFile} (workspace ${dir}, head ${sha}); the workspace checkout may be behind origin or the path is wrong`));
        return;
      }
      const launch = scriptLaunch(scriptFile, { platform: process.platform, interpreter: step.interpreter, env: process.env, exists: existsSync });
      const { child, fallback } = runInWorkspace(step.where, launch.command, launch.args, {
        cwd: engine.workDir(run),
        env: scriptEnv(run, stepId, attempt, this.scriptFeedback.get(attemptId) ?? null),
        stdio: ["ignore", "pipe", "pipe"],
      });
      // Once per attempt, in the step's own output (its checks' tails and the live tail), not only in the log.
      if (fallback && !live.noted) {
        live.noted = true;
        note = `[playbooks] ${fallback}`;
        live.tail = tailOf(`${note}\n${live.tail}`);
      }
      slot.child = child;
      child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
        resultCapture.push(chunk);
        stdout = tailOf(stdout + chunk);
        live.tail = tailOf(live.tail + chunk);
      });
      child.stderr!.on("data", (chunk: Buffer) => {
        stderr = tailOf(stderr + chunk.toString());
        live.tail = tailOf(live.tail + chunk.toString());
      });
      child.on("error", (error) => done({ code: null, signal: null }, errorText(error)));
      child.on("close", (code, signal) => done({ code, signal }));
    } catch (error) {
      done({ code: null, signal: null }, errorText(error));
    }
  }

  private async onCheckEnded(
    runId: string,
    stepId: string,
    attemptId: string,
    { report: result, progress }: ScriptCheckResult,
    output: string,
    blockers: DependencyBlocker[] | null = null,
  ): Promise<void> {
    const run = this.store.get(runId);
    if (!run) return this.stopScript(attemptId);
    const step = engine.stepDef(run, stepId);
    const nextAt = result === "not_yet" ? new Date(Date.now() + step.pollMs!).toISOString() : null;
    const before = run.steps[stepId]?.attempts.at(-1)?.dependencyWait != null;
    const current = await this.store.mutate(runId, (run) => {
      const attempt = run.steps[stepId]?.attempts.at(-1);
      if (attempt?.agentId !== attemptId || run.steps[stepId]!.status !== "running") return false;
      attempt.checks += 1;
      attempt.nextCheckAt = nextAt;
      attempt.lastMessage = output || null;
      if (progress) attempt.progress = progress;
      // A "not yet" of a dependency wait that names blockers: the step shows as waiting, on them. No blocker named (or any other result) = not waiting.
      const at = nowIso();
      if (blockers && blockers.length > 0) attempt.dependencyWait = { since: attempt.dependencyWait?.since ?? at, checkedAt: at, blockers };
      else closeAttemptWait(attempt, at);
      return true;
    });
    if (!current) return this.stopScript(attemptId);
    // The step's timeout leaves a dependency wait out: it is not armed while waiting, and counts from the wait's end plus what was waited.
    if (Boolean(before) !== Boolean(this.store.get(runId)?.steps[stepId]?.attempts.at(-1)?.dependencyWait)) this.armTimeout(this.store.get(runId)!, stepId);
    if (result === "not_yet") {
      const slot = this.scripts.get(attemptId);
      if (!slot) return;
      slot.next = setTimeout(() => this.runCheck(runId, stepId, attemptId, "poll"), step.pollMs!);
      (slot.next as unknown as { unref?: () => void }).unref?.();
      const waker = this.wakers.get(attemptId);
      if (waker) {
        waker.busy = false;
        // An event came in while the check ran: one more check, after the gap, instead of the poll.
        if (waker.dirty) await this.scheduleWake(attemptId, waker, waker.dirty);
      }
      return;
    }
    await this.finishScript(runId, stepId, attemptId, result, "completed");
  }

  /** Records a script attempt's result and ends it; the step completes now, or on resume if the run is paused. */
  private async finishScript(
    runId: string,
    stepId: string,
    attemptId: string,
    result: { outcome: string; summary: string; outputs: Record<string, unknown> },
    turnEnd: "completed" | "timeout" | "lost",
  ): Promise<void> {
    this.stopScript(attemptId);
    this.clearTimeout(attemptId);
    await this.store.mutate(runId, (run) => {
      const attempt = run.steps[stepId]?.attempts.at(-1);
      if (attempt?.agentId !== attemptId || run.steps[stepId]!.status !== "running") return;
      attempt.nextCheckAt = null;
      closeAttemptWait(attempt, nowIso());
      // A bad outcome or outputs line is the script's failure, not a reason to hang or to throw.
      engine.recordAutomaticReport(run, attemptId, result, nowIso());
      engine.endTurn(run, attemptId, { turnEnd, lastMessage: attempt.lastMessage, now: nowIso() });
    });
    await this.settleScripts(runId);
  }

  /** Completes script steps that reported (with the reported outcome) and wakes the manager with what follows. Waits while paused. */
  private async settleScripts(runId: string): Promise<void> {
    const run = this.store.get(runId);
    if (!run || isPaused(run)) return;
    for (const step of run.playbook.steps) {
      const state = this.store.get(runId)!.steps[step.id]!;
      if ((step.kind !== "script" && step.kind !== "handoff" && step.kind !== "fanout") || state.status !== "reported" || !isStepLive(this.store.get(runId)!, step.id)) continue;
      const attempt = state.attempts.at(-1)!;
      const kind = step.kind === "script" ? "script step" : step.kind === "fanout" ? "fan-out step" : "hand-off step";
      const report = attempt.report ?? { outcome: "failure", summary: `${step.script ?? step.handoff ?? step.fanout?.playbook} ended without a result`, outputs: {} };
      let effects: engine.Effects;
      try {
        effects = await this.store.mutate(runId, (current) =>
          this.withStops(current, engine.completeStep(current, step.id, { outcome: report.outcome, summary: report.summary, outputs: report.outputs, now: nowIso() })),
        );
      } catch (error) {
        // Left reported: the manager decides with complete_step.
        await this.enqueue(runId, [`${kind} "${step.id}" attempt ${attempt.n} ended ${report.outcome} but could not be completed (${errorText(error)}). Call complete_step for it.`]);
        continue;
      }
      effects.notes.push(...(await this.applySettle(runId, step.id)));
      await this.applyEffects(runId, effects);
      await this.admitQueued();
      const after = this.store.get(runId)!;
      // A failure with retries left: the script already runs again, nothing for the manager yet.
      const again = after.steps[step.id]!;
      if ((again.status === "running" || again.status === "ready") && again.attempts.length > state.attempts.length) continue;
      const ready = engine.readySteps(after);
      // A normal completion whose next step starts by itself stays in the run log; the manager is woken for a failure, a
      // gate, a step it must start, the end of the run, or when the step asks for it (manage.notify).
      if (!step.notify && report.outcome !== "failure" && !(step.kind === "fanout" && report.outcome !== step.outcomes[0]) && !this.managerNeeded(after)) continue;
      await this.enqueue(runId, [
        `${kind} "${step.id}" attempt ${attempt.n} ended ${report.outcome}${step.kind === "script" ? ` after ${attempt.checks} check(s)` : step.kind === "fanout" ? ` (runs of "${step.fanout!.playbook}")` : ` (job of "${step.handoff}")`}: ${report.summary}${Object.keys(report.outputs).length ? ` Outputs: ${JSON.stringify(report.outputs)}.` : ""}`,
        "The plugin completed it; do not call complete_step for it.",
        ...effects.notes,
        isActive(after) && ready.length > 0 ? `Ready: ${engine.readyList(after, ready)}.${engine.readyForManager(after).length ? " Start the ones that do not start by themselves with start_step (or request_gate for a gate)." : ""}` : "",
        isTerminal(after.status) && !isActive(after) ? `The run is ${after.status}. Tell the human.` : "",
      ].filter(Boolean));
    }
    await this.deliver(runId);
  }

  /** The live output of a script step's current attempt, for the panel. Empty after a daemon restart. */
  scriptOutput(runId: string, stepId: string): ScriptOutput {
    const attempt = this.store.get(runId)?.steps[stepId]?.attempts.at(-1);
    const live = attempt ? this.scriptLive.get(attempt.agentId ?? "") : undefined;
    if (!attempt || !live) return { running: false, since: null, tail: "", checks: [] };
    return { running: live.runningSince !== null, since: live.runningSince, tail: live.tail, ...(live.trigger ? { trigger: live.trigger } : {}), checks: live.checks.map((check) => ({ ...check })) };
  }

  /**
   * The bus listener of `script.wake_on` (ADR 2026-11-12-script-wake-on). An event that matches a waiting script step
   * runs its check now; during a check it only marks the step, which then runs once more (a burst is one extra check).
   * Events about the script's own step (same run and stepId) are not delivered to it. Nothing is emitted back.
   */
  private wakeScripts(event: BusEvent): void {
    for (const [attemptId, waker] of this.wakers) {
      if (event.runId === waker.runId && event.payload.stepId === waker.stepId) continue;
      const hit = waker.rules.some((rule) => rule.types.some((type) => type.test(event.type)) && rule.filter.every(([key, value]) => event.payload[key] === value));
      if (!hit) continue;
      const run = this.store.get(waker.runId);
      if (!run || run.steps[waker.stepId]?.status !== "running" || run.steps[waker.stepId]!.attempts.at(-1)?.agentId !== attemptId) {
        this.stopScript(attemptId);
        continue;
      }
      if (waker.busy) waker.dirty ??= event.type;
      else if (!waker.gapWait) void this.scheduleWake(attemptId, waker, event.type).catch((error: unknown) => console.error(`[playbooks] could not wake "${waker.stepId}":`, errorText(error)));
    }
  }

  /** A run ended: the dependency waits that named it as a blocker check again now, instead of at their next poll (ADR 2026-12-01-dependency-wait). */
  private wakeDependents(endedRunId: string): void {
    for (const run of this.store.list()) {
      for (const [stepId, state] of Object.entries(run.steps)) {
        const attempt = state.attempts.at(-1);
        if (state.status !== "running" || !attempt?.dependencyWait?.blockers.some((blocker) => blocker.kind === "run" && blocker.ref === endedRunId)) continue;
        const slot = this.scripts.get(attempt.agentId ?? "");
        if (!slot || slot.child) continue;
        if (slot.next) clearTimeout(slot.next);
        slot.next = null;
        this.runCheck(run.id, stepId, attempt.agentId!, `event:run.ended`);
      }
    }
  }

  /** Replaces the poll timer by a check now, or when the gap since the last one has passed. */
  private async scheduleWake(attemptId: string, waker: Waker, type: string): Promise<void> {
    const slot = this.scripts.get(attemptId);
    if (!slot || slot.child || waker.gapWait) return;
    if (slot.next) clearTimeout(slot.next);
    waker.dirty = null;
    const wait = Math.max(0, waker.endedAt + (this.options.wakeGapMs ?? DEFAULT_WAKE_GAP_MS) - Date.now());
    const start = () => this.runCheck(waker.runId, waker.stepId, attemptId, `event:${type}`);
    if (wait === 0) {
      slot.next = null;
      return start();
    }
    waker.gapWait = true;
    slot.next = setTimeout(start, wait);
    (slot.next as unknown as { unref?: () => void }).unref?.();
    // The panel's "next check in" follows the wake-up, not the poll it replaced.
    const at = new Date(Date.now() + wait).toISOString();
    await this.store.mutate(waker.runId, (run) => {
      const attempt = run.steps[waker.stepId]?.attempts.at(-1);
      if (attempt?.agentId === attemptId) attempt.nextCheckAt = at;
    }).catch(() => undefined);
  }

  /** Kills a script's running check and drops its next one. */
  private stopScript(attemptId: string): void {
    const slot = this.scripts.get(attemptId);
    this.scripts.delete(attemptId);
    this.scriptFeedback.delete(attemptId);
    this.scriptLive.delete(attemptId);
    this.wakers.delete(attemptId);
    if (!slot) return;
    if (slot.next) clearTimeout(slot.next);
    if (slot.child) stopScriptProcess(slot.child);
  }

  // ---------------------------------------------------------------- admission (queue.admit)

  /**
   * Starts the admission check of every stage that has waiting jobs and none tracked, and drops the ones with nothing
   * to look at (an empty queue costs no check) or whose pipeline or `admit` block is gone. The script is not in a
   * batch: no run, no manager, no agent. After a daemon restart this is what runs the check again (it is idempotent).
   */
  private async driveAdmissions(): Promise<void> {
    for (const [key, admission] of [...this.admissions]) {
      const pipeline = this.store.get(admission.pipelineId);
      const stage = pipeline && !isTerminal(pipeline.status) ? engine.stagesOf(pipeline).find((candidate) => candidate.id === admission.stageId) : undefined;
      if (!pipeline || !stage?.admit || (!admission.busy && engine.admissionJobs(pipeline, admission.stageId).length === 0)) this.dropAdmission(key);
    }
    for (const pipeline of this.store.list()) {
      if (!isPipeline(pipeline) || isTerminal(pipeline.status) || isPaused(pipeline)) continue;
      for (const stage of engine.stagesOf(pipeline)) {
        const key = `${pipeline.id}/${stage.id}`;
        if (!stage.admit || this.admissions.has(key) || engine.admissionJobs(pipeline, stage.id).length === 0) continue;
        this.admissions.set(key, { pipelineId: pipeline.id, stageId: stage.id, busy: false, dirty: null, gapWait: false, endedAt: 0, child: null, next: null, status: idleAdmission() });
        void this.runAdmission(key, "first").catch((error: unknown) => console.error(`[playbooks] admission check of "${stage.id}" in ${pipeline.id} failed:`, errorText(error)));
      }
    }
  }

  private dropAdmission(key: string): void {
    const admission = this.admissions.get(key);
    this.admissions.delete(key);
    if (!admission) return;
    if (admission.next) clearTimeout(admission.next);
    admission.child?.kill("SIGTERM");
  }

  /** Runs the stage's admission script once with its waiting jobs; `onAdmissionChecked` applies what it said. */
  private async runAdmission(key: string, trigger: string): Promise<void> {
    const admission = this.admissions.get(key);
    if (!admission) return;
    let pipeline = this.store.get(admission.pipelineId);
    const stage = pipeline && !isTerminal(pipeline.status) ? engine.stagesOf(pipeline).find((candidate) => candidate.id === admission.stageId) : undefined;
    if (!pipeline || !stage?.admit) return this.dropAdmission(key);
    if (isPaused(pipeline)) return this.armAdmissionPoll(admission, stage.admit.pollMs);
    const given = admissionInput(pipeline, stage.id);
    // An empty queue costs no check.
    if (given.jobs.length === 0) return this.dropAdmission(key);
    const sent = given.jobs.map((job) => job.id);
    admission.busy = true;
    admission.dirty = null;
    admission.gapWait = false;
    admission.next = null;
    const status = admission.status;
    status.running = true;
    status.since = nowIso();
    status.trigger = trigger;
    status.tail = "";
    status.nextCheckAt = null;
    let stdout = "";
    let stderr = "";
    /** The `where: workspace` fallback line; shown in the check's output, not parsed as the script's result. */
    let note = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (outcome: ReturnType<typeof readAdmission>) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      admission.child = null;
      // Dropped (the queue emptied, the pipeline ended): whoever dropped it owns the slot now.
      if (this.admissions.get(key) !== admission) return;
      const output = tailOf([note, stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n"));
      this.onAdmissionChecked(key, admission, sent, outcome, output).catch((error: unknown) => console.error(`[playbooks] admission check of "${stage.id}" in ${admission.pipelineId} failed:`, errorText(error)));
    };
    try {
      // The pipeline's workspace is where its scripts live; one a newer commit added is read once the pipeline is between batches.
      let file = path.resolve(pipeline.workspaceDir, stage.admit.script);
      if (!existsSync(file) && existsSync(pipeline.workspaceDir) && !this.batchesOf(pipeline.id).some((batch) => !isTerminal(batch.status))) {
        const id = pipeline.id;
        await this.refreshPipeline(id).catch((error: unknown) => console.error(`[playbooks] could not refresh ${id}:`, errorText(error)));
        pipeline = this.store.get(id)!;
        file = path.resolve(pipeline.workspaceDir, stage.admit.script);
      }
      if (!existsSync(pipeline.workspaceDir)) return finish({ kind: "failed", message: `the pipeline's workspace ${pipeline.workspaceDir} does not exist` });
      if (!existsSync(file)) return finish({ kind: "failed", message: `${stage.admit.script} not found in the pipeline's workspace ${pipeline.workspaceDir}` });
      const launch = scriptLaunch(file, { platform: process.platform, env: process.env, exists: existsSync });
      const { child, fallback } = runInWorkspace(stage.admit.where, launch.command, launch.args, {
        cwd: pipeline.workspaceDir,
        env: {
          ...process.env,
          PLAYBOOK_RUN_ID: pipeline.id,
          PLAYBOOK_STEP_ID: stage.id,
          PLAYBOOK_STAGE: stage.id,
          /** Deprecated name of PLAYBOOK_STAGE (ADR 2026-11-12-stage-batch-rename). */
          PLAYBOOK_STATION: stage.id,
          PLAYBOOK_PIPELINE: pipeline.playbook.id,
          PLAYBOOK_CHECK: String(status.checks + 1),
          PLAYBOOK_WORKSPACE: pipeline.workspaceDir,
          PLAYBOOK_JOBS: JSON.stringify(given.jobs),
          PLAYBOOK_JOBS_OMITTED: String(given.omitted),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      admission.child = child;
      // Once per admission, in the check's output.
      if (fallback && !admission.noted) {
        admission.noted = true;
        note = `[playbooks] ${fallback}`;
        status.tail = tailOf(`${note}\n${status.tail}`);
      }
      const limit = this.options.admissionTimeoutMs ?? ADMISSION_TIMEOUT_MS;
      timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish({ kind: "failed", message: `timed out after ${formatMinutes(limit)}` });
      }, limit);
      (timer as unknown as { unref?: () => void }).unref?.();
      child.stdout!.on("data", (chunk: Buffer) => {
        stdout = tailOf(stdout + chunk.toString());
        status.tail = tailOf(status.tail + chunk.toString());
      });
      child.stderr!.on("data", (chunk: Buffer) => {
        stderr = tailOf(stderr + chunk.toString());
        status.tail = tailOf(status.tail + chunk.toString());
      });
      child.on("error", (error) => finish({ kind: "failed", message: errorText(error) }));
      child.on("close", (code, signal) => finish(readAdmission({ code, signal }, stdout, stderr)));
    } catch (error) {
      finish({ kind: "failed", message: errorText(error) });
    }
  }

  /** A check ended: a result is applied to the queue; "not yet" and a failure change nothing (a failure shows in the panel). */
  private async onAdmissionChecked(key: string, admission: Admission, sent: string[], outcome: ReturnType<typeof readAdmission>, output: string): Promise<void> {
    const status = admission.status;
    status.running = false;
    status.since = null;
    status.trigger = null;
    status.tail = "";
    status.checks += 1;
    status.lastCheckAt = nowIso();
    admission.endedAt = Date.now();
    if (outcome.kind === "failed") {
      status.lastOutcome = "failed";
      status.error = { at: nowIso(), message: outcome.message, tail: output };
      console.warn(`[playbooks] admission check of "${admission.stageId}" in ${admission.pipelineId} failed: ${outcome.message}`);
    } else {
      status.lastOutcome = outcome.kind === "not_yet" ? "not_yet" : "ok";
      status.error = null;
      status.warnings = [];
      if (outcome.kind === "result" && this.store.get(admission.pipelineId)) {
        const applied = await this.store.mutate(admission.pipelineId, (current) => engine.applyAdmission(current, admission.stageId, sent, outcome.result, nowIso()));
        status.warnings = applied.warnings;
        for (const warning of applied.warnings) console.warn(`[playbooks] admission check of "${admission.stageId}" in ${admission.pipelineId}: ${warning}`);
      }
    }
    admission.busy = false;
    const pipeline = this.store.get(admission.pipelineId);
    const stage = pipeline ? engine.stagesOf(pipeline).find((candidate) => candidate.id === admission.stageId) : undefined;
    if (this.admissions.get(key) === admission && stage?.admit) {
      // An event (or a retry) came in during the check: one more, after the gap; else the poll.
      if (admission.dirty) this.scheduleAdmissionWake(admission, admission.dirty);
      else this.armAdmissionPoll(admission, stage.admit.pollMs);
    }
    // Admitted jobs may join; an emptied queue drops its check.
    await this.tick();
  }

  private armAdmissionPoll(admission: Admission, pollMs: number): void {
    if (admission.next) clearTimeout(admission.next);
    const key = `${admission.pipelineId}/${admission.stageId}`;
    admission.next = setTimeout(() => void this.runAdmission(key, "poll").catch((error: unknown) => console.error("[playbooks] admission check failed:", errorText(error))), pollMs);
    (admission.next as unknown as { unref?: () => void }).unref?.();
    admission.status.nextCheckAt = new Date(Date.now() + pollMs).toISOString();
  }

  /** The bus listener of a stage's admission: its own queue's `job.queued`, and the stages' `wake_on` rules. */
  private wakeAdmissions(event: BusEvent): void {
    for (const [key, admission] of this.admissions) {
      const pipeline = this.store.get(admission.pipelineId);
      const stage = pipeline ? engine.stagesOf(pipeline).find((candidate) => candidate.id === admission.stageId) : undefined;
      if (!stage?.admit) continue;
      const own = event.runId === admission.pipelineId && event.payload.stage === admission.stageId;
      // What the check itself does (hold, admit, escalate) does not wake it.
      if (own && ["job.held", "job.admitted", "job.escalated"].includes(event.type)) continue;
      const hit =
        (own && event.type === "job.queued") ||
        stage.admit.wakeOn.some((rule) => rule.types.some((type) => globToRegExp(type).test(event.type)) && Object.entries(rule.filter).every(([field, value]) => event.payload[field] === value));
      if (!hit) continue;
      if (admission.busy) admission.dirty ??= event.type;
      else if (!admission.gapWait) this.scheduleAdmissionWake(admission, event.type, key);
    }
  }

  /** Replaces the poll timer by a check now (a retry), or when the gap since the last one has passed. */
  private scheduleAdmissionWake(admission: Admission, type: string, key = `${admission.pipelineId}/${admission.stageId}`): void {
    if (admission.child || (admission.gapWait && type !== "retry")) return;
    if (admission.next) clearTimeout(admission.next);
    admission.gapWait = false;
    admission.dirty = null;
    const gap = this.options.wakeGapMs ?? DEFAULT_WAKE_GAP_MS;
    const wait = type === "retry" ? 0 : Math.max(0, admission.endedAt + gap - Date.now());
    const trigger = type === "retry" ? "retry" : `event:${type}`;
    const start = () => void this.runAdmission(key, trigger).catch((error: unknown) => console.error("[playbooks] admission check failed:", errorText(error)));
    if (wait === 0) {
      admission.next = null;
      return start();
    }
    admission.gapWait = true;
    admission.next = setTimeout(start, wait);
    (admission.next as unknown as { unref?: () => void }).unref?.();
    admission.status.nextCheckAt = new Date(Date.now() + wait).toISOString();
  }

  /** A human decided an admission gate: retry checks the queue again at once; withdraw tells the job's hand-off; admit lets it join. */
  private async afterAdmissionDecision(pipelineId: string, gate: Gate): Promise<void> {
    const pipeline = this.store.get(pipelineId);
    const job = pipeline?.jobs.find((candidate) => candidate.id === gate.jobId);
    if (gate.status === "retry") {
      const admission = this.admissions.get(`${pipelineId}/${gate.stepId}`);
      if (admission) {
        if (admission.busy) admission.dirty = "retry";
        else this.scheduleAdmissionWake(admission, "retry");
      }
    } else if (gate.status === "withdraw" && job?.status === "withdrawn") {
      await this.deliverJob(job, { outcome: "failure", summary: job.summary ?? "withdrawn from the queue", outputs: {} }, true);
    }
    await this.tick();
  }

  /** The admission checks of a pipeline's stages, for the panel: live status, in memory (idle after a daemon restart until the next check). */
  admissionStatus(runId: string): Record<string, AdmissionStatus> {
    const pipeline = this.store.get(runId);
    if (!pipeline) return {};
    return Object.fromEntries(
      engine
        .stagesOf(pipeline)
        .filter((stage) => stage.admit)
        .map((stage) => [stage.id, structuredClone(this.admissions.get(`${runId}/${stage.id}`)?.status ?? idleAdmission())]),
    );
  }

  /**
   * start_playbook's autoStart: starts the new run's ready agent steps, one after the other, through startStep (same
   * model resolution, role and workspace as the manager's own call). Script, hand-off and gate steps are not started
   * here (the plugin runs the first two itself; a gate is opened with request_gate). A step that cannot start is
   * reported, not thrown: the run stays usable and the manager starts it with start_step.
   */
  async autoStartReady(managerId: string, runId: string): Promise<{ started: Array<{ stepId: string; agentId: string; attempt: number; target: string; skipped?: string[] }>; failed: Array<{ stepId: string; error: string }> }> {
    const started: Array<{ stepId: string; agentId: string; attempt: number; target: string; skipped?: string[] }> = [];
    const failed: Array<{ stepId: string; error: string }> = [];
    const run = managerId === "" ? this.store.get(runId)! : this.ownedRun(managerId, runId);
    // Steps on another host start beside the others, which do not wait for that host.
    const elsewhere: Array<Promise<unknown>> = [];
    for (const stepId of engine.readySteps(run)) {
      if (engine.stepDef(run, stepId).kind !== "agent") continue;
      if (stepHost(engine.stepDef(run, stepId))) {
        elsewhere.push(this.startStep(managerId, runId, stepId, "").then((begun) => void started.push({ stepId, ...begun }), async (error: unknown) => {
          if (error instanceof SharedCheckoutError) await this.waitForCheckout(runId, stepId, error);
          else failed.push({ stepId, error: errorText(error) });
        }));
        continue;
      }
      try {
        started.push({ stepId, ...(await this.startStep(managerId, runId, stepId, "")) });
      } catch (error) {
        if (error instanceof SharedCheckoutError) await this.waitForCheckout(runId, stepId, error);
        else failed.push({ stepId, error: errorText(error) });
      }
    }
    if (elsewhere.length > 0) await Promise.all(elsewhere);
    return { started, failed };
  }

  private routedStepModel(run: Run, step: Step): ModelChoice | undefined {
    if (!step.route) return undefined;
    const values = engine.stepInputs(run, step);
    const inputs = Object.fromEntries(Object.entries(values).map(([name, { value }]) => [name, value]));
    const render = (field: string, value: string) => {
      for (const ref of templateRefs(value)) {
        const input = inputs[ref.slice("inputs.".length)];
        if (typeof input !== "string" || !input.trim()) throw new UserError(`step "${step.id}" role.route.${field} needs a non-empty string for ${ref}`);
      }
      const rendered = renderTemplate(value, { inputs }).trim();
      if (!rendered) throw new UserError(`step "${step.id}" role.route.${field} resolved to an empty value`);
      return rendered;
    };
    const provider = render("provider", step.route.provider);
    const model = render("model", step.route.model);
    return {
      target: `${provider}/${model}`,
      ...(step.route.thinking ? { thinking: render("thinking", step.route.thinking) } : {}),
      ...(step.route.mode ? { mode: render("mode", step.route.mode) } : {}),
    };
  }

  private workerParent(run: Run) {
    if (!run.managerAgentId) return {};
    if (run.callerManagerId === run.managerAgentId) return {};
    return { parent: run.managerAgentId };
  }

  /** Agent creation precedes the attempt mutation. Exclude that window in both
   * directions. Automatic kinds reserve their attempt in the store before effects. */
  async restrictToPlanning(managerId: string, runId: string, expectedSeq: number, expectedSha: string, reason: string): Promise<Run> {
    this.ownedRun(managerId, runId);
    if (this.restricting.has(runId) || this.refreshingScripts.has(runId) ||
      [...this.startingDeciders.keys(), ...this.startingSteps].some(key => key.startsWith(runId + "/"))) {
      throw new UserError("Planning only: a dispatch or restriction is in progress. Inspect get_run again.");
    }
    const activation = this.store.mutate(runId, current => {
      this.ownedRun(managerId, runId);
      enablePlanningOnly(current, managerId, expectedSeq, expectedSha, reason, nowIso());
    });
    this.restricting.set(runId, activation);
    try {
      await activation;
      return this.store.get(runId)!;
    } finally {
      this.restricting.delete(runId);
    }
  }

  async startStep(managerId: string, runId: string, stepId: string, brief: string, model?: ModelChoice): Promise<{ agentId: string; attempt: number; target: string; skipped?: string[] }> {
    // managerId "": the plugin itself, for a run with no manager (manager.mode: none); its step agents are top-level agents of the workspace.
    let run = managerId === "" ? this.store.get(runId)! : this.ownedRun(managerId, runId);
    if (this.restricting.has(runId)) throw new UserError("Planning only: activation in progress");
    if (run.planningOnly && managerId !== run.managerAgentId) throw new UserError("Planning only: manager mismatch");
    guardPlanning(run, stepId);
    const step = engine.stepDef(run, stepId);
    if (step.kind === "script") throw new UserError(`step "${stepId}" is a script step: the plugin runs it by itself and wakes you with its result`);
    if (step.kind === "fanout") throw new UserError(`step "${stepId}" is a fan-out step: the plugin starts the runs of "${step.fanout!.playbook}" itself and wakes you when they have all ended`);
    if (step.kind === "handoff") throw new UserError(`step "${stepId}" is a hand-off step: the plugin hands its job to "${step.handoff}" and wakes you with the result`);
    if (step.kind !== "agent" || !step.role) throw new UserError(`step "${stepId}" is a gate; call request_gate`);
    if (run.steps[stepId]!.status !== "ready" || !isStepLive(run, stepId)) {
      throw new UserError(`step "${stepId}" is ${run.steps[stepId]!.status}, not ready (ready now: ${engine.readySteps(run).join(", ") || "none"})`);
    }
    engine.requireReview(run, stepId, nowIso());
    // The plugin's own start and the manager's can meet: only one creates the agent.
    const startKey = `${runId}/${stepId}`;
    if (this.startingSteps.has(startKey)) throw new UserError(`step "${stepId}" is being started right now (the plugin starts ready agent steps by itself)`);
    this.startingSteps.add(startKey);
    const claim = run.playbook.steps.some((candidate) => stepHost(candidate)) ? this.claimCheckout(startKey) : null;
    try {
      if (claim) await this.guardSharedCheckout(runId, stepId, claim, managerId === "" || engine.autoStarts(run, stepId) ? `The plugin starts "${stepId}" by itself` : `Start "${stepId}"`);
      if (isActive(run)) {
        const assertCurrent = () => {
          const current = this.store.get(runId);
          if (!current || !isActive(current) || isPaused(current) || current.workspaceId !== run.workspaceId ||
              current.managerAgentId !== managerId || current.steps[stepId]?.status !== "ready") {
            throw new UserError("the step is no longer waiting to start");
          }
        };
        await this.awaitVerifiedWorkspace(run.workspaceId, undefined, assertCurrent, this.options.stepReadinessMs ?? STEP_READINESS_TIMEOUT_MS);
        assertCurrent();
      }
      const chosen = model ?? run.steps[stepId]?.nextModel ?? this.routedStepModel(run, step);
      const start: PaceStart = { stepId, pinned: chosen !== undefined };
      const held = await this.rateCheck(run, startKey, !stepHost(step), start);
      if (held) throw new RateHeldError(held);
      return await this.startStepNow(managerId, run, step, brief, chosen, start.fallback);
    } finally {
      this.reservedQuota.delete(`pace-start:${startKey}`);
      this.startingSteps.delete(startKey);
      if (claim) this.releaseCheckout(claim);
    }
  }

  private createStepAgent(run: Run, stepId: string, attempt: number, config: AgentConfig, title: string, replaces?: string) {
    const create = (agentId?: string) => this.api().workspaces.ref(run.workspaceId).agents.create({
      ...(agentId ? { agentId } : {}),
      config, ...this.workerParent(run), title,
      labels: { [RUN_LABEL]: run.id, [STEP_LABEL]: stepId, "playbooks/attempt": String(attempt) },
    });
    return this.discovery ? this.discovery.create(run, stepId, attempt, create, replaces) : create();
  }

  private async startStepNow(managerId: string, run: Run, step: Step, brief: string, model?: ModelChoice, fallback?: PaceFallback): Promise<{ agentId: string; attempt: number; target: string; skipped?: string[] }> {
    const host = stepHost(step);
    if (host) return this.startRemoteStep(run, step, host, brief, model);
    const stepId = step.id;
    const role = run.playbook.roles[step.role!]!;
    // The manager's model, else the one restart_run left for this step, else the role's chain.
    const chosen = model ?? run.steps[stepId]!.nextModel ?? undefined;
    const skips: string[] = [];
    const tools = isManagerless(run) ? MANAGERLESS_STEP_TOOL_NAMES : STEP_TOOL_NAMES;
    const config = fallback
      ? await this.configForStepTarget(step, fallback, tools)
      : await this.stepAgentConfig(run, step, tools, chosen ? await this.checkModel(chosen) : undefined, skips);
    const restoredWorktree = Boolean(run.worktree && (run.worktree.state !== "active" || !existsSync(run.worktree.path)));
    if (restoredWorktree) {
      // An after-task or a late step of an ended run: its worktree was deleted or kept; work needs it back.
      const worktree = await this.ensureWorktree(run, run.workspaceDir);
      await this.store.mutate(run.id, (current) => void (current.worktree = worktree));
      run = this.store.get(run.id)!;
    }
    await verifyResources(role, engine.workDir(run));
    const reviewed = engine.requireReview(run, stepId, nowIso());
    if (reviewed && await checkoutSnapshot(engine.workDir(run)) !== reviewed.revision + "\n") {
      throw new UserError("Implementation checkout changed. Restore the authorized clean revision and repeat review.");
    }
    const snapshot = role.readonly ? await checkoutSnapshot(engine.workDir(run)) : null;
    const guardUnarmed = role.readonly && snapshot === null;
    if (run.planningOnly && guardUnarmed) throw new UserError("Planning only: the read-only checkout guard is unavailable");
    const state = run.steps[stepId]!;
    const attemptNo = state.attempts.length + 1;
    const previous = state.attempts.at(-1);
    // A previous implementation conversation can carry instructions outside this decision.
    const reentry = !reviewed && step.reuseAgentOnReentry && previous;
    const reentryContext = step.reuseAgentOnReentry ? await this.stepReentryContext(run, config) : undefined;
    const createAgent = async (replaces?: string) => {
      guardPlanning(this.store.get(run.id)!, stepId);
      return this.createStepAgent(run, stepId, attemptNo,
        withCodexQuestionGuidance({ ...config, systemPrompt: stepSystemPrompt(run.playbook, step, role, run) }),
        `${run.playbook.title} · ${role.title} #${attemptNo}`, replaces);
    };
    const resumeRef = reentry ? this.api().agents.ref(previous.agentId) : null;
    let fallbackReason: string | null = null;
    let sessionId: string | null = null;
    if (resumeRef && previous) {
      if (previous.turnEnd !== "completed" || previous.infraFailure) {
        fallbackReason = "the previous turn did not finish normally";
      } else if (restoredWorktree || !reentryContext || previous.reentryContext !== reentryContext || previous.target !== config.provider) {
        fallbackReason = "the workspace, worktree or agent configuration could not be matched";
      } else {
        const prior = (await resumeRef.refresh().catch(() => null))?.agent;
        if (!prior || prior.archivedAt || prior.status !== "idle" || prior.activeTurn || prior.pendingPermissions?.length || prior.backgroundWork?.count) {
          fallbackReason = "the previous session is unavailable or busy";
        } else if (prior.workspaceId !== run.workspaceId
          || prior.labels?.[RUN_LABEL] !== run.id || prior.labels?.[STEP_LABEL] !== stepId
          || `${prior.provider}/${prior.model}` !== config.provider
          || (config.modeId !== undefined && prior.currentModeId !== config.modeId)
          || (config.thinkingOptionId !== undefined && prior.thinkingOptionId !== config.thinkingOptionId)) {
          fallbackReason = "the previous session's ownership or configuration changed";
        } else {
          sessionId = prior.runtimeInfo?.sessionId ?? null;
        }
      }
    }
    const reused = resumeRef !== null && fallbackReason === null;
    // Configuration, the workspace probe or a checkout snapshot can outlive an after-task.
    const live = this.store.get(run.id);
    if (!live || !isStepLive(live, stepId) || isPaused(live) || live.steps[stepId]?.status !== "ready") {
      throw new UserError(`step "${stepId}" is no longer waiting to start`);
    }
    let agent = reused ? resumeRef : await createAgent();
    let started: ReturnType<typeof engine.startAttempt>;
    const why = fallback ? "pace_fallback" : chosen ? "model" : "chain";
    try {
      started = await this.store.mutate(run.id, (current) => {
        if (current.workspaceId !== run.workspaceId || current.managerAgentId !== run.managerAgentId
          || engine.workDir(current) !== engine.workDir(run)
          || current.steps[stepId]!.attempts.length + 1 !== attemptNo
          || current.steps[stepId]!.loop !== state.loop) {
          throw new UserError(`step "${stepId}" changed while its agent was starting`);
        }
        const currentReview = engine.requireReview(current, stepId, nowIso());
        if (reviewed?.fingerprint !== currentReview?.fingerprint) {
          throw new UserError("Authorization changed while the worker was starting.");
        }
        const begun = engine.startAttempt(current, stepId, {
          agentId: agent.id, brief, now: nowIso(), readonlySnapshot: snapshot, guardUnarmed,
          reportToken: reused ? randomBytes(16).toString("hex") : undefined,
        });
        current.held = (current.held ?? []).filter((id) => id !== stepId);
        const attempt = begun.attempt;
        attempt.target = config.provider;
        if (reentryContext) attempt.reentryContext = reentryContext;
        attempt.agents.push({ agentId: agent.id, target: attempt.target, at: attempt.startedAt, why: reused ? "reentry" : why });
        current.steps[stepId]!.nextModel = null;
        if (fallback) {
          const note = `Started on ${attempt.target} after ${fallback.reason}`;
          engine.noteEvent(current, "provider_pace_fallback", stepId, note, attempt.startedAt);
        }
        if (fallbackReason) engine.noteEvent(current, "step_reentry_fallback", stepId, `attempt ${attemptNo}: ${fallbackReason}`, attempt.startedAt);
        return begun;
      });
    } catch (error) {
      if (!reused) await this.archiveStepAgent(agent.id).catch(() => undefined);
      if (reviewed) await this.store.mutate(run.id, current => engine.recheckReviews(current, nowIso()));
      throw error;
    }
    if (fallback) {
      this.reservedQuota.delete(`pace-start:${run.id}/${stepId}`);
      this.refreshAdmittedNeeds();
    }
    this.clearWorkspaceRetry(`${run.id}/${stepId}`);
    const baseline = this.stepPromptBaselines.get(run.id)?.get(stepId);
    const material = started.material;
    const preamble = worktreePreamble(run);
    const delta = reused && material && sessionId && baseline?.sessionId === sessionId &&
      baseline.agentId === agent.id && baseline.attempt === previous?.n && baseline.preamble === preamble
      ? stepPromptDelta(baseline.material, material) : null;
    const prompt = preamble ? `${preamble}\n\n${started.prompt}` : started.prompt;
    // Keep the full prompt on the attempt. A replacement or daemon recovery has no delta baseline.
    const send = async (target: typeof agent, continuation: string | null, identity: string | null) => {
      if (reviewed) {
        try {
          // Workspace preparation and agent creation are asynchronous. Re-read both
          // the checkout and live authorization immediately before handing off work.
          const checkout = await checkoutSnapshot(engine.workDir(run));
          const latest = this.store.get(run.id)!;
          const access = engine.requireReview(latest, stepId, nowIso(), true);
          const active = engine.currentAttempt(latest, stepId);
          if (access?.fingerprint !== reviewed.fingerprint || checkout !== reviewed.revision + "\n"
            || engine.workDir(latest) !== engine.workDir(run) || !isActive(latest) || isPaused(latest)
            || active?.n !== attemptNo || active.agentId !== target.id || latest.steps[stepId]?.status !== "running") {
            throw new UserError("Checkout or authorization changed before dispatch. Repeat review.");
          }
        } catch (error) {
          await this.store.mutate(run.id, current => {
            const state = current.steps[stepId]!;
            const attempt = state.attempts.at(-1);
            if (state.status !== "running" || attempt?.n !== attemptNo || attempt.agentId !== target.id) return;
            attempt.turnEnd = "canceled";
            attempt.endedAt = nowIso();
            state.status = "pending";
            state.summary = errorText(error);
            engine.noteEvent(current, "review_blocked", stepId, state.summary, attempt.endedAt);
          });
          await this.archiveStepAgent(target.id).catch(() => undefined);
          throw error;
        }
      }
      this.guardDispatch(run.id, stepId, target.id, attemptNo);
      await target.send(continuation ?? prompt);
      const current = this.store.get(run.id);
      const attempt = current?.steps[stepId]?.attempts.at(-1);
      if (!material || !current || !isActive(current) || current.archivedAt ||
          attempt?.n !== attemptNo || attempt.agentId !== target.id) return;
      const steps = this.stepPromptBaselines.get(run.id) ?? new Map();
      steps.set(stepId, {
        agentId: target.id, attempt: attemptNo, sessionId: identity, preamble,
        material: continuation === null ? fullPromptMaterial(material) : material,
      });
      this.stepPromptBaselines.set(run.id, steps);
    };
    if (reused) {
      // A transport error may arrive after acceptance. Replace the session only while the
      // attempt still belongs to it and has no report.
      const refused = await send(agent, delta, sessionId).then(() => null, (error: unknown) => errorText(error));
      if (refused === null) {
        await this.store.mutate(run.id, (current) => engine.noteEvent(current, "step_reentry_resumed", stepId, `attempt ${attemptNo}, agent ${agent.id}`, nowIso()));
      } else {
        const oldId = agent.id;
        const awaitingReport = (current: Run) => {
          const state = current.steps[stepId]!;
          const attempt = state.attempts.at(-1);
          return state.status === "running" && attempt?.n === attemptNo && attempt.agentId === oldId && !attempt.report ? attempt : null;
        };
        const shouldReplace = await this.store.mutate(run.id, (current) => {
          if (!awaitingReport(current)) return false;
          engine.noteEvent(current, "step_reentry_fallback", stepId, `the previous session rejected the prompt: ${refused.slice(0, 200)}`, nowIso());
          return true;
        });
        if (shouldReplace) {
          // The creation snapshot predates startAttempt. Pin the reused worker
          // just verified by awaitingReport for the replacement's session open.
          const fresh = await createAgent(oldId).catch(async (error: unknown) => {
            await this.onStepTurnEnded(run.id, oldId, "lost");
            throw error;
          });
          const replaced = await this.store.mutate(run.id, (current) => {
            const attempt = awaitingReport(current);
            if (!attempt) return false;
            attempt.agentId = fresh.id;
            attempt.agents.push({ agentId: fresh.id, target: config.provider, at: nowIso(), why });
            return true;
          });
          if (replaced) {
            agent = fresh;
            if (step.archiveAgents !== false) await this.archiveStepAgent(oldId, run.id);
            await send(fresh, null, null).catch(async (error: unknown) => {
              await this.onStepTurnEnded(run.id, fresh.id, "lost");
              throw error;
            });
          } else {
            await this.archiveStepAgent(fresh.id);
          }
        }
      }
    } else {
      await send(agent, null, null);
    }
    this.armTimeout(this.store.get(run.id)!, stepId);
    if (!reused && previous && step.archiveAgents !== false) await this.archiveStepAgent(attemptAgent(previous), run.id);
    return { agentId: agent.id, attempt: started.attempt.n, target: config.provider, ...(skips.length > 0 ? { skipped: skips } : {}) };
  }

  // ---------------------------------------------------------------- steps on another host (ADR 2026-12-28-step-host)

  /** What a step on another host cannot have, checked again when it starts: a run keeps the playbook it started with. */
  private refuseRemoteStep(run: Run, step: Step, host: StepHost): void {
    const refuse = (why: string) => {
      throw new UserError(`step "${step.id}" cannot run on host "${host.serverId}": ${why}`);
    };
    if (run.planningOnly) refuse("the run is restricted to planning, which needs the local read-only guard");
    if (run.worktree) refuse("the run works in a worktree on the plugin's own disk");
    if (run.playbook.roles[step.role!]!.readonly) refuse(`role "${step.role}" is readonly, and the plugin can only check a local checkout`);
    if (engine.requireReview(run, step.id, nowIso())) refuse("it implements a reviewed plan, whose revision is checked in the local checkout");
  }

  /**
   * The loader lets a hosted and a local editing step overlap, since it cannot know which `serverId` is the plugin's own daemon
   * (ADR 2026-12-28-parallel-steps-across-hosts). Refuses to run this step next to such a one. Of two that start or are nudged at
   * once, the first claim goes on: the other sees it here. `next` says who does it later.
   */
  private async guardSharedCheckout(runId: string, stepId: string, claim: { key: string }, next: string): Promise<void> {
    const run = this.store.get(runId)!;
    const edits = (step: Step) => step.kind === "agent" && step.role !== undefined && !run.playbook.roles[step.role]?.readonly;
    const step = engine.stepDef(run, stepId);
    if (!edits(step)) return;
    const own = stepHost(step);
    const before = new Set(this.checkoutClaims.slice(0, this.checkoutClaims.indexOf(claim)).map(({ key }) => key));
    for (const other of run.playbook.steps) {
      const host = own ?? stepHost(other);
      if (other.id === stepId || !host || !edits(other) || (own === null) === (stepHost(other) === null)) continue;
      if (run.steps[other.id]?.status !== "running" && !before.has(`${runId}/${other.id}`)) continue;
      const isOwn = await this.hosts.isOwnDaemon(host.serverId).catch((error: unknown) => {
        throw new SharedCheckoutError(`step "${stepId}" cannot start next to "${other.id}": the plugin cannot tell whether host "${host.serverId}" is the plugin's own daemon: ${errorText(error)}. ${next} once "${other.id}" has ended`, `${runId}/${other.id}`);
      });
      if (isOwn) throw new SharedCheckoutError(`steps "${stepId}" and "${other.id}" both may edit files and cannot run together: host "${host.serverId}" is the plugin's own daemon. ${next} once "${other.id}" has ended; to avoid this, order them with needs`, `${runId}/${other.id}`);
    }
  }

  private claimCheckout(key: string): { key: string } {
    const claim = { key };
    this.checkoutClaims.push(claim);
    return claim;
  }

  private releaseCheckout(claim: { key: string }): void {
    this.checkoutClaims.splice(this.checkoutClaims.indexOf(claim), 1);
    const [runId, stepId] = claim.key.split("/") as [string, string];
    // Its step did not come to run: nothing else would say that the checkout is free.
    if (this.store.get(runId)?.steps[stepId]?.status !== "running") this.retryCheckoutWaits(claim.key);
  }

  /** Keeps a refused step ready for the plugin's next try, and says why in the run's history, once per step it waits for. */
  private async waitForCheckout(runId: string, stepId: string, error: SharedCheckoutError): Promise<void> {
    const key = `${runId}/${stepId}`;
    const known = this.checkoutWaits.get(key) === error.blocker;
    this.checkoutWaits.set(key, error.blocker);
    if (known) return;
    await this.store.mutate(runId, (run) => {
      if (run.steps[stepId]?.status === "ready") engine.noteEvent(run, "step_start_deferred", stepId, error.message, nowIso());
    });
  }

  /** `blocker` does not edit its checkout any more: the steps that waited for it are tried again in the next tick. */
  private retryCheckoutWaits(blocker: string): void {
    const freed = [...this.checkoutWaits].filter(([, by]) => by === blocker);
    if (freed.length === 0) return;
    for (const [key] of freed) this.checkoutWaits.delete(key);
    const timer = setTimeout(() => {
      if (!this.disposed) void this.tick().catch((error) => console.error("[playbooks] tick for a waiting step failed:", errorText(error)));
    }, 0);
    (timer as unknown as { unref?: () => void }).unref?.();
  }

  /** With `reentry.reuse_agent: true`: the agent of the previous attempt, when its host shows it now as this step's own, idle and configured as this attempt wants it; else the reason for a fresh one. */
  private async remoteReentry(run: Run, stepId: string, host: StepHost, config: AgentConfig, previous: Attempt | undefined): Promise<RemoteReentry> {
    const context = createHash("sha256").update(canonicalJson([run.id, run.workspaceId, run.managerAgentId, stepId, host.serverId, host.cwd, config])).digest("hex");
    if (!previous) return { context };
    const fresh = (reason: string) => ({ context, reason });
    if (previous.turnEnd !== "completed" || previous.infraFailure || isAgentlessAttempt(previous.agentId)) return fresh("the previous turn did not finish normally");
    if (previous.reentryContext !== context || previous.target !== config.provider || !previous.host || !sameHost(previous.host, host)) return fresh("the host or agent configuration could not be matched");
    const id = previous.agentId;
    const agent = attemptAgent(previous);
    const stopping = this.archivedRemote.has(agent) || run.remoteStops?.some((stop) => hostedKey(stop) === agent);
    const read = stopping ? null : await this.hosts.repeatable(host, async (api) => {
      const ref = api.agents.ref(id);
      const prior = (await withinDeadline(ref.refresh(), REMOTE_USAGE_MS, host.serverId, `show agent ${id}`))?.agent;
      return prior ? { ref, prior } : null;
    });
    if (!read) return fresh("the previous session is unavailable or busy");
    const { ref, prior } = read;
    if (prior.archivedAt || prior.status !== "idle" || prior.activeTurn || prior.pendingPermissions?.length || prior.backgroundWork?.count) return fresh("the previous session is unavailable or busy");
    const place = (cwd: unknown) => (typeof cwd === "string" ? cwd.replace(/(?<=.)[\\/]+$/, "") : null);
    if (prior.labels?.[RUN_LABEL] !== run.id || prior.labels?.[STEP_LABEL] !== stepId || place(prior.cwd) !== place(host.cwd)
      || `${prior.provider}/${prior.model}` !== config.provider
      || (config.modeId !== undefined && prior.currentModeId !== config.modeId)
      || (config.thinkingOptionId !== undefined && prior.thinkingOptionId !== config.thinkingOptionId)) {
      return fresh("the previous session's ownership or configuration changed");
    }
    return { context, agent: { id, send: (text) => ref.send(text) } };
  }

  /** Agent settings of a step on another host, checked against that host's providers. */
  private async remoteStepConfig(run: Run, step: Step, api: PaseoApi, primary: StepTarget, override?: ModelChoice): Promise<AgentConfig> {
    return this.onHostChecks(async (failed) => {
      const chosen = override ? overrideTarget(primary, await this.checkModel(override, false, api, failed)) : primary;
      return this.configForStepTarget(step, chosen, null, api, failed);
    });
  }

  /** The targets of a step on its host, with what keeps each from being used there now. `blocks` is empty when the host does not say. */
  private async remoteTargets(run: Run, step: Step, host: StepHost): Promise<{ targets: StepTarget[]; free: StepTarget | undefined; blocks: Map<string, UsageBlock> }> {
    const own = await this.stepCandidates(run, step);
    // A host that only the route names has the route's target: the tier's were not meant for it.
    const routed = step.agent.host && sameHost(step.agent.host, host) ? undefined : this.routedStepModel(run, step);
    const targets = routed ? [overrideTarget(own[0]!, routed)] : own;
    const blocks = run.playbook.usageCheck ? await this.hostUsageBlocks(host, run.playbook.usageThreshold, targets) : new Map<string, UsageBlock>();
    const marked = engine.activeExhausted(engine.hostMarks(run, host.serverId));
    return { targets, blocks, free: targets.find((target) => target.model && !marked.includes(targetName(target)) && !blocks.has(targetName(target))) };
  }

  /** `usageBlocks` with the usage the host itself reports. What cannot be read, or makes no sense, blocks nothing. */
  private async hostUsageBlocks(host: StepHost, threshold: number, targets: StepTarget[]): Promise<Map<string, UsageBlock>> {
    let cache = this.hostUsage.get(host.serverId);
    if (!cache) {
      cache = new UsageCache(async () => {
        const read = this.hosts.api(host).then((api) => api.providers.listUsage());
        return (await withinDeadline(read, REMOTE_USAGE_MS, host.serverId, "say how much of its quota is used")) as unknown as UsageSnapshot;
      });
      this.hostUsage.set(host.serverId, cache);
    }
    const snapshot = await cache.read();
    return new Map(targets.flatMap((target) => {
      try {
        const block = usageBlock(snapshot, target.provider, target.model, threshold);
        return block && typeof block.usedPct === "number" ? [[targetName(target), block] as const] : [];
      } catch {
        return [];
      }
    }));
  }

  /** Notes in the run's history the targets passed over because of the host's usage. */
  private async noteHostUsageSkips(run: Run, step: Step, host: StepHost, skipped: Array<{ name: string; block: UsageBlock }>): Promise<string[]> {
    const texts = skipped.map(({ name, block }) => `${name} skipped on host "${host.serverId}": ${hostText(block.window, 100)} at ${Math.round(block.usedPct)}% of its limit${block.resetsAt ? `, resets ${new Date(block.resetsAt).toLocaleString()}` : ""}`);
    if (texts.length > 0) await this.store.mutate(run.id, (current) => texts.forEach((text) => engine.noteEvent(current, "provider_usage_skip", step.id, text, nowIso())));
    return texts;
  }

  /** Runs checks against a host's providers. An error made of a read that failed carries that failure as its cause: the host did not answer, which is not the playbook's fault. */
  private async onHostChecks<T>(check: (failed: (error: unknown) => void) => Promise<T>): Promise<T> {
    let cause: unknown;
    try {
      return await check((error) => (cause = error));
    } catch (error) {
      throw cause !== undefined && error instanceof UserError ? new UserError(error.message, { cause }) : error;
    }
  }

  /** Creates the agent in a workspace opened on the host's `cwd`: top-level there (a parent on another host is not linked), with the run's labels. */
  private async createRemoteStepAgent(run: Run, step: Step, host: StepHost, attemptNo: number, config: AgentConfig) {
    const role = run.playbook.roles[step.role!]!;
    return this.createRemoteAgent(run.id, host, {
      config: withCodexQuestionGuidance({ ...config, systemPrompt: remoteStepSystemPrompt(run.playbook, step, role, host) }),
      title: `${run.playbook.title} · ${role.title} #${attemptNo}`,
      labels: { [RUN_LABEL]: run.id, [STEP_LABEL]: step.id, "playbooks/attempt": String(attemptNo) },
    });
  }

  /**
   * Archives the agents that this plugin created on a host for a step or a gate and that nothing in the run knows: it stopped, or the
   * connection was lost, before the agent could be saved. Its labels name a run of this store and the step or gate asked for, no
   * agent started it, and no attempt or gate of any run has it. Never keeps anything from starting.
   */
  private async archiveOrphans(runId: string, host: StepHost, of: { step: string } | { gate: string }): Promise<void> {
    try {
      const wanted = { [RUN_LABEL]: runId, ..."step" in of ? { [STEP_LABEL]: of.step } : { [GATE_LABEL]: of.gate } };
      const creating = () => (this.remoteCreations.get(runId) ?? 0) > 0;
      if (creating()) return;
      const listed = await withinDeadline(this.hosts.api(host).then((api) => listRemoteAgents(api, { labels: wanted })), REMOTE_USAGE_MS, host.serverId, "list its agents");
      const run = this.store.get(runId);
      if (this.disposed || !run || creating()) return;
      for (const { id, labels } of labelled(listed, wanted).slice(0, REMOTE_ORPHANS_MAX)) {
        const attempt = labels?.["playbooks/attempt"];
        if (("step" in of && !/^\d{1,6}$/.test(attempt ?? "")) || !(await this.isNewHosted({ agentId: id, host })) || run.remoteStops?.some((stop) => hostedKey(stop) === agentKey(id, host.serverId))) continue;
        await this.store.mutate(runId, (current) => engine.noteEvent(current, "remote_agent_orphan", "step" in of ? of.step : null, `archiving agent ${id} on host "${host.serverId}": it was created for ${"step" in of ? `attempt ${attempt}` : `gate ${of.gate}`} and never saved in the run`, nowIso()));
        await this.stopRemoteAgent(id, { host, runId }, true);
      }
    } catch (error) {
      console.error(`[playbooks] could not look for agents left on host "${host.serverId}" by ${runId}:`, hostText(errorText(error)));
    }
  }

  /** After a restart: `archiveOrphans` for the steps on other hosts that are not done, except those the plugin is about to start, which look by themselves. */
  private async recoverOrphans(runId: string): Promise<void> {
    const run = this.store.get(runId)!;
    for (const step of run.playbook.steps) {
      const host = stepHost(step);
      const status = run.steps[step.id]?.status;
      if (!host || step.kind !== "agent" || status === "completed" || status === "skipped" || this.startingSteps.has(`${runId}/${step.id}`)) continue;
      if (status === "ready" && !isPaused(run) && (isManagerless(run) || (this.options.autoStartAgents !== false && engine.autoStarts(run, step.id)))) continue;
      await this.archiveOrphans(runId, host, { step: step.id });
    }
  }

  private async createRemoteAgent(runId: string, host: StepHost, options: { config: AgentConfig; title: string; labels: Record<string, string> }) {
    this.remoteCreations.set(runId, (this.remoteCreations.get(runId) ?? 0) + 1);
    try {
      const workspace = await this.hosts.repeatable(host, (api) => withinDeadline(api.workspaces.open({ cwd: host.cwd }), REMOTE_OPEN_MS, host.serverId, `open ${host.cwd}`));
      // Never repeated: when the connection is lost here, the agent may exist. One that is created after the deadline has no attempt.
      const creating = workspace.agents.create(options);
      const agent = await withinDeadline(creating, this.options.remoteCreateMs ?? REMOTE_CREATE_MS, host.serverId, "create the agent", (late) => void this.isNewHosted({ agentId: late.id, host }).then((usable) => usable && this.stopRemoteAgent(late.id, { host, runId }, true)));
      if (!(await this.isNewHosted({ agentId: agent.id, host }))) throw new Error("it gave the agent an id that is not valid or that another agent of a run has");
      this.remoteAgents.set(agentKey(agent.id, host.serverId), { agentId: agent.id, host, runId });
      return agent;
    } catch (error) {
      throw new RemoteStepError(hostFailure(host, `could not start an agent in ${host.cwd}`, error));
    } finally {
      const left = this.remoteCreations.get(runId)! - 1;
      if (left > 0) this.remoteCreations.set(runId, left);
      else this.remoteCreations.delete(runId);
    }
  }

  /** Whether an agent a host shows is one no run has yet, with an id that can name it (see `agentKey`). */
  private async isNewHosted(agent: HostedAgent): Promise<boolean> {
    if (!/^[\w.:-]{1,200}$/.test(agent.agentId) || isAgentlessAttempt(agent.agentId) || this.remoteOf(hostedKey(agent))) return false;
    // When the host is this very daemon, an agent of a run without a `host` is not new either.
    return !this.knowsHere(agent.agentId) || !(await this.hosts.isOwnDaemon(agent.host.serverId).catch(() => true));
  }

  /** startStepNow for a step on another host. A host that cannot take the step fails the attempt; nothing runs here instead. */
  private async startRemoteStep(run: Run, step: Step, host: StepHost, brief: string, model?: ModelChoice): Promise<{ agentId: string; attempt: number; target: string; skipped?: string[] }> {
    const stepId = step.id;
    this.refuseRemoteStep(run, step, host);
    const state = run.steps[stepId]!;
    const attemptNo = state.attempts.length + 1;
    const previous = state.attempts.at(-1);
    const chosen = model ?? state.nextModel ?? undefined;
    const begin = (agentId: string, target: string, change?: (attempt: Attempt, current: Run) => void) => this.store.mutate(run.id, (current) => {
      const live = current.steps[stepId]!;
      if (current.workspaceId !== run.workspaceId || current.managerAgentId !== run.managerAgentId
        || live.attempts.length + 1 !== attemptNo || live.loop !== state.loop) {
        throw new UserError(`step "${stepId}" changed while its agent was starting`);
      }
      this.refuseRemoteStep(current, step, host);
      const begun = engine.startAttempt(current, stepId, { agentId, brief, now: nowIso(), readonlySnapshot: null, host });
      current.held = (current.held ?? []).filter((id) => id !== stepId);
      begun.attempt.target = target;
      live.nextModel = null;
      change?.(begun.attempt, current);
      return begun;
    });
    let target = chosen?.target ?? "";
    let skipped: string[] = [];
    let agent: { id: string; send(text: string): Promise<unknown> };
    let config: AgentConfig;
    let session: RemoteReentry = {};
    try {
      if (!step.reuseAgentOnReentry) await this.quietRemoteAgents(run.id, stepId, host, this.earlierRemoteAgents(run, stepId, attemptNo));
      const [primary, ...others] = await this.stepCandidates(run, step);
      let first = primary!;
      if (!chosen && others.length > 0) {
        // The first target the host can use now; if there is none, the primary, which then waits or fails as it does locally.
        const { targets, free, blocks } = await this.remoteTargets(run, step, host);
        first = free ?? first;
        const passed = targets.slice(0, targets.findIndex((candidate) => targetName(candidate) === targetName(first)));
        skipped = await this.noteHostUsageSkips(run, step, host, passed.flatMap((candidate) => {
          const block = blocks.get(targetName(candidate));
          return block ? [{ name: targetName(candidate), block }] : [];
        }));
      }
      config = await this.hosts.repeatable(host, (api) => this.remoteStepConfig(run, step, api, first, chosen));
      target = config.provider;
      // Now that the host answers.
      await this.archiveOrphans(run.id, host, { step: stepId });
      if (step.reuseAgentOnReentry) {
        session = await this.remoteReentry(run, stepId, host, config, previous);
        await this.quietRemoteAgents(run.id, stepId, host, this.earlierRemoteAgents(run, stepId, attemptNo).filter((earlier) => !session.agent || hostedKey(earlier) !== agentKey(session.agent.id, host.serverId)));
      }
      const live = this.store.get(run.id);
      if (!live || !isStepLive(live, stepId) || isPaused(live) || live.steps[stepId]?.status !== "ready") {
        throw new UserError(`step "${stepId}" is no longer waiting to start`);
      }
      agent = session.agent ?? await this.createRemoteStepAgent(run, step, host, attemptNo, config);
    } catch (error) {
      // The host did not answer a check (`cause`): its fault, not the playbook's. A start the plugin's own stop cut is no failure.
      const unanswered = error instanceof UserError && error.cause !== undefined;
      if (this.disposed || !(error instanceof HostUnreachableError || error instanceof RemoteStepError || unanswered)) throw error;
      const id = unstartedAttemptId(run.id, stepId, attemptNo);
      await begin(id, target, (attempt) => void (attempt.report = { outcome: "failure", summary: hostText(errorText(error), HOST_ERROR_MAX), outputs: {} }));
      await this.onStepTurnEnded(run.id, id, "failed");
      throw new RemoteStepError(`step "${stepId}" attempt ${attemptNo} failed: ${hostText(errorText(error), HOST_ERROR_MAX)}`);
    }
    let started: engine.StartedStep;
    try {
      started = await begin(agent.id, target, (attempt, current) => {
        attempt.agents.push({ agentId: agent.id, target, at: attempt.startedAt, why: session.agent ? "reentry" : chosen ? "model" : "chain" });
        if (session.context) attempt.reentryContext = session.context;
        if (session.reason) engine.noteEvent(current, "step_reentry_fallback", stepId, `attempt ${attemptNo}: ${session.reason}`, attempt.startedAt);
        this.owe(run.id, stepId, attempt, session.agent
          ? `This is attempt ${attemptNo} of this step. The result you gave before is closed: end this turn with a new one.\n\n${attempt.prompt}\n\n${REMOTE_RESULT_RULE}`
          : `${attempt.prompt}\n\n${REMOTE_RESULT_RULE}`);
      });
    } catch (error) {
      if (!session.agent) await this.stopRemoteAgent(agent.id, { host, runId: run.id }, true);
      throw error;
    }
    // From here on the attempt is saved: whatever goes wrong, it ends as failed, or its agent is followed.
    try {
      this.remoteBusy.delete(`${run.id}/${stepId}`);
      this.clearWorkspaceRetry(`${run.id}/${stepId}`);
      if (session.agent) agent = await this.sendReentry(run, step, host, config, agent, { attempt: started.attempt, why: chosen ? "model" : "chain", ...(session.context ? { context: session.context } : {}) });
      else await this.sendOwed(run.id, stepId, host, agent);
    } catch (error) {
      const why = error instanceof RemoteAgentBusyError ? error.message : hostFailure(host, "did not take the step's prompt", error);
      const current = attemptAgent(this.store.get(run.id)?.steps[stepId]?.attempts.at(-1) ?? { agentId: agent.id, host });
      await this.failRemoteStep(run.id, stepId, current, why).catch((failed: unknown) => {
        // Its prompt is saved: whoever follows the agent finds out whether it arrived.
        console.error(`[playbooks] could not record that step "${stepId}" of ${run.id} failed:`, errorText(failed));
        this.watchRemoteStep(run.id, stepId, current);
      });
      throw new RemoteStepError(`step "${stepId}" attempt ${attemptNo} failed: ${why}`);
    }
    this.watchRemoteStep(run.id, stepId, agentKey(agent.id, host.serverId));
    this.armTimeout(this.store.get(run.id)!, stepId);
    if (step.archiveAgents !== false) {
      if (previous && !previous.host) await this.archiveStepAgent(previous.agentId);
      for (const earlier of this.earlierRemoteAgents(run, stepId, attemptNo)) if (hostedKey(earlier) !== agentKey(agent.id, host.serverId)) await this.stopRemoteAgent(earlier.agentId, { host: earlier.host, runId: run.id }, true);
    }
    return { agentId: agent.id, attempt: started.attempt.n, target, ...(skipped.length > 0 ? { skipped } : {}) };
  }

  /** Prompts the agent of the previous attempt. One that its host refuses the prompt for is replaced by a fresh agent, once it stopped. Returns the agent that has the prompt. */
  private async sendReentry(run: Run, step: Step, host: StepHost, config: AgentConfig, agent: { id: string; send(text: string): Promise<unknown> }, { attempt, why, context }: { attempt: Attempt; why: "model" | "chain"; context?: string }): Promise<{ id: string; send(text: string): Promise<unknown> }> {
    const refused = await this.sendOwed(run.id, step.id, host, agent).then(() => null, (error: unknown) => error ?? new Error("refused"));
    const note = (type: "step_reentry_fallback" | "step_reentry_resumed", detail: string) => this.store.mutate(run.id, (current) => engine.noteEvent(current, type, step.id, `attempt ${attempt.n}${detail}`, nowIso()))
      .catch((error: unknown) => console.error(`[playbooks] could not note how step "${step.id}" of ${run.id} started:`, errorText(error)));
    if (refused === null) {
      await note("step_reentry_resumed", `, agent ${agent.id}`);
      return agent;
    }
    // The connection was lost: the host may have the prompt, and could not create another agent either.
    if (lostConnection(refused) || refused instanceof HostUnreachableError || !this.remoteAttempt(run.id, step.id, agentKey(agent.id, host.serverId))) throw refused;
    await note("step_reentry_fallback", `: the previous session rejected the prompt: ${hostText(errorText(refused), 200)}`);
    await this.quietRemoteAgents(run.id, step.id, host, [{ agentId: agent.id, host }]);
    const fresh = await this.createRemoteStepAgent(run, step, host, attempt.n, config);
    await this.replaceAttemptAgent(run.id, step.id, attempt, fresh.id, (current) => {
      const last = this.unchangedAttempt(current, step.id, attempt, ["running"]);
      engine.setAttemptAgent(last, { agentId: fresh.id, target: config.provider, at: nowIso(), why });
      if (context) last.reentryContext = context;
      this.owe(run.id, step.id, last, `${last.prompt}\n\n${REMOTE_RESULT_RULE}`);
    });
    await this.sendOwed(run.id, step.id, host, fresh);
    return fresh;
  }

  /** The agents that have a `host`: those of the runs, and those a run is about to have. */
  private hostedAgents(runs?: Run[]): Array<HostedAgent & { runId: string }> {
    return [
      ...[...this.remoteAgents.values()].filter((agent) => !runs || runs.some((run) => run.id === agent.runId)),
      ...(runs ?? this.store.hostedRuns()).flatMap((run) => hostedAgentsOf(run).map((agent) => ({ ...agent, runId: run.id }))),
    ];
  }

  /** Where an agent with a `host` runs, and for which run; null for an agent of this daemon. */
  private remoteOf(agent: AgentKey, runId?: string): (HostedAgent & { runId: string }) | null {
    // A plain id is an agent of this daemon.
    if (!agent.includes("/")) return null;
    const run = runId === undefined ? undefined : this.store.get(runId);
    return this.hostedAgents(run && [run]).find((hosted) => hostedKey(hosted) === agent && (runId === undefined || hosted.runId === runId)) ?? null;
  }

  /** The agents with a `host` that have this id, one per host. */
  private hostedNamesakes(agentId: string, runs?: Run[]): HostedAgent[] {
    return [...new Map(this.hostedAgents(runs).filter((agent) => agent.agentId === agentId).map((agent) => [hostedKey(agent), agent])).values()];
  }

  /** Whether an agent of this daemon with this id works for a run, or manages one. */
  private knowsHere(agentId: string): boolean {
    return this.runsOfManager(agentId).length > 0 || this.store.list().some((run) => hasAgentHere(run, agentId));
  }

  /** Which agent an agent of this daemon is: its id, or, when a step's or gate's `host` names this very daemon, that step's or gate's agent. */
  private async keyHere(agentId: string): Promise<AgentKey> {
    const namesakes = this.hostedNamesakes(agentId);
    for (const agent of namesakes) {
      // This daemon's own id cannot be read: what a run has here under this id comes first.
      if (await this.hosts.isOwnDaemon(agent.host.serverId).catch(() => namesakes.length === 1 && !this.knowsHere(agentId))) return hostedKey(agent);
    }
    return agentId;
  }

  /** The running attempt of this remote agent, or null once the step moved on. */
  private remoteAttempt(runId: string, stepId: string, agent: AgentKey): (Attempt & { host: StepHost }) | null {
    const state = this.disposed ? undefined : this.store.get(runId)?.steps[stepId];
    const attempt = state?.attempts.at(-1);
    return state?.status === "running" && attempt?.host && attemptAgent(attempt) === agent ? { ...attempt, host: attempt.host } : null;
  }

  /**
   * The hosted attempt another agent is to take over, looked at inside the write that hands it over: creating that agent took time, in
   * which the step may have been canceled, completed, reported or prompted.
   */
  private unchangedAttempt(run: Run, stepId: string, previous: Attempt, statuses: string[]): Attempt {
    const state = run.steps[stepId];
    const last = state?.attempts.at(-1);
    if (!last || !isStepLive(run, stepId) || !statuses.includes(state!.status) || last.n !== previous.n || last.agentId !== previous.agentId || last.report || last.prompts !== previous.prompts) {
      throw new StepChangedError(`step "${stepId}" changed while its agent was starting: look at it again`);
    }
    return last;
  }

  /**
   * Ends a running remote attempt that its host can no longer finish, and has its agent stopped: another attempt may follow in the same
   * checkout. `failed`, not `lost`: a lost attempt uses no retry, and a host that stays down would be tried forever.
   */
  private async failRemoteStep(runId: string, stepId: string, agent: AgentKey, summary: string): Promise<void> {
    // The plugin stops: the agent may be fine, and the next start of the plugin finds out.
    if (this.disposed) return;
    const stop = await this.store.mutate(runId, (current) => {
      const last = current.steps[stepId]?.attempts.at(-1);
      if (current.steps[stepId]?.status !== "running" || !last || attemptAgent(last) !== agent) return null;
      last.report = { outcome: "failure", summary, outputs: {} };
      delete last.owed;
      return last.host ? this.planRemoteStop(current, last.agentId, last.host, false) : null;
    });
    if (stop) this.tryRemoteStop(runId, stop);
    await this.onStepTurnEnded(runId, agent, "failed");
  }

  /** Writes in the run that an agent on another host must stop, or be archived: in the write that makes it so, a restart cannot come in between. Then `tryRemoteStop`. */
  private planRemoteStop(run: Run, agentId: string, host: StepHost, archive: boolean): RemoteStop | null {
    const agent = agentKey(agentId, host.serverId);
    if (isUnstartedAttempt(agentId) || this.archivedRemote.has(agent)) return null;
    this.withdrawnStops.delete(agent);
    const before = run.remoteStops?.find((entry) => hostedKey(entry) === agent);
    if (before) {
      before.archive ||= archive;
      return { ...before };
    }
    const stop: RemoteStop = { agentId, host, archive, since: nowIso() };
    run.remoteStops = [...(run.remoteStops ?? []), stop];
    return { ...stop };
  }

  /**
   * Has an agent on another host stop its turn, or be archived. Returns once that is written in the run (`planRemoteStop` may have done it), so a restart does not forget
   * it; the host is asked beside the run, which must not wait for it. False: it could not be written, and only this process knows.
   */
  private async stopRemoteAgent(agentId: string, { host, runId }: { host: StepHost; runId: string }, archive: boolean): Promise<boolean> {
    const agent = agentKey(agentId, host.serverId);
    if (isUnstartedAttempt(agentId) || this.archivedRemote.has(agent) || !this.store.get(runId)) return true;
    this.withdrawnStops.delete(agent);
    const planned = this.store.get(runId)!.remoteStops?.find((entry) => hostedKey(entry) === agent);
    if (planned && (planned.archive || !archive)) {
      this.tryRemoteStop(runId, { ...planned });
      return true;
    }
    let stop: RemoteStop = { agentId, host, archive, since: nowIso() };
    let saved = true;
    await this.store.mutate(runId, (run) => void (stop = this.planRemoteStop(run, agentId, host, archive) ?? stop)).catch((error: unknown) => {
      saved = false;
      console.error(`[playbooks] could not save that agent ${agentId} must stop:`, errorText(error));
    });
    this.tryRemoteStop(runId, stop);
    return saved;
  }

  /** For the write that gives `effects`: what the agents on other hosts then have to do is saved in it, and `applyEffects` asks for it. */
  private withStops<T extends engine.Effects>(run: Run, effects: T): T {
    if (run.version === HOSTED_RUN_VERSION) this.planStops(run, effects);
    return effects;
  }

  private planStops(run: Run, { cancelAgents, archiveAgents }: engine.Effects): Array<RemoteStop | null> {
    const ended = new Set([...cancelAgents, ...archiveAgents]);
    return hostedAgentsOf(run).filter((agent) => ended.has(hostedKey(agent))).map((agent) => this.planRemoteStop(run, agent.agentId, agent.host, archiveAgents.includes(hostedKey(agent))));
  }

  /** The stops of a cancellation: of the agents it ends, of those before them on the same attempt, and of the deciders of the gates it closes. */
  private stopsOfCancel(run: Run, effects: engine.Effects, openGates: ReadonlySet<string>): RemoteStop[] {
    const ended = new Set([...effects.cancelAgents, ...effects.archiveAgents]);
    const attempts = Object.values(run.steps).flatMap((state) => {
      const attempt = state.attempts.at(-1);
      return attempt?.host && ended.has(attemptAgent(attempt)) ? [{ ...attempt, host: attempt.host }] : [];
    });
    return [
      ...this.planStops(run, effects),
      ...attempts.flatMap(({ agentId, agents, host }) => agents.filter((agent) => agent.agentId !== agentId).map((agent) => this.planRemoteStop(run, agent.agentId, host, true))),
      ...run.gates.flatMap((gate) => (gate.remoteDecider && gate.deciderAgentId && gate.status !== "pending" && openGates.has(gate.id) && !this.stoppedDeciders.has(deciderAgent(gate)!)
        ? [this.planRemoteStop(run, gate.deciderAgentId, gate.remoteDecider.host, true)] : [])),
    ].filter((stop) => stop !== null);
  }

  private tryRemoteStop(runId: string, stop: RemoteStop, tries = 0): void {
    void this.finishRemoteStop(runId, stop, tries).catch((error: unknown) => console.error(`[playbooks] could not record the stop of agent ${stop.agentId}:`, errorText(error)));
  }

  /** Asks the host, and asks again later until it confirmed: for a day, then each time the plugin starts. */
  private async finishRemoteStop(runId: string, stop: RemoteStop, tries: number): Promise<void> {
    const { agentId, host, archive } = stop;
    const agent = hostedKey(stop);
    clearTimeout(this.remoteStopRetries.get(agent));
    this.remoteStopRetries.delete(agent);
    const left = (run: Run) => run.remoteStops?.find((entry) => hostedKey(entry) === agent);
    try {
      await this.haltRemoteAgent(host, agentId, archive, () => !this.withdrawnStops.has(agent));
    } catch (error) {
      if (this.disposed || this.withdrawnStops.has(agent) || !this.store.get(runId)) return;
      const problem = `could not ${archive ? "archive" : "stop"} agent ${agentId} on host "${host.serverId}", which may still be running: ${hostText(errorText(error))}`;
      if (Date.now() - Date.parse(stop.since ?? nowIso()) < REMOTE_STOP_TRY_MS) {
        const pauses = this.options.remoteStopPausesMs ?? REMOTE_STOP_PAUSES_MS;
        const timer = setTimeout(() => this.tryRemoteStop(runId, stop, tries + 1), pauses[Math.min(tries, pauses.length - 1)]!);
        (timer as unknown as { unref?: () => void }).unref?.();
        clearTimeout(this.remoteStopRetries.get(agent));
        this.remoteStopRetries.set(agent, timer);
      }
      if (left(this.store.get(runId)!)?.left) return;
      console.error(`[playbooks] ${problem}`);
      await this.store.mutate(runId, (run) => {
        const entry = left(run);
        if (!entry || entry.left) return;
        entry.left = true;
        entry.since ??= stop.since ?? nowIso();
        engine.noteEvent(run, "remote_agent_left", null, `${problem}. The plugin keeps trying`, nowIso());
      });
      return;
    }
    if (this.withdrawnStops.has(agent) || !this.store.get(runId)) return;
    await this.store.mutate(runId, (run) => {
      const entry = left(run);
      // Asked to be archived meanwhile: that is still to do.
      if (!entry || (entry.archive && !archive)) return;
      this.dropRemoteStop(run, agent);
      if (entry.left) engine.noteEvent(run, "remote_agent_stopped", null, `agent ${agentId} on host "${host.serverId}" has stopped`, nowIso());
    });
    this.releaseBusy(agent);
  }

  private dropRemoteStop(run: Run, agent: AgentKey): void {
    const others = (run.remoteStops ?? []).filter((entry) => hostedKey(entry) !== agent);
    if (others.length > 0) run.remoteStops = others;
    else delete run.remoteStops;
  }

  /** A step was not started because agents before it may still work: the plugin tries again once they stopped, or after a while. */
  private async waitForStop(runId: string, stepId: string, error: RemoteAgentBusyError): Promise<void> {
    const key = `${runId}/${stepId}`;
    const known = this.remoteBusy.has(key);
    this.remoteBusy.set(key, { agents: new Set(error.agents), until: Date.now() + REMOTE_BUSY_MS });
    if (known) return;
    await this.store.mutate(runId, (run) => {
      if (run.steps[stepId]?.status === "ready") engine.noteEvent(run, "step_start_deferred", stepId, error.message, nowIso());
    });
    const run = this.store.get(runId)!;
    if (isManagerless(run) || run.steps[stepId]?.status !== "ready") return;
    await this.enqueue(runId, [`step "${stepId}" waits: ${error.message} The plugin starts the step by itself then.`]);
    await this.deliver(runId);
  }

  private startsLater(runId: string, stepId: string): boolean {
    return (this.remoteBusy.get(`${runId}/${stepId}`)?.until ?? 0) > Date.now();
  }

  private releaseBusy(agent: AgentKey): void {
    const freed = [...this.remoteBusy].filter(([, busy]) => busy.agents.has(agent));
    for (const [, busy] of freed) busy.until = 0;
    if (freed.length > 0 && !this.disposed) void this.tick().catch((error) => console.error("[playbooks] tick for a waiting step failed:", errorText(error)));
  }

  /** Agents on other hosts known to be archived: nothing is asked of them again. */
  private readonly archivedRemote = new Set<string>();

  /** Interrupts or archives an agent on its host; returns once the host confirmed. */
  private async haltRemoteAgent(host: StepHost, agentId: string, archive: boolean, wanted: () => boolean = () => true): Promise<void> {
    await this.hosts.repeatable(host, async (api) => {
      const agent = api.agents.ref(agentId);
      const read = async () => (await agent.refresh())?.agent;
      // An agent that is still starting takes its prompt as soon as it is up.
      const works = (status: string) => status === "running" || status === "initializing";
      const current = await read();
      if (current && !current.archivedAt) {
        if (!wanted()) return;
        if (archive) await agent.archive();
        else if (works(current.status)) await agent.reload();
        else return;
        // The host took the request. Whether the agent stopped is what it shows afterwards.
        for (const pause of REMOTE_STOP_CHECKS_MS) {
          if (pause > 0) await this.remotePause(this.options.remoteRetryMs ?? pause);
          const now = await read();
          if (!now || now.archivedAt) break;
          if (!archive && !works(now.status)) return;
          if (pause === REMOTE_STOP_CHECKS_MS.at(-1)) throw new AgentStillWorksError(`it is still ${archive ? "there" : hostText(now.status, 40)} after its host was asked to ${archive ? "archive" : "stop"} it`);
        }
      }
      this.archivedRemote.add(agentKey(agentId, host.serverId));
    });
  }

  /** Drops what is kept in memory of a run's agents on other hosts. The run itself still names them. */
  private forgetRemote(run: Run): void {
    for (const agent of new Set(this.hostedAgents([run]).map(hostedKey))) {
      this.remoteAgents.delete(agent);
      this.archivedRemote.delete(agent);
      this.withdrawnStops.delete(agent);
      if (!this.remoteSends.get(agent)?.open) this.remoteSends.delete(agent);
    }
    this.remotePermissions.forget(run.id);
  }

  /** The agents on other hosts that worked on earlier attempts of a step. */
  private earlierRemoteAgents(run: Run, stepId: string, attemptNo: number): EarlierAgent[] {
    return (run.steps[stepId]?.attempts ?? []).filter((attempt) => attempt.n < attemptNo).flatMap(({ host, agentId, agents, turnEnd }) => (host
      ? [...new Set([agentId, ...agents.map((agent) => agent.agentId)])].filter((id) => !isAgentlessAttempt(id) && !this.archivedRemote.has(agentKey(id, host.serverId)))
        .map((id) => ({ agentId: id, host, idle: id === agentId && turnEnd === "completed" }))
      : []));
  }

  /**
   * Before another agent works for a step on `at`: the ones before it stop. Throws when one that shares the checkout may still work, since two
   * agents would edit the same files; its stop is saved and asked for again.
   */
  private async quietRemoteAgents(runId: string, stepId: string, at: StepHost, agents: EarlierAgent[]): Promise<void> {
    const busy = (await Promise.all(agents.map(async ({ agentId, host, idle }) => {
      try {
        await withinDeadline(this.haltRemoteAgent(host, agentId, false), this.options.remoteStopMs ?? REMOTE_STOP_MS, host.serverId, "stop the agent before this one");
        return [];
      } catch (error) {
        if (this.disposed) throw error;
        // It had ended its turn, and its host, where the new agent goes too, cannot be asked now: nothing says that it works again.
        if (idle && !(error instanceof AgentStillWorksError)) return [];
        await this.stopRemoteAgent(agentId, { host, runId }, false);
        return sameHost(host, at) ? [{ agentId, host, why: hostText(errorText(error)) }] : [];
      }
    }))).flat();
    if (busy.length === 0) return;
    const names = busy.map(({ agentId }) => agentId);
    throw new RemoteAgentBusyError(`agent ${names.join(" and agent ")}, which worked on step "${stepId}" before, may still be working in ${at.cwd} on host "${at.serverId}" (${busy[0]!.why}). No other agent works there until it stopped: the plugin keeps trying to stop it. If that does not help, stop or archive it there.`, busy.map(hostedKey));
  }

  /** Steps (`runId/stepId`) with a timer that ends the pause of `remoteStartPaused`. */
  private readonly remoteStartPauses = new Set<string>();

  /**
   * Whether the plugin waits before it starts a step again whose host did not take it: a host that is briefly down would use up the
   * step's retries at once. A manager's own start_step does not wait.
   */
  private remoteStartPaused(run: Run, stepId: string): boolean {
    const attempts = run.steps[stepId]?.attempts ?? [];
    const row = attempts.length - 1 - attempts.findLastIndex((attempt) => !isUnstartedAttempt(attempt.agentId));
    const ended = Date.parse(attempts.at(-1)?.endedAt ?? "");
    if (row === 0 || Number.isNaN(ended)) return false;
    const pauses = this.options.remoteStartPausesMs ?? REMOTE_START_PAUSES_MS;
    const left = ended + pauses[Math.min(row, pauses.length) - 1]! - Date.now();
    if (left <= 0) return false;
    const key = `${run.id}/${stepId}`;
    if (this.remoteStartPauses.has(key)) return true;
    this.remoteStartPauses.add(key);
    const timer = setTimeout(() => {
      this.remoteStartPauses.delete(key);
      if (!this.disposed) void this.tick().catch((error) => console.error("[playbooks] tick after a host's pause failed:", errorText(error)));
    }, left);
    (timer as unknown as { unref?: () => void }).unref?.();
    return true;
  }

  private remotePause(ms = this.options.remoteRetryMs ?? REMOTE_RETRY_MS): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      (timer as unknown as { unref?: () => void }).unref?.();
    });
  }

  /** Waits for a remote step agent's turn: this daemon gets no hook for it. One wait per agent. `armTimeout`: the step's timeout starts once the agent is seen working. */
  private watchRemoteStep(runId: string, stepId: string, agent: AgentKey, options: { armTimeout?: boolean; tries?: number } = {}): void {
    if (this.remoteWatches.has(agent)) return;
    this.remoteWatches.add(agent);
    let ended = false;
    const root = this.remoteAttempt(runId, stepId, agent)?.agentId;
    if (root !== undefined) void this.remotePermissions.watchSubagents(runId, stepId, root, () => ended).catch((error: unknown) => console.error(`[playbooks] stopped looking for requests of the subagents of ${root}:`, errorText(error)));
    void this.followRemoteStep(runId, stepId, agent, options.armTimeout ?? false)
      // Released first: recording the end may send the agent a new turn, which is waited for afresh.
      .finally(() => {
        ended = true;
        this.remoteWatches.delete(agent);
      })
      .then((end) => end?.())
      .catch((error: unknown) => this.watchRemoteStepAgain(runId, stepId, agent, (options.tries ?? 0) + 1, error));
  }

  /** The end of a turn could not be recorded (the disk is full, say): it is read and recorded again, so the step does not stay running for ever. */
  private async watchRemoteStepAgain(runId: string, stepId: string, agent: AgentKey, tries: number, error: unknown): Promise<void> {
    const agentId = this.remoteAttempt(runId, stepId, agent)?.agentId;
    if (agentId === undefined) return;
    console.error(`[playbooks] could not record the turn of step "${stepId}" of ${runId} on its host (try ${tries}):`, errorText(error));
    await this.remotePause((this.options.remoteRetryMs ?? REMOTE_RETRY_MS) * 2 ** (tries - 1));
    if (tries < REMOTE_RECORD_TRIES) return this.watchRemoteStep(runId, stepId, agent, { tries });
    await this.failRemoteStep(runId, stepId, agent, `the plugin could not record the result of agent ${agentId}: ${errorText(error)}`)
      .catch((last: unknown) => console.error(`[playbooks] gave up on step "${stepId}" of ${runId}:`, errorText(last)));
  }

  /** Resolves once the turn ended (or its host is given up) with what is left to do, or null when the step moved on meanwhile. */
  private async followRemoteStep(runId: string, stepId: string, agent: AgentKey, armTimeout: boolean): Promise<(() => Promise<void>) | null> {
    let failures = 0;
    let reached = Date.now();
    const working = () => {
      if (!armTimeout) return;
      armTimeout = false;
      this.armTimeout(this.store.get(runId)!, stepId);
    };
    for (;;) {
      const attempt = this.remoteAttempt(runId, stepId, agent);
      if (!attempt) return null;
      const { host, agentId } = attempt;
      let turn: RemoteTurn;
      const sent = this.remoteSends.get(agent)?.count;
      const began = Date.now();
      try {
        turn = await this.readRemoteTurn(host, agentId, () => {
          reached = Date.now();
          if (this.remoteAttempt(runId, stepId, agent)) working();
        }, (requests) => this.remotePermissions.listed({ runId, stepId, attempt }, agentId, requests));
        const live = this.remoteAttempt(runId, stepId, agent);
        if (live?.owed && turn.kind === "ended" && turn.turnEnd !== "lost") {
          const refused = await this.settleOwed(runId, stepId, { ...live, owed: live.owed });
          if (refused) return () => this.recordRemoteEnd(agent, () => this.failRemoteStep(runId, stepId, agent, refused));
          failures = 0;
          reached = Date.now();
          if (!this.remoteAttempt(runId, stepId, agent)?.owed) armTimeout = false;
          await this.remotePause();
          continue;
        }
        failures = 0;
        reached = Date.now();
      } catch (error) {
        if (!this.remoteAttempt(runId, stepId, agent)) return null;
        // While it, or a subagent of its, waits for a human's decision, the gate stays open until the host is back.
        if (this.remotePermissions.waitsForHuman(runId, stepId, agentId)) reached = Date.now();
        else failures += 1;
        // The count too: after the machine slept, the first read fails long after the last good one.
        if (failures < REMOTE_READ_FAILURES || Date.now() - reached < (this.options.remoteGiveUpMs ?? REMOTE_GIVE_UP_MS)) {
          if (failures > 0 && failures % REMOTE_RENEW_FAILURES === 0 && lostConnection(error)) this.hosts.renew(host);
          await this.remotePause();
          continue;
        }
        return () => this.recordRemoteEnd(agent, async () => {
          await this.remotePermissions.closeGates(runId, stepId, agentId, "its host was lost");
          await this.failRemoteStep(runId, stepId, agent, `lost contact with host "${host.serverId}" while agent ${agentId} was working: ${hostText(errorText(error))}`);
        });
      }
      if (!this.remoteAttempt(runId, stepId, agent)) return null;
      if (turn.kind === "ended") {
        const { turnEnd, text } = turn;
        // The agent was sent a prompt while this turn was read: another turn follows, whose result counts.
        if (this.promptedSince(agent, sent)) {
          await this.remotePause();
          continue;
        }
        return () => this.onRemoteTurnEnded(runId, stepId, agent, turnEnd, text, sent);
      }
      working();
      if (turn.kind === "permission") {
        await this.remotePermissions.handle(runId, stepId, agentId, agentId, turn.requests, began);
        await this.remotePause();
      } else if (Date.now() - began < (this.options.remoteRetryMs ?? REMOTE_RETRY_MS)) {
        // A host that says "still running" at once, instead of waiting, is not asked in a tight loop.
        await this.remotePause();
      }
    }
  }

  /** Records the end of a turn; `remoteEnds` holds from this very moment until it is done, and a nudge waits for that. */
  private async recordRemoteEnd(agent: AgentKey, record: () => Promise<void>): Promise<void> {
    let done!: () => void;
    const ending = new Promise<void>((resolve) => (done = resolve));
    this.remoteEnds.set(agent, ending);
    try {
      await record();
    } finally {
      if (this.remoteEnds.get(agent) === ending) this.remoteEnds.delete(agent);
      done();
    }
  }

  /** Whether an agent on another host was sent a prompt after its count was `sent`, or is being sent one. */
  private promptedSince(agent: AgentKey, sent: number | undefined): boolean {
    const sends = this.remoteSends.get(agent);
    return sends !== undefined && (sends.open > 0 || sends.count !== sent);
  }

  /** Saves with the attempt the next prompt for its agent, which its host does not have yet. */
  private owe(runId: string, stepId: string, attempt: Attempt, text: string): void {
    attempt.prompts = (attempt.prompts ?? 0) + 1;
    attempt.owed = owedPrompt(text, runId, stepId, attempt.n, attempt.prompts);
  }

  /** Sends the saved prompt of a step's agent, which is no longer owed once its host took it. */
  private async sendOwed(runId: string, stepId: string, host: StepHost, agent: { id: string; send(text: string): Promise<unknown> }): Promise<void> {
    const key = agentKey(agent.id, host.serverId);
    const owed = this.remoteAttempt(runId, stepId, key)?.owed;
    if (!owed) throw new UserError(`step "${stepId}" changed while its agent was prompted`);
    await this.sendRemote(key, async () => {
      // It may have waited for another prompt.
      if (this.remoteAttempt(runId, stepId, key)?.owed?.mark !== owed.mark) throw new UserError(`step "${stepId}" changed while its agent was prompted`);
      await agent.send(owed.text);
      // The host has it: a mark that could not be taken away is, once the conversation is read.
      await this.clearOwed(runId, stepId, owed).catch((error: unknown) => console.error(`[playbooks] could not save that step "${stepId}" of ${runId} got its prompt:`, errorText(error)));
    });
  }

  private async clearOwed(runId: string, stepId: string, owed: OwedPrompt, change?: (attempt: Attempt) => void): Promise<void> {
    if (this.disposed) return;
    await this.store.mutate(runId, (run) => {
      const last = run.steps[stepId]?.attempts.at(-1);
      if (last?.owed?.mark !== owed.mark) return;
      delete last.owed;
      change?.(last);
    });
  }

  /**
   * The agent of a step is not at work, and its last prompt may never have reached it: the plugin stopped, or the connection was lost, while it was
   * sent. Its conversation tells, and a prompt that is not in it is sent. Nothing the agent said before counts as an answer. Returns why the
   * host refused the prompt, or null; throws when the host cannot be read.
   */
  private async settleOwed(runId: string, stepId: string, attempt: Attempt & { host: StepHost; owed: OwedPrompt }): Promise<string | null> {
    const { host, agentId, owed } = attempt;
    const key = attemptAgent(attempt);
    // Being sent right now.
    if ((this.remoteSends.get(key)?.open ?? 0) > 0) return null;
    const agent = (await this.hosts.api(host)).agents.ref(agentId);
    const found = await findPrompt(agent as never, owed);
    if (found === "there") await this.clearOwed(runId, stepId, owed);
    if (found !== "missing") return null;
    const others = attempt.agents.filter((other) => other.agentId !== agentId && !this.archivedRemote.has(agentKey(other.agentId, host.serverId))).map((other) => ({ agentId: other.agentId, host }));
    try {
      await this.quietRemoteAgents(runId, stepId, host, others);
    } catch (error) {
      if (!(error instanceof RemoteAgentBusyError)) throw error;
      await this.stopRemoteAgent(agentId, { host, runId }, true);
      return error.message;
    }
    const run = this.store.get(runId);
    if (!run || isPaused(run) || this.remoteAttempt(runId, stepId, key)?.owed?.mark !== owed.mark || (this.remoteSends.get(key)?.open ?? 0) > 0) return null;
    try {
      await this.sendRemote(key, () => agent.send(owed.text, { activeTurnBehavior: "steer" }));
    } catch (error) {
      if (refusedByHost(error)) return hostFailure(host, "did not take the step's prompt", error);
      throw error;
    }
    // Its time starts now.
    await this.clearOwed(runId, stepId, owed, (last) => void (last.reopenedAt = nowIso()));
    await this.store.mutate(runId, (current) => engine.noteEvent(current, "remote_prompt_resent", stepId, `attempt ${attempt.n}: agent ${agentId} on host "${host.serverId}" had not received its last prompt, which was sent again`, nowIso()));
    this.armTimeout(this.store.get(runId)!, stepId);
    return null;
  }

  /** Sends a prompt to an agent on another host whose turn may be ending: the turn that is being waited for is then not its last. */
  private async sendRemote(agent: AgentKey, send: () => Promise<unknown>): Promise<void> {
    const sends = this.remoteSends.get(agent) ?? { count: 0, open: 0, last: Promise.resolve() };
    this.remoteSends.set(agent, sends);
    sends.count += 1;
    sends.open += 1;
    // One after the other: the agent gets its prompts in the order they were given.
    const sending = sends.last.then(send);
    sends.last = sending.then(() => undefined, () => undefined);
    try {
      await sending;
    } finally {
      sends.open -= 1;
      sends.count += 1;
    }
  }

  /** `working` is called when the host says that the agent works, before the wait for its end; `listed` with the requests it has open. */
  private async readRemoteTurn(host: StepHost, agentId: string, working: () => void, listed: (requests: RemoteRequest[]) => void = () => undefined): Promise<RemoteTurn> {
    const agent = (await this.hosts.api(host)).agents.ref(agentId);
    const snapshot = await agent.refresh();
    if (!snapshot || snapshot.agent.archivedAt) return { kind: "ended", turnEnd: "lost", text: null };
    listed((snapshot.agent.pendingPermissions ?? []) as RemoteRequest[]);
    if (snapshot.agent.status === "running" || snapshot.agent.status === "initializing") working();
    const { status } = await agent.waitForFinish(REMOTE_WAIT_MS);
    if (status === "timeout") return { kind: "running" };
    if (status === "permission") return { kind: "permission", requests: ((await agent.refresh())?.agent.pendingPermissions ?? []) as RemoteRequest[] };
    if (status === "error") return { kind: "ended", turnEnd: "failed", text: null };
    // An older host ignores `wholeTurns`: a long last message, streamed as many entries, may begin on an earlier page.
    let page = await agent.timeline.refetch({ direction: "tail", limit: 200, wholeTurns: true });
    let entries = page.entries as Parameters<typeof finalAssistantText>[0];
    for (let more = 0; more < REMOTE_MESSAGE_PAGES && page.hasOlder && page.startCursor && finalMessageCut(entries); more++) {
      page = await agent.timeline.refetch({ direction: "before", cursor: page.startCursor, limit: 200 });
      entries = [...(page.entries as typeof entries), ...entries];
    }
    return { kind: "ended", turnEnd: "completed", text: finalAssistantText(entries) };
  }

  /**
   * Records the result block of a finished remote turn as the step's report, then ends the turn as for a local agent. `sent`: the
   * prompts the agent had been sent when the turn was read. Reading its branch takes time: a prompt sent meanwhile starts another turn,
   * which is waited for instead, and a step that moved on (canceled, timed out, another model) keeps nothing of this one.
   */
  private async onRemoteTurnEnded(runId: string, stepId: string, agent: AgentKey, turnEnd: "completed" | "failed" | "lost", text: string | null, sent: number | undefined): Promise<void> {
    const began = this.remoteAttempt(runId, stepId, agent);
    if (!began) return;
    await this.remotePermissions.closeGates(runId, stepId, began.agentId, "the agent's turn ended");
    const result = turnEnd === "completed" ? parseRemoteResult(text) : null;
    const assessed = result?.ok ? await this.assessRemoteResult(runId, stepId, agent, result) : null;
    const spent = this.remoteAttempt(runId, stepId, agent);
    if (spent?.n !== began.n) return;
    if (turnEnd !== "lost") {
      await this.recordRemoteUsage({ runId, host: spent.host, agentId: spent.agentId, kind: "step", stepId, role: engine.stepDef(this.store.get(runId)!, stepId).role ?? null, attempt: spent }, (run, add) => {
        const last = run.steps[stepId]?.attempts.find((candidate) => candidate.n === spent.n);
        if (last) last.usage = add(last.usage);
      });
    }
    if (this.remoteAttempt(runId, stepId, agent)?.n !== began.n) return;
    if (this.promptedSince(agent, sent)) return this.watchRemoteStep(runId, stepId, agent);
    let superseded = false;
    await this.recordRemoteEnd(agent, async () => {
      let problem = result && !result.ok ? result.error : assessed?.problem ?? null;
      const mine = await this.store.mutate(runId, (current) => {
        const last = current.steps[stepId]?.attempts.at(-1);
        if (current.steps[stepId]?.status !== "running" || !last || last.n !== began.n || attemptAgent(last) !== agent) return false;
        // A nudge whose write was queued before this one: its turn follows. One queued after it finds `remoteEnds`, and waits.
        superseded = (turnEnd !== "lost" && last.owed !== undefined) || this.promptedSince(agent, sent);
        if (superseded) return false;
        if (!result) return true;
        // What an earlier turn said of its branch goes with that turn.
        delete last.branch;
        delete last.branchCheck;
        if (assessed?.branch !== undefined) last.branch = assessed.branch;
        if (assessed?.check) last.branchCheck = assessed.check;
        if (assessed?.check?.result === "unverified") engine.noteEvent(current, "remote_branch_unverified", stepId, `branch "${assessed.branch}" of attempt ${last.n} could not be checked: ${assessed.check.detail}`, nowIso());
        return true;
      });
      if (!mine) return;
      if (result?.ok && !problem) {
        try {
          await this.recordReport({ runId, stepId, attemptNo: began.n }, agent, result.report);
        } catch (error) {
          if (!(error instanceof UserError || error instanceof engine.EngineError)) throw error;
          problem = hostText(errorText(error), REMOTE_PROBLEM_MAX);
        }
      }
      if (problem) {
        const detail = problem;
        await this.store.mutate(runId, (current) => engine.noteEvent(current, "remote_result_refused", stepId, detail, nowIso()));
      }
      await this.onStepTurnEnded(runId, agent, turnEnd, true, false, problem);
    });
    if (superseded) this.watchRemoteStep(runId, stepId, agent);
  }

  /** Everything wrong with a remote result, told at once since the agent is asked only once more (null when it can be recorded), and its branch as far as it can be told. */
  private async assessRemoteResult(runId: string, stepId: string, agent: AgentKey, { report, branch }: Extract<RemoteResult, { ok: true }>): Promise<{ problem: string | null; branch?: string | null; check?: BranchCheck }> {
    const run = this.store.get(runId);
    const attempt = this.remoteAttempt(runId, stepId, agent);
    if (!run || !attempt) return { problem: null };
    const problems: string[] = [];
    try {
      engine.recordReport(structuredClone(run), agent, report, nowIso());
    } catch (error) {
      if (!(error instanceof engine.EngineError)) throw error;
      problems.push(errorText(error).replace(/\. Fix these and call report_step_result again\.$/, ""));
    }
    // A failure is not held back by its branch: what is known of it is only stored.
    const needed = report.outcome !== "failure";
    const invalid = typeof branch === "string" ? branchNameProblem(branch) : null;
    if (branch === undefined && needed) problems.push('the `json` block has no "branch": give the branch you pushed, or null if you changed nothing');
    if (invalid && needed) problems.push(`branch "${branch}" ${invalid}`);
    const known = branch === undefined || invalid ? {} : { branch };
    const check = typeof known.branch === "string" ? await this.checkRemoteBranch(run, attempt.host, attempt.agentId, known.branch) : null;
    if (check?.result === "missing" && needed) problems.push(`branch "${branch}" is not on \`origin\`: push it, or give the name you pushed`);
    return { problem: problems.length > 0 ? hostText(problems.join("; "), REMOTE_PROBLEM_MAX) : null, ...known, ...(check ? { check } : {}) };
  }

  /** Looks for the branch on the `origin` of the run's own checkout. The host's workspace only says whether it is the same repository. */
  private async checkRemoteBranch(run: Run, host: StepHost, agentId: string, branch: string): Promise<BranchCheck> {
    const hostOrigin = await this.remoteOrigin(host, agentId).catch(() => null);
    return { ...(await checkOriginBranch(engine.workDir(run), branch, { hostOrigin })), at: nowIso() };
  }

  private async remoteOrigin(host: StepHost, agentId: string): Promise<string | null> {
    const api = await this.hosts.api(host);
    const workspaceId = (await api.agents.ref(agentId).refresh())?.agent.workspaceId;
    const workspace = workspaceId ? await api.workspaces.ref(workspaceId).refresh() : null;
    return workspace?.gitRuntime?.remoteUrl ?? workspace?.project?.checkout.remoteUrl ?? null;
  }

  private async stepReentryContext(run: Run, config: AgentConfig): Promise<string | undefined> {
    // Read the workspace's current execution binding, without the workspace list cache.
    const workspace = await Promise.resolve().then(() => this.api().workspaces.ref(run.workspaceId).refresh()).catch(() => null);
    if (!workspace || workspace.id !== run.workspaceId) return undefined;
    const checkout = run.worktree ? await stat(run.worktree.path).catch(() => null) : null;
    if (run.worktree && !checkout) return undefined;
    const metadata = Object.fromEntries(Object.entries(workspace.metadata ?? {}).filter(([key]) => !key.startsWith("playbooks.")));
    return createHash("sha256").update(canonicalJson([
      run.workspaceId, workspace.projectId, workspace.workspaceDirectory, run.managerAgentId,
      run.workspaceDir, engine.workDir(run), run.worktree?.baseSha, checkout?.dev, checkout?.ino, metadata, config,
    ])).digest("hex");
  }

  /** The targets of a step's chain (primary first) with their resolved provider and model. */
  private async stepCandidates(run: Run, step: Pick<Step, "id" | "agent" | "route">) {
    const manager = run.managerAgentId ? await this.api().agents.ref(run.managerAgentId).refresh().catch(() => null) : null;
    const [first, ...rest] = [
      { ...step.agent, fallback: undefined } as AgentTarget,
      ...(step.agent.fallback ?? []),
    ];
    const own = [first!, ...rest].map((target, index) => {
      const provider = target.provider ?? (index === 0 ? manager?.agent.provider : undefined) ?? DEFAULT_PROVIDER;
      const model =
        target.model ??
        (index === 0 && manager?.agent.provider === provider ? manager?.agent.model ?? undefined : undefined) ??
        (provider === DEFAULT_PROVIDER ? DEFAULT_MODEL : undefined);
      return { target, provider, model, explicitMode: index > 0 && target.mode !== undefined };
    });
    const host = stepHost(step);
    // On another host: the targets of the tier that names it. `providers.fallback` lists what this daemon has, and another tier's targets were not meant for that host.
    if (host) return step.agent.host && sameHost(step.agent.host, host) ? own : own.slice(0, 1);
    return [...own, ...providerFallbacks(own, run.playbook.fallback ?? [])];
  }

  /**
   * A `provider/model` the manager passed (start_step, nudge_step, restart_run): refused unless the
   * provider lists that model (list_models), and a thinking option it does not offer.
   */
  async checkModel(choice: ModelChoice, requireThinkingMetadata = false, api = this.api(), failed?: (error: unknown) => void): Promise<ModelChoice> {
    const [provider, model] = splitTarget(choice.target.trim());
    if (!provider || !model) throw new UserError(`model "${choice.target}": expected provider/model, such as claude/claude-opus-5-5 (see list_providers and list_models)`);
    let listed: Array<{ id: string; aliases?: string[]; thinkingOptions?: Array<{ id: string }> }> = [];
    let problem: string | null = null;
    try {
      const result = (await api.providers.listModels(provider as never)) as { models?: typeof listed; error?: string | null };
      listed = result.models ?? [];
      problem = result.error ?? null;
    } catch (error) {
      failed?.(error);
      problem = errorText(error);
    }
    if (listed.length === 0) throw new UserError(`model "${choice.target}": provider "${provider}" lists no models${problem ? ` (${problem})` : ""}; see list_providers`);
    const found = listed.find((entry) => entry.id === model || entry.aliases?.includes(model));
    if (!found) throw new UserError(`model "${choice.target}": "${provider}" has no model "${model}". It has: ${listed.map((entry) => entry.id).join(", ")}`);
    if (choice.thinking && (requireThinkingMetadata || found.thinkingOptions) && !found.thinkingOptions?.some((option) => option.id === choice.thinking)) {
      throw new UserError(`thinking "${choice.thinking}": ${provider}/${found.id} offers ${found.thinkingOptions?.map((option) => option.id).join(", ") || "no listed thinking options"}`);
    }
    if (choice.mode) await this.checkProviderMode(provider, choice.mode, api, failed);
    return { ...choice, target: `${provider}/${found.id}` };
  }

  /** `checkModel` on the host the step runs on. */
  private async checkModelOn(host: StepHost, choice: ModelChoice): Promise<ModelChoice> {
    try {
      return await this.hosts.repeatable(host, (api) => this.onHostChecks((failed) => this.checkModel(choice, false, api, failed)));
    } catch (error) {
      throw error instanceof HostUnreachableError ? new UserError(error.message, { cause: error }) : error;
    }
  }

  private async checkProviderMode(provider: string, mode: string, api = this.api(), failed?: (error: unknown) => void): Promise<void> {
    const listed = await api.providers.listModes(provider as never).catch((error: unknown) => (failed?.(error), { modes: undefined, error: errorText(error) }));
    if (!listed.modes?.some((candidate) => candidate.id === mode)) {
      throw new UserError(`mode "${mode}" is not listed for provider "${provider}"${listed.error ? `: ${listed.error}` : ""}`);
    }
  }

  private async exactManagerConfig(target: ExactManagerTarget): Promise<AgentConfig> {
    const model = await this.checkModel({ target: `${target.provider}/${target.model}`, ...(target.thinking ? { thinking: target.thinking } : {}) }, true);
    if (target.mode) await this.checkProviderMode(target.provider, target.mode);
    return withCodexQuestionGuidance(preapprove({
      provider: model.target,
      ...(target.mode ? { modeId: target.mode } : {}),
      ...(model.thinking ? { thinkingOptionId: model.thinking } : {}),
    }, target.provider, MANAGER_TOOL_NAMES));
  }

  private async stepAgentConfig(run: Run, step: Pick<Step, "id" | "agent" | "route">, tools = STEP_TOOL_NAMES, override?: ModelChoice, notes?: string[]) {
    const skipped = engine.activeExhausted(run);
    // The first target not out of tokens (or whose delay has passed) and whose provider's usage is below the threshold; if none is, the primary (it fails over, waits or fails to the manager as before).
    const candidates = await this.stepCandidates(run, step);
    const blocks = override ? new Map<string, UsageBlock>() : await this.usageBlocks(run.playbook, candidates);
    let chosen = candidates.find((candidate) => candidate.model && !skipped.includes(`${candidate.provider}/${candidate.model}`) && !blocks.has(`${candidate.provider}/${candidate.model}`)) ?? candidates[0]!;
    // Only the targets passed over on the way to the chosen one are reported.
    for (const candidate of candidates.slice(0, Math.max(0, candidates.indexOf(chosen)))) {
      const block = blocks.get(`${candidate.provider}/${candidate.model}`);
      if (block) {
        const text = await this.noteUsageSkip(run, step.id, `${candidate.provider}/${candidate.model}`, block);
        notes?.push(text);
      }
    }
    if (override) {
      // The manager's model: the step's mode and thinking carry over only on the same provider.
      const [provider, id] = splitTarget(override.target);
      const base = inheritTarget({ ...candidates[0]!.target, provider: candidates[0]!.provider }, provider, id);
      chosen = {
        target: { ...base, ...(override.thinking ? { thinking: override.thinking } : {}), ...(override.mode ? { mode: override.mode } : {}) },
        provider, model: id, explicitMode: false,
      };
    }
    return this.configForStepTarget(step, chosen, tools);
  }

  /** `tools: null`: an agent on another host, which has none of the plugin's tools to pre-approve. */
  private async configForStepTarget(step: Pick<Step, "id" | "route">, { target, provider, model, explicitMode }: { target: AgentTarget; provider: string; model: string | undefined; explicitMode?: boolean }, tools: string[] | null, api = this.api(), failed?: (error: unknown) => void) {
    if (!model) throw new UserError(`step "${step.id}": no model for provider "${provider}"; set agent.model in the playbook`);
    if (step.route?.require_mode && !target.mode) {
      throw new UserError(`step "${step.id}" requires an explicit mode for "${provider}/${model}" (role.route.require_mode)`);
    }
    if (target.mode && (explicitMode || step.route?.require_mode)) await this.checkProviderMode(provider, target.mode, api, failed);
    const config: AgentConfig = { provider: `${provider}/${model}` };
    if (target.mode) config.modeId = target.mode;
    if (target.thinking) config.thinkingOptionId = target.thinking;
    return tools ? preapprove(config, provider, tools) : config;
  }

  async completeStep(managerId: string, runId: string, stepId: string, input: { outcome: string; summary?: string; outputs?: Record<string, unknown> }): Promise<Run> {
    const run = this.ownedRun(managerId, runId);
    const stepState = run.steps[stepId];
    const autoApplied = run.playbook.steps.find((candidate) => candidate.id === stepId)?.autoComplete;
    if (stepState && autoApplied && stepState.status !== "running" && stepState.status !== "reported" && stepState.attempts.at(-1)?.outcome && autoApplied.includes(stepState.attempts.at(-1)!.outcome!)) {
      throw new UserError(`step "${stepId}" is ${stepState.status}: its outcome "${stepState.attempts.at(-1)!.outcome}" is one the plugin applies itself (role.completion.auto) and it has already been applied; do not call complete_step for it`);
    }
    // A batch step with `settle`: its entries must apply before the step may complete.
    const step = run.batch ? engine.stepDef(run, stepId) : null;
    const settles = step?.settle && engine.completesStep(step, input.outcome) ? step.settle.output : null;
    const settleValue = settles ? (input.outputs?.[settles] ?? run.steps[stepId]?.attempts.at(-1)?.report?.outputs?.[settles]) : undefined;
    let pipeline: Run | null = null;
    if (settles && step) {
      const asText = (value: unknown) => (typeof value === "string" ? value : value === undefined || value === null ? "" : String(value));
      const checked = this.checkSettle(run, step, settleValue);
      pipeline = checked.pipeline;
      // The manager's value replaces the report's: never with fewer entries.
      const reported = run.steps[stepId]?.attempts.at(-1)?.report?.outputs?.[settles];
      if (input.outputs?.[settles] !== undefined && reported !== undefined) {
        const given = new Set(checked.results.map((result) => result.jobId));
        const lost = engine.parseJobResults(asText(reported)).map((result) => result.jobId).filter((jobId) => !given.has(jobId));
        if (lost.length > 0) {
          throw new UserError(`"${stepId}" reported ${settles} for ${lost.length + given.size} job(s), and the value you passed leaves out ${lost.join(", ")}. Pass the same entries or correct them, never empty them; or leave ${settles} out of complete_step: the plugin takes it from the report.`);
        }
      }
    }
    if (run.batch) {
      // Before the batch's last step completes it: no job may leave the pipeline missing an output.
      const batch = structuredClone(run);
      const trial = structuredClone(this.store.get(run.batch.pipelineId) ?? null);
      if (trial) {
        if (pipeline) Object.assign(trial, pipeline);
        const probe: Parameters<typeof engine.completeStep>[2] = { outcome: input.outcome, now: nowIso() };
        if (input.outputs !== undefined) probe.outputs = input.outputs;
        let completes = false;
        try {
          engine.completeStep(batch, stepId, probe);
          completes = batch.status === "completed";
        } catch {
          // The real call below reports why.
        }
        const missing = completes ? engine.jobsMissingOutputs(trial, run) : [];
        if (missing.length > 0) {
          throw new UserError(`"${stepId}" would end the batch with jobs missing outputs they need to leave the pipeline: ${missing.join("; ")}. Set them first (settle_job without an outcome, or the step's settle output) and complete the step again.`);
        }
      }
    }
    const effects = await this.store.mutate(run.id, (current) => {
      if (current.managerAgentId !== managerId) throw new UserError("Manager changed during completion.");
      const args: Parameters<typeof engine.completeStep>[2] = { outcome: input.outcome, now: nowIso() };
      if (input.summary !== undefined) args.summary = input.summary;
      if (input.outputs !== undefined) args.outputs = input.outputs;
      return this.withStops(current, engine.completeStep(current, stepId, args));
    });
    if (settles) await this.enqueue(run.id, await this.applySettle(run.id, stepId, settleValue));
    await this.applyEffects(run.id, effects);
    await this.admitQueued(run.id);
    return this.store.get(run.id)!;
  }

  async requestGate(managerId: string, runId: string, stepId: string, summary: string, details: string) {
    const run = this.ownedRun(managerId, runId);
    const result = await this.store.mutate(run.id, (current) => {
      if (current.managerAgentId !== managerId) throw new UserError("Manager changed during gate creation.");
      return engine.requestGate(current, stepId, summary, nowIso(), details);
    });
    // A batch's gate is announced to the runs whose jobs it carries; a role decider starts.
    await this.tick();
    return this.store.get(run.id)!.gates.find((gate) => gate.id === result.id) ?? result;
  }

  /** A gate decision from the panel (wakes the manager) or from chat via resume (does not). */
  async decideGate(runId: string, gateId: string, decision: engine.GateDecision, managerId?: string): Promise<{ alreadyDecided: boolean; gate: Run["gates"][number] }> {
    const asked = this.store.get(runId);
    const hosted = asked ? engine.findGate(asked, gateId) : null;
    if (asked && hosted?.status === "pending" && gateHost(asked, hosted)) return this.remotePermissions.decide(runId, gateId, decision, managerId);
    const result = await this.store.mutate(runId, (current) => {
      if (managerId && current.managerAgentId !== managerId) throw new UserError("Manager changed during gate decision.");
      const decided = engine.decideGate(current, gateId, decision);
      this.withStops(current, decided.effects);
      return decided;
    });
    if (result.gate.kind === "permission" || result.gate.kind === "manager_question") {
      // Not a step's decision: the agent that asked gets the answer and goes on. The manager is not woken.
      if (!result.alreadyDecided) await this.answerPermissionGate(runId, result.gate);
      return { alreadyDecided: result.alreadyDecided, gate: result.gate };
    }
    if (result.gate.kind === "admission") {
      // A pipeline has no manager to tell: the decision acts on the job and the stage's queue.
      if (!result.alreadyDecided) await this.afterAdmissionDecision(runId, result.gate);
      return { alreadyDecided: result.alreadyDecided, gate: result.gate };
    }
    if (!result.alreadyDecided) {
      const manager = this.store.get(runId)?.managerAgentId;
      if (manager) this.gateManagers.add(manager);
    }
    // An ask choice with an outcome may complete a batch step with `settle`.
    if (!result.alreadyDecided) {
      const problems = await this.applySettle(runId, result.gate.stepId);
      if (problems.length > 0) await this.enqueue(runId, problems);
    }
    await this.applyEffects(runId, result.effects);
    // The decision gives the run its reservation back at once, before any new start asks for the headroom (ADR 2026-11-24-deferred-releases-now-returning-first).
    this.refreshAdmittedNeeds();
    await this.admitQueued(runId);
    if (!result.alreadyDecided && decision.via === "panel") {
      const run = this.store.get(runId)!;
      if (run.managerAgentId && !this.hasActiveSibling(run)) await this.dismissQuestions(run.managerAgentId, `[playbooks] ${run.id} · The human decided gate ${result.gate.id} in the Playbooks panel instead: ${decision.decision}. Do not call resume. End your turn; you are woken with what comes next.`);
      const comment = decision.comment ? `: "${decision.comment}"` : "";
      await this.enqueue(runId, [
        `Gate ${result.gate.stepId} ${decision.decision} by ${decision.by ?? "a human"} via panel${comment}.`,
        ...result.effects.notes,
        run.status === "running" ? `Ready: ${engine.readyList(run, engine.readySteps(run)) || "none"}.` : "",
      ].filter(Boolean));
      await this.deliver(runId);
    }
    return { alreadyDecided: result.alreadyDecided, gate: result.gate };
  }

  /**
   * Answers the manager's open questions (asked in chat for a gate) once the panel made them
   * moot: its turn is blocked on them, so the queued wake-up could not reach it otherwise.
   */
  private async dismissQuestions(managerId: string, message: string): Promise<boolean> {
    const manager = this.api().agents.ref(managerId);
    const current = await manager.refresh().catch(() => null);
    if (!current || current.agent.archivedAt) return false;
    for (const request of current.agent.pendingPermissions ?? []) {
      if (request.kind !== "question") continue;
      await manager
        .respondToPermission({ requestId: request.id, response: { behavior: "deny", message } })
        .catch((error) => console.error(`[playbooks] could not dismiss the question of manager ${managerId}:`, errorText(error)));
    }
    return true;
  }

  /**
   * Hides a finished run from the panel. No agent is archived or stopped, except that with
   * `workspace: { archive_with_run: true }` the run's workspace is archived too when it is safe.
   */
  async archiveRun(runId: string): Promise<string> {
    return (await this.archiveRunAndWorkspace(runId)).archivedAt;
  }

  /** archiveRun, with what happened to the workspace (`workspaceArchived: null` when the run was already archived: nothing was tried). */
  async archiveRunAndWorkspace(runId: string, keepWorkspace: string | null = null, auto = false): Promise<{ archivedAt: string; workspaceArchived: { archived: boolean; reason: string; retry?: boolean } | null }> {
    const first = await this.store.mutate(runId, (run) => {
      if (!isTerminal(run.status)) throw new UserError(`run ${runId} is ${run.status}: cancel it before archiving`);
      if (isActive(run)) throw new UserError(`run ${runId} is wrapping up (after-tasks running): wait or cancel them before archiving`);
      const fresh = !run.archivedAt;
      run.archivedAt ??= nowIso();
      return { archivedAt: run.archivedAt, fresh };
    });
    if (!first.fresh) return { archivedAt: first.archivedAt, workspaceArchived: null };
    const run = this.store.get(runId)!;
    if (!run.playbook.workspace.archiveWithRun) return { archivedAt: first.archivedAt, workspaceArchived: { archived: false, reason: "workspace.archive_with_run is off" } };
    if (keepWorkspace !== null) {
      // auto_archive.keep_failed_workspace: a restartable failed run keeps its workspace until autoArchiveFailedWorkspaces archives it.
      await this.store.mutate(runId, (current) => void engine.noteEvent(current, "workspace_kept", null, `workspace ${current.workspaceId} kept until ${keepWorkspace}: the run failed and can be restarted (auto_archive.keep_failed_workspace)`, nowIso())).catch(() => undefined);
      return { archivedAt: first.archivedAt, workspaceArchived: { archived: false, reason: `kept until ${keepWorkspace}: the run failed and can be restarted` } };
    }
    const outcome: { archived: boolean; reason: string; retry?: boolean } = await this.archiveWorkspaceWithRun(run).catch((error: unknown) => ({ archived: false, reason: `could not check: ${errorText(error)}`, retry: true }));
    await this.store
      .mutate(runId, (current) => {
        if (outcome.archived) {
          current.workspaceArchive = "done";
          engine.noteEvent(current, "workspace_archived", null, `workspace ${current.workspaceId} archived with the run (workspace.archive_with_run)`, nowIso());
        } else {
          engine.noteEvent(current, "workspace_kept", null, `workspace ${current.workspaceId} not archived with the run: ${outcome.reason}`, nowIso());
          // auto_archive: a refusal that cannot clear is final; one that can (a busy agent) is asked again by retryAutoArchivedWorkspaces.
          if (auto && outcome.retry === false) current.workspaceArchive = "skipped";
        }
      })
      .catch((error) => console.error(`[playbooks] could not record the workspace archive of ${runId}:`, errorText(error)));
    if (!outcome.archived) console.error(`[playbooks] workspace ${run.workspaceId} kept when archiving ${runId}: ${outcome.reason}`);
    return { archivedAt: first.archivedAt, workspaceArchived: outcome };
  }

  /**
   * `workspace.archive_with_run`: archives the run's workspace (and so every agent in it) when
   * (a) no other run that is not archived uses it, (b) no agent in it runs or waits on a permission,
   * (c) the run has ended (archiving already requires it), (d) it still exists, and (e) every visible
   * agent in it carries a plugin label (a manager, step, gate or project_manager agent of a run), so a
   * human's own agent is never archived. The run's worktree is a separate directory with its own
   * cleanup (cleanupEndedWorktrees): archiving the workspace touches neither it nor its state.
   */
  private async archiveWorkspaceWithRun(run: Run, siblings: "unarchived" | "active" = "unarchived"): Promise<{ archived: boolean; reason: string; retry?: boolean }> {
    const verdict = await this.workspaceArchiveWithRunVerdict(run, siblings);
    if ("archived" in verdict) return verdict;
    // Archive idle leftover agents before their workspace so the daemon does not leave them listed.
    for (const agent of verdict.agents.filter((candidate) => candidate.labels?.[MANAGER_LABEL] === undefined)) {
      await this.api().agents.ref(agent.id).archive().catch((error: unknown) => console.error(`[playbooks] could not archive leftover agent ${agent.id} of ${run.id}:`, errorText(error)));
    }
    try {
      await this.archiveWorkspace(run.workspaceId, { runId: run.id, policy: siblings });
    } catch (error) {
      return { archived: false, reason: `archive_workspace failed: ${errorText(error)}`, retry: true };
    }
    return { archived: true, reason: "archived" };
  }

  private async workspaceArchiveWithRunVerdict(run: Run, siblings: "unarchived" | "active") {
    /** `retry`: the refusal can clear by itself (a busy agent, another run still in it): the auto-archive sweeps ask again. Unsaved work, an agent that is not the run's and a vanished workspace stay refused. */
    const skip = (reason: string, retry = false) => ({ archived: false, reason, retry });
    if (!run.workspaceCreated) return skip("the run did not create its workspace (the project checkout or a workspace someone made is never archived)");
    const others = this.store.list().filter((other) => other.id !== run.id && other.workspaceId === run.workspaceId && (siblings === "active" ? isActive(other) : !other.archivedAt));
    if (others.length > 0) return skip(`run ${others[0]!.id} still uses it${siblings === "active" ? " and is active" : " and is not archived"}`, true);
    const workspace = await this.workspaceOf(run.workspaceId);
    if (!workspace) return skip("the workspace no longer exists or is already archived");
    const listed = await this.api().agents.list({ filter: { projectKeys: [run.projectId] } });
    const agents = listed.entries.map((entry) => entry.agent).filter((agent) => agent.workspaceId === run.workspaceId && !agent.archivedAt && !agent.internal);
    const busy = agents.find((agent) => agent.status === "running" || agent.status === "initializing" || (agent.pendingPermissions?.length ?? 0) > 0);
    if (busy) return skip(`agent ${busy.id} is running or waiting on a permission`, true);
    // The run's own agents: a manager, step or gate agent (plugin labels), an agent a run recorded, and every agent a step created itself
    // (a subagent, however deep: its parent chain ends at one of those). Nothing else is the run's.
    const recorded = new Set(this.store.list().filter((other) => other.workspaceId === run.workspaceId).flatMap((other) => [other.managerAgentId, ...Object.values(other.steps).flatMap((step) => step.attempts.map(attemptAgent))]).filter(Boolean));
    const labelled = (agent: (typeof agents)[number]) => agent.labels?.[MANAGER_LABEL] !== undefined || agent.labels?.[RUN_LABEL] !== undefined || agent.labels?.[STEP_LABEL] !== undefined || agent.labels?.[GATE_LABEL] !== undefined || recorded.has(agent.id);
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    const parentOf = (agent: (typeof agents)[number]) => (agent as { parentAgentId?: string | null }).parentAgentId ?? agent.labels?.["paseo.parent"] ?? null;
    const own = (agent: (typeof agents)[number]): boolean => {
      const seen = new Set<string>();
      for (let current: (typeof agents)[number] | undefined = agent; current && !seen.has(current.id); current = byId.get(parentOf(current) ?? "")) {
        if (labelled(current)) return true;
        seen.add(current.id);
      }
      return false;
    };
    const foreign = agents.filter((agent) => !own(agent));
    if (foreign.length > 0) return skip(`it holds agents that are not part of a run: ${foreign.map((agent) => agent.id).join(", ")}`);
    const dir = workspace.workspaceDirectory;
    if (dir && dir !== workspace.projectRootPath) {
      const unsaved = await unsavedWork(dir, run.status === "canceled").catch((error: unknown) => `could not check its git state: ${errorText(error)}`);
      if (unsaved) return skip(unsaved);
    }
    return { agents };
  }

  /**
   * `workspace.archive_after` (default 6h): the workspace of a run that completed or was canceled is archived that long after it
   * ended, with the same safety checks as archiving the run (the run itself stays visible). A failed run only on an explicit archive.
   * A refusal is written once in the history; a later archive of the run tries again.
   */
  private async archiveAgedWorkspaces(): Promise<void> {
    const now = Date.now();
    for (const candidate of this.store.list()) {
      const after = candidate.playbook.workspace.archiveAfterMs;
      if (after === null || candidate.workspaceArchive !== null || !candidate.workspaceCreated || candidate.status === "failed" || !isTerminal(candidate.status) || isActive(candidate)) continue;
      if (now - Date.parse(candidate.updatedAt) < after) continue;
      const outcome = await this.archiveWorkspaceWithRun(candidate, "active").catch((error: unknown) => ({ archived: false, reason: `could not check: ${errorText(error)}` }));
      await this.store.mutate(candidate.id, (run) => {
        run.workspaceArchive = outcome.archived ? "done" : "skipped";
        if (outcome.archived) engine.noteEvent(run, "workspace_archived", null, `workspace ${run.workspaceId} archived ${Math.round(after / 60_000)} min after the run ended (workspace.archive_after)`, nowIso());
        else engine.noteEvent(run, "workspace_kept", null, `workspace ${run.workspaceId} not archived after the run ended: ${outcome.reason}`, nowIso());
      });
      if (!outcome.archived) console.error(`[playbooks] workspace ${candidate.workspaceId} kept after ${candidate.id} ended: ${outcome.reason}`);
    }
  }

  /** When each run was last looked at by `autoArchiveRuns` and not archived: the daemon is not asked about it again for AUTO_ARCHIVE_RETRY_MS. */
  private readonly autoArchiveTried = new Map<string, number>();

  /**
   * `auto_archive` (ADR 2026-11-20-auto-archive-runs): archives a finished run, and its plugin-created manager agent, once
   * `auto_archive.after` has passed since it ended. Candidates are chosen from memory (no daemon call); at most
   * AUTO_ARCHIVE_PER_TICK are looked into per tick and a refusal waits AUTO_ARCHIVE_RETRY_MS, so the sweep stays cheap and
   * never holds the tick for long. A run is left alone while it has an open gate, an open hand-off job, an after-task
   * running, or its manager is in a turn. The workspace follows `workspace.archive_with_run` and its safety checks
   * (uncommitted work keeps it); restart_run reopens the run and creates a manager when it is gone.
   */
  private async autoArchiveRuns(): Promise<void> {
    const now = Date.now();
    const runs = this.store.list();
    for (const id of [...this.autoArchiveTried.keys()]) if (!this.store.get(id) || this.store.get(id)!.archivedAt) this.autoArchiveTried.delete(id);
    const open = new Set(runs.flatMap((other) => other.jobs.filter((job) => job.status === "open").map((job) => job.fromRunId)));
    let looked = 0;
    for (const candidate of runs) {
      if (looked >= AUTO_ARCHIVE_PER_TICK) break;
      const { autoArchive } = candidate.playbook;
      if (!autoArchive.enabled || candidate.archivedAt || !isTerminal(candidate.status) || isActive(candidate) || candidate.batch || isPipeline(candidate)) continue;
      if (candidate.gates.some((gate) => gate.status === "pending") || open.has(candidate.id)) continue;
      const ended = candidate.history.findLast((event) => event.type === "run_completed" || event.type === "run_failed" || event.type === "run_canceled")?.at ?? candidate.updatedAt;
      if (now - Math.max(Date.parse(ended), Date.parse(candidate.updatedAt)) < autoArchive.afterMs) continue;
      if (now - (this.autoArchiveTried.get(candidate.id) ?? 0) < AUTO_ARCHIVE_RETRY_MS) continue;
      looked += 1;
      this.autoArchiveTried.set(candidate.id, now);
      try {
        await this.autoArchiveRun(candidate);
      } catch (error) {
        console.error(`[playbooks] could not auto-archive ${candidate.id}:`, errorText(error));
      }
    }
  }

  /**
   * `auto_archive.keep_failed_workspace` (ADR 2026-11-23-auto-archive-failed-run-workspaces): the workspace of a failed run that can
   * be restarted was kept when the run was archived; this archives it once the keep period has passed since the failure, with the
   * checks of `workspace.archive_with_run` (uncommitted work, a running agent, a human's agent, another active run in it keep
   * it). A restarted run is not failed, so nothing is archived. A refusal that can clear (a busy agent, another active run) is asked again
   * every AUTO_ARCHIVE_RETRY_MS for keep_failed_workspace more; one that cannot (unsaved work, a human's agent) is final and written once
   * (ADR 2026-11-23-auto-archive-leftover-agents).
   */
  private async autoArchiveFailedWorkspaces(): Promise<void> {
    const now = Date.now();
    let looked = 0;
    for (const candidate of this.store.list()) {
      if (looked >= AUTO_ARCHIVE_PER_TICK) break;
      const until = workspaceKeptUntil(candidate);
      if (until === null || candidate.batch || isPipeline(candidate)) continue;
      if (now < Date.parse(until)) {
        // A manager archived by someone else (not by this plugin's auto_archive) ends the keep period: the workspace goes on this sweep.
        if (now - (this.managerCheckTried.get(candidate.id) ?? 0) < AUTO_ARCHIVE_RETRY_MS) continue;
        looked += 1;
        this.managerCheckTried.set(candidate.id, now);
        if (!(await this.managerArchivedByOther(candidate))) continue;
      }
      if (now - (this.workspaceRetryTried.get(candidate.id) ?? 0) < AUTO_ARCHIVE_RETRY_MS) continue;
      looked += 1;
      this.workspaceRetryTried.set(candidate.id, now);
      const outcome = await this.archiveWorkspaceWithRun(candidate, "active").catch((error: unknown) => ({ archived: false, reason: `could not check: ${errorText(error)}`, retry: true }));
      await this.settleAutoWorkspace(candidate.id, outcome, until, "after the keep period", (run) => (now < Date.parse(until) ? "archived because its manager was archived (auto_archive.keep_failed_workspace)" : `archived ${Math.round(run.playbook.autoArchive.keepFailedWorkspaceMs / 60_000)} min after the run failed (auto_archive.keep_failed_workspace)`), (run) => run.status === "failed");
    }
  }

  /** When the manager of a held failed run was last looked up: not asked again for AUTO_ARCHIVE_RETRY_MS. */
  private readonly managerCheckTried = new Map<string, number>();

  /**
   * Whether the run's manager agent is archived, by someone other than this plugin's auto_archive (which archives it with the run
   * while the workspace is deliberately kept: ADR 2026-12-01-archived-manager-archives-workspace).
   */
  private async managerArchivedByOther(run: Run): Promise<boolean> {
    if (isManagerless(run) || !run.managerAgentId) return false;
    if (run.history.some((event) => event.type === "run_auto_archived" && event.detail.endsWith("with its manager"))) return false;
    const manager = (await this.api().agents.ref(run.managerAgentId).refresh().catch(() => null))?.agent ?? null;
    return manager !== null && !!manager.archivedAt;
  }

  /** When `autoArchiveFailedWorkspaces` / `retryAutoArchivedWorkspaces` last asked about a run's workspace: not asked again for AUTO_ARCHIVE_RETRY_MS. */
  private readonly workspaceRetryTried = new Map<string, number>();

  /**
   * Records the outcome of an auto_archive workspace attempt. A refusal that can clear by itself (`retry`: a busy agent, another run
   * in it, the daemon failing) is asked again on a later sweep until `since` + keep_failed_workspace has passed (then it is final);
   * one that cannot (unsaved work, an agent that is not the run's) is final at once. A refusal is written once per distinct reason.
   */
  private async settleAutoWorkspace(runId: string, outcome: { archived: boolean; reason: string; retry?: boolean }, since: string, when: string, archivedNote: (run: Run) => string, applies: (run: Run) => boolean): Promise<void> {
    await this.store
      .mutate(runId, (run) => {
        if (!applies(run) || run.workspaceArchive !== null) return;
        if (outcome.archived) {
          run.workspaceArchive = "done";
          engine.noteEvent(run, "workspace_archived", null, `workspace ${run.workspaceId} ${archivedNote(run)}`, nowIso());
          return;
        }
        const giveUp = outcome.retry !== true || Date.now() >= Date.parse(since) + run.playbook.autoArchive.keepFailedWorkspaceMs;
        if (giveUp) run.workspaceArchive = "skipped";
        const text = `workspace ${run.workspaceId} not archived ${when}: ${outcome.reason}${giveUp ? "" : " (asked again on a later sweep)"}`;
        if (run.history.findLast((event) => event.type === "workspace_kept")?.detail !== text) engine.noteEvent(run, "workspace_kept", null, text, nowIso());
      })
      .catch((error: unknown) => console.error(`[playbooks] could not record the workspace archive of ${runId}:`, errorText(error)));
    if (!outcome.archived) console.error(`[playbooks] workspace of ${runId} kept: ${outcome.reason}`);
  }

  /**
   * An auto-archived run whose workspace archive was refused for a reason that can clear (an agent still running or waiting on a
   * permission, another run in it) is asked again every AUTO_ARCHIVE_RETRY_MS, for keep_failed_workspace after the run was archived;
   * then the refusal is final. A failed run held by keep_failed_workspace is handled by `autoArchiveFailedWorkspaces`.
   */
  private async retryAutoArchivedWorkspaces(): Promise<void> {
    const now = Date.now();
    let looked = 0;
    for (const candidate of this.store.list()) {
      if (looked >= AUTO_ARCHIVE_PER_TICK) break;
      if (!candidate.playbook.autoArchive.enabled || !candidate.playbook.workspace.archiveWithRun || !candidate.archivedAt || !candidate.workspaceCreated || candidate.workspaceArchive !== null) continue;
      if (!isTerminal(candidate.status) || isActive(candidate) || candidate.batch || isPipeline(candidate) || workspaceKeptUntil(candidate) !== null) continue;
      if (!candidate.history.some((event) => event.type === "run_auto_archived") || !candidate.history.some((event) => event.type === "workspace_kept" && event.at >= candidate.archivedAt!)) continue;
      if (now - (this.workspaceRetryTried.get(candidate.id) ?? 0) < AUTO_ARCHIVE_RETRY_MS) continue;
      looked += 1;
      this.workspaceRetryTried.set(candidate.id, now);
      const outcome = await this.archiveWorkspaceWithRun(candidate, "active").catch((error: unknown) => ({ archived: false, reason: `could not check: ${errorText(error)}`, retry: true }));
      await this.settleAutoWorkspace(candidate.id, outcome, candidate.archivedAt, "after the run was archived", () => "archived on a later sweep (auto_archive)", () => true);
    }
  }

  private async autoArchiveRun(candidate: Run): Promise<void> {
    const managerId = isManagerless(candidate) ? null : candidate.managerAgentId || null;
    if (managerId && this.busyManagers.has(managerId)) return;
    const manager = managerId ? (await this.api().agents.ref(managerId).refresh().catch(() => null))?.agent ?? null : null;
    if (manager && !manager.archivedAt && (manager.status === "running" || manager.status === "initializing" || manager.activeTurn || (manager.pendingPermissions?.length ?? 0) > 0)) return;
    const { workspaceArchived } = await this.archiveRunAndWorkspace(candidate.id, workspaceKeptUntil(candidate), true);
    // The manager goes only when the plugin made it (a restart_run takeOver may have made a human's agent the manager) and no other run uses it.
    const shared = this.store.list().some((other) => other.id !== candidate.id && !other.archivedAt && other.managerAgentId === managerId);
    let managerArchived = false;
    if (managerId && candidate.callerManagerId !== managerId && manager && !manager.archivedAt && manager.labels?.[MANAGER_LABEL] !== undefined && !shared) {
      managerArchived = await this.api().agents.ref(managerId).archive().then(() => true, (error: unknown) => {
        console.error(`[playbooks] could not archive the manager of ${candidate.id}:`, errorText(error));
        return false;
      });
    }
    await this.store.mutate(candidate.id, (run) => engine.noteEvent(run, "run_auto_archived", null, `archived ${Math.round(candidate.playbook.autoArchive.afterMs / 60_000)} min after it ended (auto_archive)${managerArchived ? ", with its manager" : ""}`, nowIso())).catch(() => undefined);
    const fresh = this.store.get(candidate.id) ?? candidate;
    await this.bus
      .emit("run.auto_archived", { ...runFieldsOf(fresh), managerArchived, workspaceArchived: workspaceArchived?.archived ?? false, workspaceReason: workspaceArchived && !workspaceArchived.archived ? workspaceArchived.reason : null }, { runId: candidate.id, source: "runs" })
      .catch((error: unknown) => console.error("[playbooks] could not emit run.auto_archived:", errorText(error)));
  }

  /**
   * archive_run: the panel's archive, for an agent. Idempotent. A run whose hand-off job is still
   * open in a pipeline (waiting or in a batch) is refused unless `force`: archiving hides it
   * while its result is still coming.
   */
  async archiveRunByAgent(runId: string, force: boolean): Promise<{ run: Run; already: boolean; workspaceArchived: { archived: boolean; reason: string } | null }> {
    const existing = this.store.get(runId);
    if (!existing) throw new UserError(`unknown run "${runId}"`);
    if (existing.archivedAt) return { run: existing, already: true, workspaceArchived: null };
    if (!force) {
      const open = this.store.list().flatMap((candidate) => candidate.jobs.filter((job) => candidate.id !== runId && job.fromRunId === runId && job.status === "open").map((job) => ({ job, at: candidate })));
      const pipelineJobs = open.filter(({ at }) => !at.batch);
      if (pipelineJobs.length > 0) {
        const where = pipelineJobs.map(({ job, at }) => `${job.id} at ${job.batches.map((r) => `batch ${r.runId}`).concat(job.waiting.map((w) => `stage "${w.stage}"`)).join(", ") || `pipeline ${at.id}`}`).join("; ");
        throw new UserError(`run ${runId} has a job that is not settled yet (${where}): wait for it to settle (settle_job, or the batch ends), or pass force: true to archive anyway`);
      }
    }
    const { workspaceArchived } = await this.archiveRunAndWorkspace(runId);
    return { run: this.store.get(runId)!, already: false, workspaceArchived };
  }

  /** Marks a finished run as seen by a human; an active run stays unseen (it can still change). */
  async markSeen(runId: string): Promise<string | null> {
    return this.store.mutate(runId, (run) => {
      if (!isActive(run)) run.seenAt ??= nowIso();
      return run.seenAt;
    });
  }

  /** Resolves an explicit cancel target, including the interval before a fan-out child has a run record. */
  runToCancel(runId: string): Run {
    const run = this.store.get(runId);
    if (run) return run;
    if (this.store.list().some((parent) => Object.values(parent.steps).some(
      (step) => step.status === "running" && step.fanout?.children.some((child) => child.runId === runId && child.status === "starting"),
    ))) {
      throw new UserError(`run "${runId}" is still starting. Retry cancel_run shortly.`);
    }
    throw new UserError(`unknown run "${runId}"`);
  }

  private async finishCancellation(runId: string): Promise<void> {
    await this.store.mutate(runId, (run) => { delete run.cancellationCleanup; }, { requirePersistence: true, finishCancellation: true });
  }

  /** `by` (e.g. "from the panel") tells the manager who canceled; null when the manager did it or is gone. */
  async cancelRun(runId: string, reason: string, by: string | null, options?: { expectedSeq?: number; skipAutomaticRetroBy?: string; trackCleanup?: boolean }): Promise<Run> {
    // Two callers targeting the main run must never turn into a second cancel of its after-tasks.
    const target = this.runToCancel(runId);
    const ended = isTerminal(target.status);
    const { expectedSeq, skipAutomaticRetroBy } = options ?? {};
    if (skipAutomaticRetroBy !== undefined && expectedSeq === undefined) throw new UserError("Skipping retro requires expectedSeq.");
    const skip = skipAutomaticRetroBy === undefined ? undefined : { actor: skipAutomaticRetroBy, expectedSeq: expectedSeq! };
    // Cascaded stops inherit durable cleanup only. Their own after-task policy still applies.
    const tracked = !!skip || options?.trackCleanup === true;
    const { effects, canceled, stops } = await this.store.mutate(runId, (current) => {
      if (ended !== isTerminal(current.status) || (expectedSeq !== undefined && expectedSeq !== current.seq) ||
          current.history.some((entry) => entry.seq > target.seq && entry.type === "run_restarted")) {
        throw new UserError("Cancellation target changed. Check get_run.");
      }
      if (current.cancellationCleanup) throw new UserError("Cancellation cleanup is still in progress.");
      if (skip && current.playbook.after.some((task) => task.id === "retro" && task.steps.some((id) => this.startingSteps.has(`${runId}/${id}`)))) {
        throw new UserError("A retrospective step is still starting. Check get_run.");
      }
      const openGates = current.version === HOSTED_RUN_VERSION ? new Set(current.gates.flatMap((gate) => (gate.status === "pending" ? [gate.id] : []))) : null;
      const effects = engine.cancelRun(current, reason, nowIso(), skip);
      const stops = openGates ? this.stopsOfCancel(current, effects, openGates) : [];
      if (tracked) {
        const childSeq: Record<string, number> = {};
        for (const state of Object.values(current.steps)) {
          if (!state.fanout || !effects.cancelAgents.includes(state.attempts.at(-1)?.agentId ?? "")) continue;
          const refill = engine.poolPassInFlight(state.fanout)?.runId;
          for (const id of [refill, ...state.fanout.children.map((child) => child.runId)]) {
            if (id) childSeq[id] = this.store.get(id)?.seq ?? 0;
          }
        }
        // The orders for agents on other hosts are saved in this same write (`stops`).
        const hosted = new Set(hostedAgentsOf(current).map(hostedKey));
        const here = (agents: AgentKey[]) => agents.filter((agent) => !hosted.has(agent));
        current.cancellationCleanup = { cancelAgents: here(effects.cancelAgents), archiveAgents: here(effects.archiveAgents), childSeq };
      }
      return { effects, canceled: current, stops };
    }, { requirePersistence: tracked });
    for (const stop of stops) if (!effects.cancelAgents.includes(hostedKey(stop)) && !effects.archiveAgents.includes(hostedKey(stop))) this.tryRemoteStop(runId, stop);
    // Cancellation is committed. A failed cleanup or notification must not turn it into a tool error.
    let cleaned = true;
    await this.applyEffects(runId, effects, tracked ? "commit" : undefined).catch((error: unknown) => {
      cleaned = false;
      console.error(`[playbooks] cancellation cleanup of ${runId} failed:`, errorText(error));
    });
    await this.admitQueued(runId).catch((error: unknown) => console.error(`[playbooks] admission after cancellation of ${runId} failed:`, errorText(error)));
    const run = this.store.get(runId) ?? canceled;
    if (by && !isPipeline(run) && run.managerAgentId) {
      try {
        if (this.hasActiveSibling(run) || await this.dismissQuestions(run.managerAgentId, `[playbooks] ${run.id} · The run was canceled ${by}. End your turn.`)) {
          await this.enqueue(runId, [
            run.status === "canceled"
              ? `The run was canceled ${by}: ${reason}. Tell the human${runningAfterTasks(run).length > 0 ? ", then run its after-tasks (they do not change the run's status)" : " and stop"}.`
              : `The after-tasks were canceled ${by}: ${reason}. The run stays ${run.status}. Tell the human and stop.`,
          ]);
          await this.deliver(runId);
        }
      } catch (error) {
        console.error(`[playbooks] could not notify the manager of canceled run ${runId}:`, errorText(error));
      }
    }
    if (tracked && cleaned) await this.finishCancellation(runId).catch((error: unknown) =>
      console.error(`[playbooks] could not clear cancellation cleanup for ${runId}:`, errorText(error)));
    // A restart after cleanup belongs to a different operation.
    const result = this.store.get(runId);
    return skip && result?.status !== "canceled" ? run : result ?? run;
  }

  /** Whether the parent run of a child is exempt from burn rate limiting: the child is too. */
  private parentExempt(parent: Run["parent"] | undefined): boolean {
    return parent ? this.store.get(parent.runId)?.quotaExempt === true : false;
  }

  /** The sticky "children follow my exemption" flag a child of `parent` carries on, so a later change reaches its own children too. */
  private inheritedExemptFlag(parent: Run["parent"] | undefined): { inheritChildExempt?: boolean } {
    return parent && this.store.get(parent.runId)?.inheritChildExempt ? { inheritChildExempt: true } : {};
  }

  /** What a child of `parent` starts with when the parent applies its manual priority to children (empty otherwise). */
  private inheritedPriority(parent: Run["parent"] | undefined): { priorityOverride?: number; inheritChildPriority?: boolean } {
    const owner = parent ? this.store.get(parent.runId) : undefined;
    return owner?.inheritChildPriority && owner.priorityOverride !== null ? { priorityOverride: owner.priorityOverride, inheritChildPriority: true } : {};
  }

  /** Every run below `run` (children, their children...), each once; a cycle or a chain deeper than 20 stops there. */
  private descendantsOf(run: Run): Run[] {
    const all = this.store.list();
    const seen = new Set<string>([run.id]);
    const out: Run[] = [];
    let level = [run.id];
    for (let depth = 0; depth < 20 && level.length > 0; depth++) {
      const next: string[] = [];
      for (const candidate of all) {
        if (candidate.parent && level.includes(candidate.parent.runId) && !seen.has(candidate.id)) {
          seen.add(candidate.id);
          out.push(candidate);
          next.push(candidate.id);
        }
      }
      level = next;
    }
    return out;
  }

  /**
   * Sets (or, with null, clears) the manual quota priority of a run (ADR 2026-11-23-run-quota-priority-override). `applyToChildren`
   * sets the sticky flag: true copies the priority onto every descendant now and onto the children the run starts later, false stops
   * inheriting (children keep theirs); undefined keeps the flag, and a run whose flag is on passes every change down. The pace plan is
   * looked at again at once. Throws on an unknown or archived run or a priority outside the playbook's range.
   */
  async setRunPriority(runId: string, priority: number | null, applyToChildren: boolean | undefined, by: string): Promise<{ run: Run; from: number | null; to: number | null; changed: boolean; cascaded: number }> {
    const existing = this.store.get(runId);
    if (!existing) throw new UserError(`unknown run "${runId}"`);
    if (existing.archivedAt) throw new UserError(`run ${runId} is archived`);
    try {
      engine.checkPriority(priority);
    } catch (error) {
      throw new UserError(errorText(error));
    }
    const note = `by ${by}`;
    const result = await this.store.mutate(runId, (current) => engine.setRunPriority(current, priority, applyToChildren, nowIso(), note));
    let run = this.store.get(runId)!;
    let cascaded = 0;
    if (run.inheritChildPriority) {
      for (const child of this.descendantsOf(run)) {
        const done = await this.store.mutate(child.id, (current) => {
          const out = engine.setRunPriority(current, priority, true, nowIso(), `from parent ${runId}`);
          return out.changed;
        });
        if (done) cascaded += 1;
      }
    }
    run = this.store.get(runId)!;
    if (result.changed || cascaded > 0) {
      await this.bus.emit("run.priority_changed", { ...runFieldsOf(run), from: result.from, to: priority, inheritChildren: run.inheritChildPriority, cascaded, by }, { runId, source: "runs" }).catch((error: unknown) => console.error("[playbooks] could not emit run.priority_changed:", errorText(error)));
      this.kickLimits();
    }
    return { run, from: result.from, to: priority, changed: result.changed || cascaded > 0, cascaded };
  }

  /**
   * Exempts a run from burn rate limiting, or puts it back under the limits (ADR 2026-11-23-run-quota-exempt-toggle). Exempt: any quota,
   * headroom, pace or cap hold is lifted at once and the ready steps start without waiting for the 15 s tick; the run keeps reserving its
   * cost. Not exempt: the limits apply again from its next step (a running step is never interrupted). `applyToChildren` sets the sticky
   * `inheritChildExempt` flag like the priority's: true copies the state onto every active descendant now, false stops following,
   * undefined keeps the flag (while on, every change is passed down again). Throws on an unknown, archived or finished run.
   */
  async setRunQuotaExempt(runId: string, exempt: boolean, applyToChildren: boolean | undefined, by: string): Promise<{ run: Run; from: boolean; to: boolean; changed: boolean; cascaded: number }> {
    const existing = this.store.get(runId);
    if (!existing) throw new UserError(`unknown run "${runId}"`);
    if (existing.archivedAt) throw new UserError(`run ${runId} is archived`);
    if (!isActive(existing)) throw new UserError(`run ${runId} is finished: its quota exemption cannot change`);
    const note = `by ${by}`;
    const result = await this.store.mutate(runId, (current) => engine.setRunExempt(current, exempt, applyToChildren, nowIso(), note));
    let run = this.store.get(runId)!;
    const touched = [runId];
    let cascaded = 0;
    if (run.inheritChildExempt) {
      for (const child of this.descendantsOf(run)) {
        if (!isActive(child) || child.archivedAt) continue;
        const done = await this.store.mutate(child.id, (current) => engine.setRunExempt(current, exempt, true, nowIso(), `from parent ${runId}`).changed);
        if (done) {
          cascaded += 1;
          touched.push(child.id);
        }
      }
    }
    run = this.store.get(runId)!;
    if (result.changed || cascaded > 0) {
      await this.bus.emit("run.quota_exempt_changed", { ...runFieldsOf(run), from: result.from, to: exempt, inheritChildren: run.inheritChildExempt, cascaded, by }, { runId, source: "runs" }).catch((error: unknown) => console.error("[playbooks] could not emit run.quota_exempt_changed:", errorText(error)));
      // Released at once: the exempt runs' holds are lifted (the same path as a step start) and the ready steps start now. The others' pace plan is read again.
      if (exempt) for (const id of touched) await this.rateCheck(this.store.get(id)!).catch((error: unknown) => console.error(`[playbooks] could not release the hold of exempt run ${id}:`, errorText(error)));
      void this.tick().catch((error) => console.error("[playbooks] tick after a quota exemption failed:", errorText(error)));
      this.kickLimits();
    }
    return { run, from: result.from, to: exempt, changed: result.changed || cascaded > 0, cascaded };
  }

  /**
   * Hard reset of the learned burn rate of a playbook, or of one step's duration (ADR 2026-11-24-burn-rate-naming-and-reset): the
   * erased data is gone and the playbook (or that step's estimate) is unpaced until measured again. Updates the live history and the
   * reservations at once, tells the event stream, and looks at the held runs again. Idempotent. Used by the panel and the reset_burn_rate tool.
   */
  async resetBurnRate(playbook: string, step: string | null, by: string): Promise<{ erased: Erased; at: string }> {
    if (!playbook.trim()) throw new UserError("playbook is required");
    const at = nowIso();
    const erased = this.costs.reset(playbook, step, at);
    await this.costs.save();
    if (step === null) {
      // The measures in flight were taken under the old definition: they would teach the history what the reset just erased.
      for (const [key, entry] of [...this.attemptUse]) if (entry.playbookId === playbook) this.attemptUse.delete(key);
    }
    for (const run of this.store.list()) {
      if (run.playbook.id !== playbook) continue;
      const reserved = this.reservedQuota.get(`run:${run.id}`);
      // No history, so no need: a reservation of the playbook (admitted runs, exempt ones too) shrinks to what is already spent.
      if (step === null && reserved) reserved.est = {};
    }
    this.refreshAdmittedNeeds();
    console.log(`[playbooks] burn rate of ${playbook}${step ? `/${step}` : ""} reset by ${by}: ${erased.entries} rows, ${erased.steps} attempts, ${Math.round(erased.ms / 1000)}s of agent time erased`);
    await this.bus.emit("quota.burn_rate_reset", { playbook, step, erased, by }, { runId: null, source: "runs" }).catch((error: unknown) => console.error("[playbooks] could not emit quota.burn_rate_reset:", errorText(error)));
    await this.releaseHolds().catch((error: unknown) => console.error("[playbooks] could not look at the holds after a burn rate reset:", errorText(error)));
    void this.tick().catch((error) => console.error("[playbooks] tick after a burn rate reset failed:", errorText(error)));
    this.kickLimits();
    return { erased, at };
  }

  /**
   * Burn rate reset by argument (the `reset_burn_rate` tool and the `quota.reset_burn_rate` RPC; ADR 2026-11-24-burn-rate-naming-and-reset):
   * exactly one of a playbook (with an optional step) or `all`. `all` resets every playbook of the history, one event each; returns the
   * per-playbook counts and their total.
   */
  async resetBurnRates(input: { playbook?: string | undefined; step?: string | undefined; all?: boolean | undefined }, by: string): Promise<{ erased: Erased; at: string; playbooks: Array<{ playbook: string; step: string | null; erased: Erased }> }> {
    const playbook = input.playbook?.trim() || undefined;
    const step = input.step?.trim() || undefined;
    if (input.all) {
      if (playbook || step) throw new UserError("pass either all: true or a playbook (with an optional step), not both");
      const playbooks: Array<{ playbook: string; step: string | null; erased: Erased }> = [];
      let at = nowIso();
      for (const id of this.costs.playbookIds()) {
        const result = await this.resetBurnRate(id, null, by);
        at = result.at;
        playbooks.push({ playbook: id, step: null, erased: result.erased });
      }
      const erased = playbooks.reduce<Erased>((sum, item) => ({ entries: sum.entries + item.erased.entries, steps: sum.steps + item.erased.steps, ms: sum.ms + item.erased.ms }), { entries: 0, steps: 0, ms: 0 });
      return { erased, at, playbooks };
    }
    if (!playbook) throw new UserError("pass a playbook (with an optional step), or all: true");
    if (step && !playbook) throw new UserError("a step needs its playbook");
    const result = await this.resetBurnRate(playbook, step ?? null, by);
    return { ...result, playbooks: [{ playbook, step: step ?? null, erased: result.erased }] };
  }

  /**
   * `dismiss_finding` (ADR 2026-11-23-dismiss-finding): records on the run that a review finding of a PR is dismissed, with the rationale.
   * The guardrails (severity and category required, no P1, no security/auth/secrets/IAM/migration) are enforced here. Idempotent per PR
   * and signature. Throws on an unknown or archived run.
   */
  async dismissFinding(runId: string, input: { pr: string; file: string; text: string; severity: string; category: string; rationale: string }, by: string): Promise<{ run: Run; entry: DismissedFinding; changed: boolean }> {
    const existing = this.store.get(runId);
    if (!existing) throw new UserError(`unknown run "${runId}"`);
    if (existing.archivedAt) throw new UserError(`run ${runId} is archived`);
    const pr = normalizePr(input.pr);
    const file = normalizeFindingFile(input.file);
    if (!pr) throw new UserError("pr is required");
    if (!file) throw new UserError("file is required");
    if (!normalizeFindingText(input.text)) throw new UserError("the finding text is empty once normalised: pass the finding as the reviewer wrote it");
    if (input.rationale.trim().length < MIN_RATIONALE) throw new UserError(`rationale is required (at least ${MIN_RATIONALE} characters): say why the finding does not need a change`);
    const refusal = dismissRefusal(input.severity, input.category);
    if (refusal) throw new UserError(`not dismissed: ${refusal}. Leave it to a human (ask, or open a gate).`);
    const entry = { pr, signature: findingSignature(file, input.text), file, text: input.text.trim().slice(0, 1000), severity: input.severity.trim(), category: input.category.trim(), rationale: input.rationale.trim(), by };
    const result = await this.store.mutate(runId, (current) => engine.dismissFinding(current, entry, nowIso()));
    const run = this.store.get(runId)!;
    if (result.changed) {
      await this.bus.emit("finding.dismissed", { ...runFieldsOf(run), pr, signature: entry.signature, file, severity: entry.severity, category: entry.category, rationale: entry.rationale, by }, { runId, source: "runs" }).catch((error: unknown) => console.error("[playbooks] could not emit finding.dismissed:", errorText(error)));
    }
    return { run, entry: result.entry, changed: result.changed };
  }

  /** `list_dismissed_findings`: the findings dismissed for a PR across every run (the oldest record of a signature wins), newest first. */
  dismissedFindings(pr: string): DismissedFinding[] {
    const key = normalizePr(pr);
    const seen = new Map<string, DismissedFinding>();
    for (const run of this.store.list()) {
      for (const entry of run.dismissedFindings ?? []) {
        if (entry.pr !== key) continue;
        const known = seen.get(entry.signature);
        if (!known || entry.at < known.at) seen.set(entry.signature, entry);
      }
    }
    return [...seen.values()].sort((a, b) => b.at.localeCompare(a.at));
  }

  /**
   * Pauses the run from the panel (drain). Running steps finish their turn; their reports wait.
   * A manager in the middle of a turn is told, so it stops starting steps; an idle one is left alone.
   */
  async pauseRun(runId: string): Promise<Run> {
    const changed = await this.store.mutate(runId, (current) => engine.pauseRun(current, nowIso()));
    const run = this.store.get(runId)!;
    if (changed && this.busyManagers.has(run.managerAgentId)) {
      await this.api()
        .agents.ref(run.managerAgentId)
        .send(
          `[playbooks] ${run.id} · A human paused the run from the panel. start_step is refused until they resume it; running steps finish their current turn and their reports reach you on resume. Leave this run paused. Other runs can proceed.`,
          { activeTurnBehavior: "steer" },
        )
        .catch((error) => console.error(`[playbooks] could not tell the manager of ${runId} about the pause:`, errorText(error)));
    }
    return run;
  }

  /** Lifts the pause and wakes the manager with everything that queued up meanwhile. */
  async resumeRun(runId: string): Promise<Run> {
    const changed = await this.store.mutate(runId, (current) => {
      const safetyStop = current.providerSafetyStop;
      const resumed = engine.resumeRun(current, nowIso());
      if (resumed && safetyStop && !isManagerless(current)) {
        const agent = safetyStop.stepId ? `step "${safetyStop.stepId}"` : "the previous manager turn";
        current.inbox.unshift(`[playbooks] ${runId} · The provider interrupted ${agent} for safety review. Inspect the saved run state and outstanding findings before proceeding. Preserve the existing review and QA gates.`);
      }
      return resumed;
    });
    // Slots freed while paused went to other runs; this run may take one now.
    await this.admitQueued();
    // Script steps that finished during the pause complete now; their wake-ups join the others.
    await this.settleScripts(runId);
    if (changed) {
      const run = this.store.get(runId)!;
      const ready = engine.readySteps(run);
      await this.enqueue(runId, [
        `A human resumed the run from the panel.`,
        run.inbox.length > 0 ? "What happened while it was paused follows." : "",
        isTerminal(run.status) ? "" : `Ready: ${engine.readyList(run, ready) || "none"}.${engine.readyForManager(run).length ? " Start the ones that do not start by themselves with start_step (request_gate for a gate)." : ""}`,
      ].filter(Boolean));
      // The resume note goes first, then the wake-ups held during the pause.
      await this.store.mutate(runId, (current) => {
        const note = current.inbox.pop();
        if (note) current.inbox.unshift(note);
      });
      await this.deliver(runId);
    }
    return this.store.get(runId)!;
  }

  private async failRun(runId: string, reason: string): Promise<void> {
    const effects = await this.store.mutate(runId, (current) => this.withStops(current, engine.failRun(current, reason, nowIso())));
    await this.applyEffects(runId, effects);
    await this.admitQueued(runId);
  }

  /** Sends a follow-up to the current attempt's agent, in the same conversation. While paused, only a human may. `claimed`: called by `nudgeBesideHosts`. */
  async nudgeStep(runId: string, stepId: string, message: string, byHuman = false, model?: ModelChoice, claimed = false): Promise<{ agentId: string; target: string } | void> {
    if (!claimed && this.store.get(runId)?.version === HOSTED_RUN_VERSION) return this.nudgeBesideHosts(runId, stepId, message, byHuman, model);
    const run = this.store.get(runId);
    if (!run) throw new UserError(`unknown run "${runId}"`);
    guardPlanning(run, stepId);
    if (!byHuman && isPaused(run)) throw new UserError(`run ${run.id} is paused by a human: wait until it is resumed. End your turn.`);
    const state = run.steps[stepId];
    const attempt = state?.attempts.at(-1);
    if (!state || !attempt) throw new UserError(`step "${stepId}" has no attempt to nudge`);
    if (isAgentlessAttempt(attempt.agentId)) throw new UserError(`step "${stepId}" is a ${isScriptAttempt(attempt.agentId) ? "script" : isFanoutAttempt(attempt.agentId) ? "fan-out" : "hand-off"} step: there is no agent to nudge`);
    if (!isStepLive(run, stepId)) throw new UserError(`step "${stepId}" can no longer change: run ${run.id} is ${run.status}`);
    if (engine.requireReview(run, stepId, nowIso(), true)) {
      throw new UserError("Unreviewed implementation instructions. Include them in a fresh plan review.");
    }
    if (model) return this.moveStep(runId, stepId, message, await this.checkModel(model), attempt);
    if (state.status === "reported") {
      // The agent works again: its next turn end reports again (after a timeout, its report replaces the timeout failure).
      await this.store.mutate(runId, (current) => {
        const live = current.steps[stepId]?.attempts.at(-1);
        if (current.planningOnly && (live?.n !== attempt.n || live.agentId !== attempt.agentId)) throw new UserError("Planning only: stale nudge");
        engine.reopenAttempt(current, stepId, nowIso());
      });
      this.armTimeout(this.store.get(runId)!, stepId);
    } else if (state.status !== "running") {
      const ask = run.gates.find((gate) => gate.kind === "ask" && gate.stepId === stepId && gate.status === "pending");
      if (ask) throw new UserError(`step "${stepId}" asks (${ask.id}): answer it through its ask with resume, never with nudge_step`);
      throw new UserError(`step "${stepId}" is ${state.status}; only a running or reported step can be nudged`);
    }
    engine.requireReview(this.store.get(runId)!, stepId, nowIso(), true);
    this.guardDispatch(runId, stepId, attempt.agentId, attempt.n);
    await this.api().agents.ref(attempt.agentId).send(message, { activeTurnBehavior: "steer" });
  }

  /** `nudgeStep` in a run with a step on another host: this step may be the one, or may share a checkout with it. */
  private async nudgeBesideHosts(runId: string, stepId: string, message: string, byHuman: boolean, model?: ModelChoice): Promise<{ agentId: string; target: string } | void> {
    const claim = this.claimCheckout(`${runId}/${stepId}`);
    try {
      const run = this.store.get(runId)!;
      const state = run.steps[stepId];
      if (state?.status === "reported" && isStepLive(run, stepId)) await this.guardSharedCheckout(runId, stepId, claim, `Nudge "${stepId}"`);
      if (state?.attempts.at(-1)?.host) return await this.nudgeRemoteStep(runId, stepId, message, byHuman, model);
      return await this.nudgeStep(runId, stepId, message, byHuman, model, true);
    } finally {
      this.releaseCheckout(claim);
    }
  }

  /** `nudgeStep` for a step on another host. */
  private async nudgeRemoteStep(runId: string, stepId: string, message: string, byHuman: boolean, model?: ModelChoice): Promise<{ agentId: string; target: string } | void> {
    const run = this.store.get(runId)!;
    if (!byHuman && isPaused(run)) throw new UserError(`run ${run.id} is paused by a human: wait until it is resumed. End your turn.`);
    const state = run.steps[stepId]!;
    const attempt = state.attempts.at(-1)!;
    const host = attempt.host!;
    const agent = attemptAgent(attempt);
    if (isUnstartedAttempt(attempt.agentId)) throw new UserError(`step "${stepId}" has no agent to nudge: it could not start on its host. Apply its failure with complete_step`);
    if (!isStepLive(run, stepId)) throw new UserError(`step "${stepId}" can no longer change: run ${run.id} is ${run.status}`);
    const onItsWay = () => new UserError(`step "${stepId}": the last message to its agent is still on its way to host "${host.serverId}": try again in a minute`);
    if (state.status === "running" && attempt.owed) throw onItsWay();
    if (attempt.waiting && !model) throw new UserError(`step "${stepId}" waits for tokens until ${attempt.waiting.until}: the plugin restarts it by itself then. To go on now, nudge it with another model`);
    // Before the attempt is reopened: an unreachable host changes nothing.
    const api = await this.hosts.api(host).catch((error: unknown) => {
      throw new UserError(errorText(error));
    });
    while (this.remoteEnds.has(agent)) await this.remoteEnds.get(agent);
    const live = this.store.get(runId)?.steps[stepId];
    const last = live?.attempts.at(-1);
    // Its turn was recorded meanwhile: the nudge applies to what the step is now.
    if (live?.status !== state.status || last?.n !== attempt.n || attemptAgent(last) !== agent) return this.nudgeRemoteStep(runId, stepId, message, byHuman, model);
    if (model) return this.moveRemoteStep(runId, stepId, message, await this.checkModelOn(host, model), attempt);
    const before = state.status === "reported" ? structuredClone(attempt) : null;
    if (!before && state.status !== "running") {
      const ask = run.gates.find((gate) => gate.kind === "ask" && gate.stepId === stepId && gate.status === "pending");
      if (ask) throw new UserError(`step "${stepId}" asks (${ask.id}): answer it through its ask with resume, never with nudge_step`);
      throw new UserError(`step "${stepId}" is ${state.status}; only a running or reported step can be nudged`);
    }
    const saved = await this.store.mutate(runId, (current) => {
      // The end of its turn is being recorded since: the nudge applies to what the step is then.
      if (this.remoteEnds.has(agent)) return false;
      // Another nudge was faster: what it saved would be lost.
      if (current.steps[stepId]?.status === "running" && current.steps[stepId]!.attempts.at(-1)?.owed) throw onItsWay();
      // The agent works again: its next turn end reports again (after a timeout, its report replaces the timeout failure).
      if (before) engine.reopenAttempt(current, stepId, nowIso());
      const reopened = engine.currentAttempt(current, stepId)!;
      if (current.steps[stepId]!.status !== "running" || attemptAgent(reopened) !== agent) throw new UserError(`step "${stepId}" changed meanwhile: look at it again`);
      // It is to go on: a stop its host has not confirmed is no longer wanted.
      this.withdrawnStops.add(agent);
      this.dropRemoteStop(current, agent);
      this.owe(runId, stepId, reopened, `${message}\n\n${REMOTE_RESULT_RULE}`);
      return true;
    });
    if (!saved) return this.nudgeRemoteStep(runId, stepId, message, byHuman, model);
    if (before) this.armTimeout(this.store.get(runId)!, stepId);
    const ref = api.agents.ref(attempt.agentId);
    try {
      await this.sendOwed(runId, stepId, host, { id: attempt.agentId, send: (text) => ref.send(text, { activeTurnBehavior: "steer" }) });
    } catch (error) {
      const why = hostFailure(host, "did not take the message", error);
      // It is saved: whoever follows the agent finds out whether it arrived.
      if (!neverSent(error) && !refusedByHost(error)) throw new UserError(`${why}. The plugin looks whether the message arrived and sends it again if not: do not repeat it`);
      // The message surely is not there: the step is what it was.
      const { owed } = this.store.get(runId)!.steps[stepId]!.attempts.at(-1)!;
      if (before) {
        await this.store.mutate(runId, (current) => engine.closeAttemptAgain(current, stepId, before, "the message could not be sent", nowIso()));
        this.clearTimeout(agent);
      } else if (owed) await this.clearOwed(runId, stepId, owed);
      throw new UserError(why);
    } finally {
      // Also after an error that does not tell whether the message arrived. Ends by itself when the step does not run.
      this.watchRemoteStep(runId, stepId, agent);
    }
  }

  /**
   * nudge_step with a model: an agent cannot change provider or model, so a new agent on that model
   * takes over the same attempt (no retry used), started with the attempt's prompt and the message.
   * The old agent is archived. Used when the step's provider is out of tokens and no fallback is left.
   */
  private async moveStep(runId: string, stepId: string, message: string, model: ModelChoice, previous: Attempt): Promise<{ agentId: string; target: string }> {
    const run = this.store.get(runId)!;
    const step = engine.stepDef(run, stepId);
    if (step.kind !== "agent" || !step.role) throw new UserError(`step "${stepId}" is not an agent step: it has no model`);
    const state = run.steps[stepId]!;
    const attempt = state.attempts.at(-1)!;
    if (run.planningOnly && (attempt?.n !== previous.n || attempt.agentId !== previous.agentId)) throw new UserError("Planning only: stale model move");
    if (state.status !== "running" && state.status !== "reported") throw new UserError(`step "${stepId}" is ${state.status}; only a running or reported step can move to another model (start_step takes model too)`);
    if (attempt.report) throw new UserError(`step "${stepId}" attempt ${attempt.n} already reported ${attempt.report.outcome}: call complete_step (or nudge_step without model)`);
    const config = await this.stepAgentConfig(run, step, isManagerless(run) ? MANAGERLESS_STEP_TOOL_NAMES : STEP_TOOL_NAMES, model);
    const role = run.playbook.roles[step.role]!;
    await verifyResources(role, engine.workDir(run));
    guardPlanning(this.store.get(runId)!, stepId);
    const agent = await this.createStepAgent(run, stepId, attempt.n,
      withCodexQuestionGuidance({ ...config, systemPrompt: stepSystemPrompt(run.playbook, step, role, run) }),
      `${run.playbook.title} · ${role.title} #${attempt.n}`);
    const oldAgent = attempt.agentId;
    await this.replaceAttemptAgent(runId, stepId, attempt, agent.id, current => {
      engine.moveAttempt(current, stepId, { agentId: agent.id, target: config.provider ?? "", now: nowIso() });
    });
    const handover = `A previous agent of this attempt (agent ${oldAgent}, on ${attempt.target || "another model"}) stopped before reporting; you take over on ${config.provider}. Check what it already did (git log, git status, the PRs) before redoing work. Its conversation can be read with read_agent_conversation.`;
    const prompt = [attempt.prompt, handover, message.trim() ? `Message from the Playbook Manager:\n${message.trim()}` : ""].filter(Boolean).join("\n\n");
    engine.requireReview(this.store.get(runId)!, stepId, nowIso(), true);
    this.guardDispatch(runId, stepId, agent.id, attempt.n);
    await agent.send(withPreamble(prompt, this.store.get(runId)!));
    this.armTimeout(this.store.get(runId)!, stepId);
    if (oldAgent !== agent.id) await this.archiveStepAgent(oldAgent);
    return { agentId: agent.id, target: config.provider ?? "" };
  }

  /** `moveStep` for a step on another host: the new agent runs there too. */
  private async moveRemoteStep(runId: string, stepId: string, message: string, model: ModelChoice, previous: Attempt): Promise<{ agentId: string; target: string }> {
    const run = this.store.get(runId)!;
    const step = engine.stepDef(run, stepId);
    const state = run.steps[stepId]!;
    const attempt = state.attempts.at(-1)!;
    if (state.status !== "running" && state.status !== "reported") throw new UserError(`step "${stepId}" is ${state.status}; only a running or reported step can move to another model (start_step takes model too)`);
    if (attempt.n !== previous.n || attempt.agentId !== previous.agentId || attempt.prompts !== previous.prompts) throw new UserError(`step "${stepId}" changed meanwhile: look at it again`);
    if (attempt.report) throw new UserError(`step "${stepId}" attempt ${attempt.n} already reported ${attempt.report.outcome}: call complete_step (or nudge_step without model)`);
    const host = attempt.host!;
    const [primary] = await this.stepCandidates(run, step);
    const config = await this.hosts.repeatable(host, (api) => this.remoteStepConfig(run, step, api, primary!, model));
    const agent = await this.createRemoteStepAgent(run, step, host, attempt.n, config);
    const oldAgent = attempt.agentId;
    await this.replaceAttemptAgent(runId, stepId, attempt, agent.id, current => {
      this.unchangedAttempt(current, stepId, attempt, ["running", "reported"]);
      this.planRemoteStop(current, oldAgent, host, true);
      engine.moveAttempt(current, stepId, { agentId: agent.id, target: config.provider ?? "", now: nowIso() });
      const handover = `A previous agent of this attempt (agent ${oldAgent}, on ${attempt.target || "another model"}) stopped before reporting; you take over on ${config.provider}. Check what it already did (git log, git status, the PRs) before redoing work.`;
      this.owe(runId, stepId, engine.currentAttempt(current, stepId)!, [attempt.prompt, handover, message.trim() ? `Message from the Playbook Manager:\n${message.trim()}` : "", REMOTE_RESULT_RULE].filter(Boolean).join("\n\n"));
    });
    await this.takeOverRemoteStep(runId, stepId, host, oldAgent, agent);
    return { agentId: agent.id, target: config.provider ?? "" };
  }

  /** The agent that already replaced `oldAgent` in the attempt gets its prompt, once the old one stopped. */
  private async takeOverRemoteStep(runId: string, stepId: string, host: StepHost, oldAgent: string, agent: { id: string; send(text: string): Promise<unknown> }): Promise<void> {
    const { n, target } = this.store.get(runId)!.steps[stepId]!.attempts.at(-1)!;
    try {
      await this.quietRemoteAgents(runId, stepId, host, [{ agentId: oldAgent, host }]);
    } catch (error) {
      if (this.disposed) throw error;
      await this.stopRemoteAgent(agent.id, { host, runId }, true);
      await this.failRemoteStep(runId, stepId, agentKey(agent.id, host.serverId), errorText(error));
      throw new UserError(`step "${stepId}" attempt ${n} failed: ${errorText(error)}`);
    }
    await this.stopRemoteAgent(oldAgent, { host, runId }, true);
    try {
      await this.sendOwed(runId, stepId, host, agent);
    } catch (error) {
      const why = hostFailure(host, "did not take the step's prompt", error);
      if (neverSent(error) || refusedByHost(error)) await this.failRemoteStep(runId, stepId, agentKey(agent.id, host.serverId), why);
      throw new UserError(`step "${stepId}" attempt ${n}, moved to ${target}: ${why}`);
    } finally {
      this.armTimeout(this.store.get(runId)!, stepId);
      this.watchRemoteStep(runId, stepId, agentKey(agent.id, host.serverId));
    }
  }

  /**
   * Starts a manual after-task, from the panel or, when the human asks in chat, the
   * start_after_task tool (`by` is that agent). The manager is woken to run it, unless it
   * is the caller: it reads the ready steps in the tool result.
   */
  async startAfterTask(runId: string, taskId: string, by: string | null = null): Promise<Run> {
    const run = this.store.get(runId);
    if (!run) throw new UserError(`unknown run "${runId}"`);
    if (!isManagerless(run)) {
      const manager = await this.api().agents.ref(run.managerAgentId).refresh().catch(() => null);
      if (!manager || manager.agent.archivedAt) throw new UserError("this run's Playbook Manager no longer exists");
    }
    const busy = this.workspaceConflict(run.workspaceId, run.playbook.isolation.mode === "worktree", run.id);
    if (busy) throw new UserError(`this workspace has another active run (${busy.id}); wait for it to end`);
    const effects = await this.store.mutate(runId, (current) => engine.startAfterTask(current, taskId, nowIso()));
    if (isManagerless(run)) {
      await this.admitQueued(runId);
      return this.store.get(runId)!;
    }
    if (by === run.managerAgentId) return this.store.get(runId)!;
    const who = by ? `Agent ${by} started the after-task "${taskId}" at the human's request.` : `A human started the after-task "${taskId}" from the panel.`;
    if (this.managerNeeded(this.store.get(runId)!)) {
      await this.enqueue(runId, [who, ...effects.notes]);
      await this.deliver(runId);
    }
    return this.store.get(runId)!;
  }

  /**
   * Reopens a finished (or archived) run from a step, from the panel or the restart_run tool.
   * Same workspace and branch, unless the workspace is gone or busy: then `workspaceId` names another workspace of the project to move the run to. With `takeOver`, that agent (the restart_run caller, in the
   * run's workspace) becomes the manager. Otherwise the manager stays when it still exists,
   * and a new Playbook Manager is created in the run's workspace when it does not. Refused
   * when the workspace has another active run or a concurrency slot the restarted run would
   * hold is taken.
   */
  async restartRun(
    runId: string,
    stepId: string,
    comment: string | null,
    by: string | null,
    via: "panel" | "agent" = "panel",
    takeOver?: { id: string; workspaceId: string | null },
    workspaceId?: string,
    model?: ModelChoice,
    refresh?: { reason: string },
  ): Promise<{ run: Run; newManager: boolean; refreshed?: RefreshResult }> {
    const run = this.store.get(runId);
    if (!run) throw new UserError(`unknown run "${runId}"`);
    if (run.planningOnly && (refresh || takeOver || (workspaceId && workspaceId !== run.workspaceId) ||
      (via === "agent" && by !== run.managerAgentId) || stepId !== run.planningOnly.investigation)) {
      throw new UserError("Planning only. Restart the pinned investigation in place under its owner.");
    }
    if (model) {
      const kind = run.playbook.steps.find((step) => step.id === stepId);
      if (kind && (kind.kind !== "agent" || !kind.role)) throw new UserError(`step "${stepId}" is not an agent step: model only applies to an agent step`);
      const host = kind && stepHost(kind);
      model = host ? await this.checkModelOn(host, model) : await this.checkModel(model);
    }
    const blocker = restartBlocker(run, stepId);
    if (blocker) throw new UserError(blocker);
    if (isPipeline(run)) throw new UserError(`run ${run.id} is a singleton pipeline: it is not restarted; the next hand-off starts a new one`);
    if (run.batch) throw new UserError(`run ${run.id} is a batch of pipeline ${run.batch.pipelineId}: a failed batch's jobs ride the stage's next batch (or fail, past its retries)`);
    if (run.playbook.startClaim) {
      await this.loadLaunchJobs();
      await this.withStartClaim(run.projectId, run.playbook, run.inputs, run.id, false, async () => undefined);
    }
    const link = run.parent;
    const owner = link && this.store.get(link.runId);
    const bounded = owner && link && owner.playbook.steps.find(step => step.id === link.stepId)?.fanout?.admission;
    const readmit = (current: Run) => {
      const item = engine.findFanoutItem(current, runId);
      if (!item?.current || item.stepId !== link?.stepId || item.child.key !== link.key ||
          isTerminal(current.status) || isPaused(current))
        throw new UserError("The original bounded fan-out no longer authorizes this child.");
      const state = current.steps[item.stepId]!.fanout!;
      if (!state.admissionLimit || engine.poolPassInFlight(state) || (engine.isChildDone(item.child) &&
          state.children.filter(child => !engine.isChildDone(child)).length >= state.admissionLimit))
        throw new UserError(`fan-out "${item.stepId}" cannot readmit "${item.child.key}" while a refill runs or all slots are held`);
      return item.stepId;
    };
    if (owner && bounded) readmit(owner);
    const origin = await this.workspaceOf(run.workspaceId);
    const active = (inWorkspace: string) => this.workspaceConflict(inWorkspace, run.playbook.isolation.mode === "worktree", run.id);
    const busy = active(run.workspaceId);
    let move: { id: string; dir: string; branch: string | null } | null = null;
    if (workspaceId && workspaceId !== run.workspaceId) {
      const target = await this.workspaceOf(workspaceId);
      if (!target) throw new UserError(`workspace ${workspaceId} does not exist (list_workspaces shows the ones that do; create_workspace makes one)`);
      if (target.projectId !== run.projectId) throw new UserError(`workspace ${workspaceId} belongs to another project than run ${run.id} (${run.projectId}): pick a workspace of the same project`);
      const there = active(workspaceId);
      if (there) throw new UserError(`workspace ${workspaceId} already has an active run (${there.id}); one active run per workspace`);
      const dir = target.workspaceDirectory;
      if (!dir) throw new UserError(`workspace ${workspaceId} has no directory`);
      move = { id: workspaceId, dir, branch: (await currentRef(dir)) ?? run.branch };
    } else if (!origin || busy) {
      const why = !origin ? `its workspace (${run.workspaceId}, ${run.workspaceDir}) no longer exists` : `its workspace (${run.workspaceId}) has another active run (${busy!.id}); one active run per workspace`;
      throw new UserError(`run ${run.id} cannot restart in place: ${why}. Pass workspaceId (an existing workspace of the same project with no active run; create_workspace makes one) to restart it there with its completed steps kept${busy ? `, or wait for ${busy.id} to end` : ""}.`);
    }
    const homeId = move?.id ?? run.workspaceId;
    if (takeOver && takeOver.workspaceId !== homeId) {
      const caller = takeOver.workspaceId && await this.lookupWorkspace(takeOver.workspaceId);
      if (!caller || caller.projectId !== run.projectId) throw new UserError("Only a conversation in this project can take over the run.");
    }
    // Dry run: the restarted run must fit in the concurrency slots it would hold.
    const trial = structuredClone(run);
    engine.restartRun(trial, stepId, { comment, by, now: nowIso() });
    const runs = [...this.store.list().filter((other) => other.id !== run.id), trial];
    const limits: Array<[string, number]> = [];
    if (trial.playbook.concurrency !== undefined) limits.push([trial.playbook.id, trial.playbook.concurrency]);
    for (const [prefix, block] of Object.entries(trial.playbook.blocks)) {
      if (block.concurrency !== undefined && holdsBlock(trial, prefix)) limits.push([block.playbook, block.concurrency]);
    }
    for (const [playbookId, limit] of limits) {
      const holders = slotHolders(runs, run.projectId, playbookId);
      if (holders.length > limit) {
        throw new UserError(`"${playbookId}" allows ${limit} active run(s) in this project; held by: ${holders.filter((id) => !id.startsWith(run.id)).join(", ")}. Try again once one ends.`);
      }
    }
    // refresh: the scripts and definition are re-read first; when that fails nothing was restarted.
    const refreshed = refresh ? await this.refreshScripts(runId, refresh.reason, by ?? "restart_run") : undefined;
    const managerless = isManagerless(run);
    // A run with no manager (manager.mode: none) is restarted by the plugin: no manager is woken, created or taken over.
    if (managerless) takeOver = undefined;
    const movingDedicated = move && run.callerManagerId !== run.managerAgentId;
    const manager = managerless || takeOver || movingDedicated ? null : await this.api().agents.ref(run.managerAgentId).refresh().catch(() => null);
    // A caller can keep managing the run after its execution workspace changes.
    const managerGone = !managerless && !takeOver && (Boolean(movingDedicated) || !manager || Boolean(manager.agent.archivedAt));
    // Re-arm the guard before creating a replacement manager or reopening the run.
    if (run.planningOnly && (managerGone || run.managerAgentId !== run.planningOnly.actor)) {
      throw new UserError("Planning only: the original manager is unavailable");
    }
    const worktree = await this.ensureWorktree(run, move?.dir ?? run.workspaceDir);
    // The original manager was archived (which also archives its runs): a new one takes over.
    // It is created without a prompt, so it cannot look for the run before the run is its own.
    const replacement = managerGone ? await this.createReplacementManager(homeId, run.playbook) : null;
    // A pending after-task (held, not started) is canceled by the restart: its quota reservation goes with it, the run's own check makes a new one.
    if (runningAfterTasks(run).length > 0) this.reservedQuota.delete(`run:${runId}`);
    // Serialize with delivery. Discard only undelivered stop notices for the superseded run.
    const reopen = () => this.store.mutate(runId, (current) => {
      current.inbox = current.inbox.filter((line) =>
        !line.startsWith(`[playbooks] ${runId} · The run was canceled `) &&
        !line.startsWith(`[playbooks] ${runId} · The after-tasks were canceled `));
      const fx = engine.restartRun(current, stepId, { comment, by, now: nowIso(), model: model ?? null });
      if (worktree) current.worktree = worktree;
      if (move) {
        engine.moveRun(current, move, nowIso());
      }
      if (current.planningOnly && (current.managerAgentId !== current.planningOnly.actor || this.store.get(runId)?.seq !== run.seq)) {
        throw new UserError("Planning only: run changed while restarting");
      }
      const newManager = takeOver ?? replacement;
      if (takeOver) current.callerManagerId = takeOver.id;
      if (newManager && newManager.id !== current.managerAgentId) {
        current.managerAgentId = newManager.id;
        current.managerWatch.sessionReloadAt = null;
      }
      return fx;
    });
    const effects = await this.managerOperation(runId, () => this.withStartClaim(run.projectId, run.playbook, run.inputs, run.id, false, async () => {
      if (!owner || !bounded) return reopen();
      // Reacquire the original slot under the same lock as live additions and refill results.
      // A restart interrupted between writes is reconciled by syncFanout on the next tick.
      return this.store.mutate(owner.id, async (current) => {
        const stepId = readmit(current);
        const fx = await reopen();
        engine.syncFanout(current, stepId, { now: nowIso(), nowMs: Date.now(), runOf: id => this.store.get(id), reserved: id => this.isReservedRun(id), startTimeoutMs: FANOUT_START_TIMEOUT_MS });
        return fx;
      });
    }));
    // A restarted run under a burn rate limit is held at once (visible as held, in the queue by priority), not when its first step tries to start.
    await this.rateCheck(this.store.get(runId)!).catch((error: unknown) => console.error(`[playbooks] could not check the rate limits of restarted run ${runId}:`, errorText(error)));
    await this.admitQueued(runId);
    const ready = engine.readySteps(this.store.get(runId)!);
    const who = via === "panel" ? `A human${by ? ` (${by})` : ""} restarted the run from "${stepId}" via the panel` : `Agent ${by ?? "(unknown)"} restarted the run from "${stepId}"`;
    const lines = [
      `${who}${comment ? `: "${comment}"` : ""}.`,
      ...effects.notes,
      `Completed steps before it keep their outputs (get_run with view "full" shows them). Carry on as usual: start ${ready.length === 1 ? "the ready step" : "the ready steps"} with start_step (or request_gate for a gate).`,
    ];
    if (takeOver) {
      // The caller reads the ready steps in the tool result; nothing to wake.
    } else if (replacement) {
      const current = this.store.get(runId)!;
      await replacement.send(`${managerTakeover(current, ready, move ? `restarted in workspace ${move.id} (${move.dir}), moved from ${run.workspaceId}` : "restarted after its previous manager was archived")}\n\n[playbooks] ${lines.join(" ")}`);
    } else {
      await this.enqueue(runId, lines);
      await this.deliver(runId);
    }
    return { run: this.store.get(runId)!, newManager: replacement !== null || (takeOver !== undefined && takeOver.id !== run.managerAgentId), ...(refreshed ? { refreshed } : {}) };
  }

  /** The workspace from the shared lookup (one cached list for every id), or null when a fresh list does not have it: safe to act on as "gone". Rejects when the daemon cannot be asked, as `ref().refresh()` did. */
  lookupWorkspace(workspaceId: string) {
    return this.workspaces.get(workspaceId, { confirm: true });
  }

  /**
   * A registered project's root checkout, standing in for a workspace when the project has none (the Run Playbook form lists
   * every project of the registry). The id and root come from the panel: they must match a project of the daemon's registry.
   */
  async projectCheckout(project: { id: string; root: string }): Promise<{ id: string; projectId: string; projectRootPath: string; workspaceDirectory: string }> {
    const { projects } = await this.api().projects.list();
    const known = projects.find((candidate) => candidate.projectId === project.id && candidate.projectRootPath === project.root);
    if (!known) throw new UserError("project not found");
    return { id: "", projectId: known.projectId, projectRootPath: known.projectRootPath, workspaceDirectory: known.projectRootPath };
  }

  /** Like `lookupWorkspace`, but a miss inside the miss-refetch gap is null without asking the daemon (it may be uncertain): for hot, non-critical reads only. */
  peekWorkspace(workspaceId: string) {
    return this.workspaces.get(workspaceId);
  }

  /** Creates a workspace; the cached list no longer matches the daemon's. */
  private async createWorkspace(options: Parameters<PaseoApi["workspaces"]["create"]>[0]) {
    try {
      return await this.api().workspaces.create(options);
    } finally {
      this.workspaces.invalidate();
    }
  }

  /**
   * Archives a workspace; the cached list no longer matches the daemon's. One call per workspace at a time. A call that does
   * not answer within the timeout counts as submitted, not failed: the daemon writes the archive record within about a second
   * and is then cleaning up, so the workspace is checked again later (`verifySubmittedArchives`) instead of being archived twice.
   */
  private archiveWorkspace(workspaceId: string, origin?: ArchiveOrigin): Promise<void> {
    const flying = this.archivesInFlight.get(workspaceId);
    if (flying) return flying;
    if (this.archiveCallsPending.has(workspaceId)) return Promise.resolve();
    const ms = this.archiveTimeoutMs();
    const call = Promise.resolve(this.api().workspaces.ref(workspaceId).archive()).then(() => undefined);
    const done = (origin ? withArchiveTimeout(workspaceId, call, ms) : call)
      .then(
        () => undefined,
        async (error: unknown) => {
          if (!origin || !(error instanceof ArchiveTimeout)) throw error;
          console.warn(`[playbooks] ${error.message}; treated as submitted, checked again later`);
          this.archiveCallsPending.add(workspaceId);
          void call.then(() => this.archiveCallsPending.delete(workspaceId), () => this.archiveCallsPending.delete(workspaceId));
          await this.submittedArchives.noteTimeout(workspaceId, origin, ms);
        },
      )
      .finally(() => {
        this.archivesInFlight.delete(workspaceId);
        this.workspaces.invalidate();
      });
    this.archivesInFlight.set(workspaceId, done);
    return done;
  }

  private archiveTimeoutMs(): number {
    const fromEnv = Number(process.env.PLAYBOOKS_ARCHIVE_TIMEOUT_MS);
    return this.options.archiveTimeoutMs ?? (Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_ARCHIVE_TIMEOUT_MS);
  }

  /** Starts the archive loop unless it is running, in which case it goes round once more. Returns at once. */
  private kickArchives(): void {
    if (this.disposed) return;
    if (this.archiving) {
      this.archiveAgain = true;
      return;
    }
    this.archiving = true;
    this.archiveLoop = (async () => {
      try {
        do {
          this.archiveAgain = false;
          await this.runArchivePhases();
        } while (this.archiveAgain && !this.disposed);
      } finally {
        this.archiving = false;
      }
    })().catch((error) => console.error("[playbooks] archive loop failed:", errorText(error)));
  }

  /** Resolves once the archive loop is idle and has no pass queued (tests, and anything that must see the archives done). */
  async archivesSettled(): Promise<void> {
    while (this.archiving) await this.archiveLoop;
  }

  /** One pass of the archive phases, in the order they ran inside the tick, after the check of archives already submitted. */
  private async runArchivePhases(): Promise<void> {
    await this.tickPhase("verifySubmittedArchives", () => this.verifySubmittedArchives());
    await this.tickPhase("archiveEndedWorkspaces", () => this.archiveEndedWorkspaces());
    await this.tickPhase("archiveAgedWorkspaces", () => this.archiveAgedWorkspaces());
    await this.tickPhase("autoArchiveRuns", () => this.autoArchiveRuns());
    await this.tickPhase("autoArchiveFailedWorkspaces", () => this.autoArchiveFailedWorkspaces());
    await this.tickPhase("retryAutoArchivedWorkspaces", () => this.retryAutoArchivedWorkspaces());
  }

  /**
   * Archives whose call timed out: gone or archived on the daemon's side is done; still there once its check time has come, and no
   * call of ours still pending, means we may retry after re-checking the original archive policy against current state.
   * Entries come from disk, so this also covers a plugin reload between the submit and the check.
   */
  private async verifySubmittedArchives(): Promise<void> {
    const now = Date.now();
    for (const entry of await this.submittedArchives.all()) {
      if (entry.checkAt > now || this.archivesInFlight.has(entry.workspaceId)) continue;
      this.workspaces.invalidate();
      if ((await this.workspaceOf(entry.workspaceId)) === null) {
        await this.submittedArchives.remove(entry.workspaceId);
        continue;
      }
      if (this.archiveCallsPending.has(entry.workspaceId)) continue;
      const { runId, policy } = entry.origin;
      const run = this.store.get(runId);
      if (!run || run.workspaceId !== entry.workspaceId || !run.workspaceCreated || !isTerminal(run.status) || isActive(run)) {
        await this.submittedArchives.remove(entry.workspaceId);
        continue;
      }
      const refusal = await this.workspaceArchiveRetryRefusal(run, policy);
      const current = this.store.get(runId);
      if (!current || current.workspaceId !== entry.workspaceId || !isTerminal(current.status) || isActive(current)) {
        await this.submittedArchives.remove(entry.workspaceId);
        continue;
      }
      const starting = this.workspaceStarts.has(entry.workspaceId) || this.recoveringLaunches.has(entry.workspaceId) || this.hasReservation(entry.workspaceId);
      const reason = refusal ?? (starting ? "a playbook launch is in progress in this workspace" : null);
      if (reason) {
        await this.skipWorkspaceArchive(runId, reason);
        await this.submittedArchives.remove(entry.workspaceId);
        continue;
      }
      const sent = await this.archiveWorkspace(entry.workspaceId, entry.origin).then(() => true, (error: unknown) => (console.error(`[playbooks] could not archive workspace ${entry.workspaceId} again:`, errorText(error)), false));
      // Answered in time: done. Timed out again: noteTimeout moved the entry's check time out; a refusal keeps it for the next round.
      if (sent && (await this.submittedArchives.all()).find((other) => other.workspaceId === entry.workspaceId)?.attempts === entry.attempts) await this.submittedArchives.remove(entry.workspaceId);
    }
  }

  private async workspaceArchiveRetryRefusal(run: Run, policy: ArchiveOrigin["policy"]): Promise<string | null> {
    if (policy === "on_end") {
      const verdict = await this.workspaceArchiveVerdict(run.id, true);
      return verdict === "ok" ? null : verdict === "wait" ? "the workspace is in use" : verdict.skip;
    }
    const verdict = await this.workspaceArchiveWithRunVerdict(run, policy);
    return "reason" in verdict ? verdict.reason ?? null : null;
  }

  /** Drops the cached workspace list: a workspace was created, archived or renamed. */
  invalidateWorkspaces(): void {
    this.workspaces.invalidate();
  }

  /** The workspace, or null when a fresh list does not have it. Rejects when the daemon cannot be asked: that is not "gone". */
  private async workspaceOf(workspaceId: string) {
    return (await this.lookupWorkspace(workspaceId)) ?? null;
  }

  /** A new Playbook Manager in the run's workspace, created without a prompt so it cannot look for the run before the run is its own. */
  private async createReplacementManager(workspaceId: string, playbook: Playbook, recovery?: { runId: string; fingerprint: string }) {
    return this.api()
      .workspaces.ref(workspaceId)
      .agents.create({
        ...(recovery ? { idempotencyKey: `playbooks:recover-launch:${workspaceId}:${recovery.runId}` } : {}),
        config: this.managerConfig(playbook, await this.managerSkips(playbook)),
        title: `Playbook Manager · ${playbook.title}`,
        labels: { [MANAGER_LABEL]: "true", ...(recovery ? { [LAUNCH_RECOVERY_LABEL]: recovery.runId, [LAUNCH_RECOVERY_INPUTS_LABEL]: recovery.fingerprint } : {}) },
      })
      .catch((error: unknown) => {
        throw new UserError(`could not create a new Playbook Manager in the run's workspace: ${errorText(error)}`);
      });
  }

  /** Read-only quota proof: never infer quota from a generic failed/canceled turn. */
  private async managerQuota(agentId: string, outcome?: string) {
    const handle = this.api().agents.ref(agentId);
    const snapshot = await handle.refresh();
    if (!snapshot || snapshot.agent.archivedAt) throw new UserError("manager is missing or archived");
    const agent = snapshot.agent;
    if (agent.status === "running" || agent.status === "initializing" || agent.activeTurn || agent.pendingPermissions?.length) {
      throw new UserError("manager is active or has an open question/permission; recovery refused");
    }
    const page = await handle.timeline.refetch({ direction: "tail", limit: 30 });
    // Only the latest turn's final assistant/error item is evidence. Older quota errors
    // in the same page must not turn a later ordinary failure into a quota exit.
    const entries = page.entries as unknown as Array<{ item?: Record<string, unknown> }>;
    let reason = "";
    let error = false;
    for (const { item } of [...entries].reverse()) {
      if (!item || typeof item.type !== "string") continue;
      if (item.type === "user_message") break;
      if (item.type === "assistant_message" || /error|fail/i.test(item.type)) {
        error = item.type !== "assistant_message";
        reason = error ? failureText([{ item }]) : typeof item.text === "string" ? item.text : "";
        break;
      }
    }
    if (!(error && outcome !== "completed" ? isQuotaError(reason) : isQuotaMessage(reason))) return null;
    return { agent, reason };
  }

  /** A manager-only CAS handoff. Creation is unprompted until the binding is durable. */
  async recoverManager(runId: string, expectedManagerId: string, reason: string, target?: string, outcome?: string, auto = false) {
    return this.managerOperation(runId, async () => {
      this.recoveringManagers.add(expectedManagerId);
      let result;
      let retargeted = false;
      try {
        const settings = await this.managerRecovery(await this.store.get(runId)?.playbook);
        result = await this.store.mutate(runId, async (run) => {
          if (run.managerAgentId !== expectedManagerId) {
            const prior = run.managerRecoveries.find((entry) => entry.from === expectedManagerId && entry.to === run.managerAgentId);
            if (prior && (!target || target === prior.target)) return { changed: false, ...prior };
            throw new UserError("manager changed: expectedManagerId does not match; recovery refused");
          }
          if (!isActive(run) || run.archivedAt || isPipeline(run) || isManagerless(run) || run.batch) throw new UserError("recovery requires an active, unarchived playbook run with a manager");
          if (isPaused(run)) throw new UserError("run is paused; recovery refused");
          if (run.gates.some((gate) => gate.status === "pending" && (gate.kind === "manager_question" || gate.kind === "permission"))) {
            throw new UserError("an open question/permission must keep its original agent; recovery refused");
          }
          const proof = await this.managerQuota(expectedManagerId, outcome);
          if (!proof) throw new UserError("manager has no confirmed provider quota exit; recovery refused");
          if (!proof.agent.provider || !proof.agent.model) throw new UserError("manager provider/model is unknown; recovery refused");
          if (run.callerManagerId !== expectedManagerId && this.runsOfManager(expectedManagerId).filter(isActive).length !== 1) throw new UserError("manager owns multiple active runs; recovery refused");
          const chain = this.managerTargets(run.playbook, settings.fallback);
          if (target && !chain.some((candidate) => `${candidate.provider}/${candidate.model}` === target)) {
            throw new UserError("model is not in the run's configured manager fallback chain; recovery refused");
          }
          const exhausted = `${proof.agent.provider}/${proof.agent.model}`;
          if (!auto) engine.markTarget(run, exhausted, nowIso());
          else if (await this.usageShowsHeadroom(run.playbook, proof.agent.provider, proof.agent.model)) run.exhausted = run.exhausted.filter((entry) => entry.target !== exhausted);
          else if (!run.exhausted.some((entry) => entry.target === exhausted)) engine.markTarget(run, exhausted, nowIso());
          run.managerQuotaBlockedId = expectedManagerId;
          const skips = await this.managerSkips(run.playbook, engine.activeExhausted(run), settings.fallback);
          const candidates = chain.filter((candidate) => candidate.model && !skips.includes(`${candidate.provider}/${candidate.model}`));
          const chosen = target ? candidates.find((candidate) => `${candidate.provider}/${candidate.model}` === target) : candidates[0];
          retargeted = chosen !== undefined && settings.fallback !== null && chosen.provider === settings.fallback.provider && chosen.model === settings.fallback.model && !this.managerTargets(run.playbook).some((candidate) => candidate.provider === chosen.provider && candidate.model === chosen.model);
          // Commit the quota block even if there is no available fallback: no futile wake-up loop.
          if (!chosen) return { changed: false, blocked: true as const, from: expectedManagerId, to: expectedManagerId, target: exhausted, thinking: null, reason: "no configured fallback is available", at: nowIso() };
          const config: AgentConfig = { provider: `${chosen.provider}/${chosen.model}` };
          if (chosen.target.mode) config.modeId = chosen.target.mode;
          if (chosen.target.thinking) config.thinkingOptionId = chosen.target.thinking;
          preapprove(config, chosen.provider, MANAGER_TOOL_NAMES);
          const replacement = await this.api().workspaces.ref(run.workspaceId).agents.create({ config: withCodexQuestionGuidance(config), title: `Playbook Manager · ${run.playbook.title}`, labels: { [MANAGER_LABEL]: "true" } }).catch((error: unknown) => ({ error }));
          if ("error" in replacement) return { changed: false, blocked: true as const, from: expectedManagerId, to: expectedManagerId, target: exhausted, thinking: null, reason: `replacement creation failed: ${errorText(replacement.error)}`, at: nowIso() };
          // A human may have started the old manager while creation was in flight.
          const stillIdle = await this.managerQuota(expectedManagerId, outcome).catch(() => null);
          if (!stillIdle || stillIdle.agent.provider !== proof.agent.provider || stillIdle.agent.model !== proof.agent.model) {
            // The unused replacement has never been prompted and owns no run/children.
            await this.api().agents.ref(replacement.id).archive().catch(() => undefined);
            return { changed: false, blocked: true as const, from: expectedManagerId, to: expectedManagerId, target: exhausted, thinking: null, reason: "manager changed or became active during recovery; recovery refused", at: nowIso() };
          }
          const record = { from: expectedManagerId, to: replacement.id, target: config.provider!, thinking: config.thinkingOptionId ?? null, reason: reason.trim() || proof.reason, at: nowIso() };
          engine.replaceManager(run, replacement.id, record.reason, record.at);
          run.managerRecoveries.push(record);
          run.managerQuotaBlockedId = null;
          run.managerRecoveryPrompt = `${managerTakeover(run, [], "after its previous manager hit provider quota")}\nRead get_run with view full before acting. Preserve all existing attempts, reports, outputs, local commits, jobs and gates. Do not restart steps or decide a human/role gate. Respect blockers in reports/lastMessage: a blocked or unimplemented report is not success just to fit an outcome schema. Do not retry blocked work until its documented prerequisites and required checks pass.\nRecovery reason: ${record.reason}\nCurrent state: ${JSON.stringify({ status: run.status, steps: Object.fromEntries(Object.entries(run.steps).map(([id, state]) => [id, state.status])), gates: run.gates, queue: run.inbox })}`;
          if (auto) engine.noteEvent(run, "manager_recovered", null, `the manager was blocked by its provider's quota; the plugin replaced it by itself with ${record.target}${retargeted ? " (manager_recovery.fallback)" : ""}`, record.at);
          return { changed: true, ...record };
        });
      } finally {
        this.recoveringManagers.delete(expectedManagerId);
      }
      if (auto && result.changed) {
        const fresh = this.store.get(runId);
        if (fresh) await this.bus.emit("run.manager_recovered", { ...runFieldsOf(fresh), fromManagerId: expectedManagerId, managerId: result.to, target: result.target, retargeted }, { runId, source: "runs" }).catch((error: unknown) => console.error("[playbooks] could not emit run.manager_recovered:", errorText(error)));
      }
      if (!("blocked" in result) && !this.runsOfManager(expectedManagerId).some(isActive)) await this.bus.rebindOwner(expectedManagerId, result.to);
      if (result.changed) {
        this.busyManagers.delete(expectedManagerId);
        this.wokenManagers.delete(expectedManagerId);
        this.gateManagers.delete(expectedManagerId);
      }
      // Never archive the old manager: Paseo cascades archival to its children.
      if (!("blocked" in result)) await this.deliverManager(runId);
      return { ...result, takeoverPending: this.store.get(runId)!.managerRecoveryPrompt !== null };
    });
  }

  /**
   * Paseo archives an agent's children with it, so archiving a Coordinator that created the
   * manager (create_agent) also archives the manager and its step agents. That was not a
   * decision about the run: a new Playbook Manager takes the active run over instead of it
   * failing. Steps whose agents went with it end as lost; the new manager retries them.
   */
  private async adoptOrphanedRun(runId: string, parentId: string | null): Promise<boolean> {
    const run = this.store.get(runId)!;
    const replacement = await this.createReplacementManager(run.workspaceId, run.playbook).catch((error: unknown) => {
      console.error(`[playbooks] could not hand run ${runId} to a new manager:`, errorText(error));
      return null;
    });
    if (!replacement) return false;
    const previous = run.managerAgentId;
    await this.store.mutate(runId, (working) =>
      engine.replaceManager(working, replacement.id, parentId ? `archived with its parent ${parentId}` : "caller was archived", nowIso()),
    );
    const current = this.store.get(runId)!;
    this.busyManagers.delete(previous);
    const withStatus = (status: string) => Object.entries(current.steps).filter(([, state]) => state.status === status).map(([id]) => id);
    const running = withStatus("running");
    // Steps archived before their manager already ended; their wake-up may have gone to the old manager.
    const reported = withStatus("reported");
    const note = [
      `[playbooks] ${current.id} · The previous manager (agent ${previous}) was archived. You take the run over from where it is: completed steps keep their outputs (get_run with view "full" shows them).`,
      running.length > 0
        ? `${parentId ? "Steps that were running had their agents archived too" : "Check the agents of running steps"}: ${running.join(", ")}. When they show as ended (lost), call complete_step with "failure" to start them again (a lost attempt does not count as a retry), unless their report or the worktree shows the work is done.`
        : "",
      reported.length > 0
        ? `Steps waiting for complete_step: ${reported.join(", ")}. Read them with get_run (view "full" for their reports); a step that ended (lost) without a report had its agent archived: complete it with "failure" to start it again, unless the work is done.`
        : "",
      current.status === "waiting_gate" ? "A gate is waiting for a human decision: ask them again (see get_run)." : "",
    ].filter(Boolean);
    await replacement.send(`${managerTakeover(current, engine.readySteps(current), "after its previous manager was archived")}\n\n${note.join(" ")}`);
    await this.deliver(runId);
    return true;
  }

  async askManagerToRetry(runId: string, stepId: string): Promise<void> {
    const run = this.store.get(runId);
    if (run && isPaused(run)) throw new UserError(`run ${runId} is paused: resume it first`);
    if (run && isManagerless(run)) throw new UserError(`run ${runId} has no Playbook Manager (manager.mode: none): restart the run from the step instead`);
    await this.enqueue(runId, [`A human asked to retry step "${stepId}" from the panel. Check get_run and start it again if it is ready, or complete it with "failure" first so it becomes ready.`]);
    await this.deliver(runId);
  }

  // ---------------------------------------------------------------- step agents

  /** The outcomes the agent's current step accepts (empty when it is no step's attempt). */
  async outcomesOf(agentId: string): Promise<string[]> {
    const found = this.stepRunOf(await this.keyHere(agentId));
    return found ? engine.stepDef(found.run, found.stepId).outcomes : [];
  }

  async report(agentId: string, report: { outcome: string; summary: string; outputs: Record<string, unknown> }, repairNote: string | null = null, attemptToken?: string): Promise<string> {
    const agent = await this.keyHere(agentId);
    const found = this.stepRunOf(agent);
    if (!found) throw new UserError("you are not the current attempt of any playbook step");
    return this.recordReport({ runId: found.run.id, stepId: found.stepId }, agent, report, repairNote, attemptToken);
  }

  /** Records what this agent says of the step it works on. With `attemptNo`, that attempt is the only one it is for. */
  private async recordReport({ runId, stepId, attemptNo }: { runId: string; stepId: string; attemptNo?: number }, agent: AgentKey, report: { outcome: string; summary: string; outputs: Record<string, unknown> }, repairNote: string | null = null, attemptToken?: string): Promise<string> {
    this.checkReportedOutcomes(this.store.get(runId)!, stepId, report.outputs);
    const recorded = await this.store.mutate(runId, (current) => {
      if (attemptNo !== undefined && engine.currentAttempt(current, stepId)?.n !== attemptNo) throw new engine.EngineError(`attempt ${attemptNo} of step "${stepId}" is over`);
      engine.recordReport(current, agent, report, nowIso(), attemptToken);
      if (repairNote) engine.noteEvent(current, "report_repaired", stepId, repairNote, nowIso());
      return engine.currentAttempt(current, stepId)!.n;
    });
    await this.onLateReport(runId, stepId, agent, recorded);
    return stepId;
  }

  /**
   * A step reported an outcome whose transition is an ask: its ask opens at once, as for a script,
   * without waiting for complete_step. Returns the effects' notes, or null when the report is no ask.
   */
  private async openReportedAsk(runId: string, stepId: string): Promise<string[] | null> {
    const run = this.store.get(runId);
    const report = run?.steps[stepId]?.attempts.at(-1)?.report;
    if (!run || !report || run.steps[stepId]!.status !== "reported" || isPaused(run)) return null;
    if (engine.defaultTransition(engine.stepDef(run, stepId), report.outcome).kind !== "ask") return null;
    let effects: engine.Effects;
    try {
      effects = await this.store.mutate(runId, (current) => this.withStops(current, engine.completeStep(current, stepId, { outcome: report.outcome, summary: report.summary, now: nowIso() })));
    } catch {
      return null;
    }
    await this.applyEffects(runId, effects);
    return [...effects.notes, `Its ask is open: a human answers it (the panel, or resume). Do not call complete_step or nudge_step for "${stepId}".`];
  }

  /** A batch step's `settle` output may only name outcomes the singleton has: refused at report time, so the agent corrects it. */
  private checkReportedOutcomes(run: Run, stepId: string, outputs: Record<string, unknown>): void {
    const step = run.batch ? engine.stepDef(run, stepId) : null;
    if (!run.batch || !step?.settle) return;
    const raw = outputs[step.settle.output];
    const pipeline = this.store.get(run.batch.pipelineId);
    if (!pipeline || raw === undefined || raw === null) return;
    let results: engine.JobResult[];
    try {
      results = engine.parseJobResults(typeof raw === "string" ? raw : String(raw));
    } catch {
      return;
    }
    const allowed = pipeline.playbook.outcomes;
    for (const result of results) {
      if (result.outcome !== undefined && !allowed.includes(result.outcome)) {
        throw new UserError(`${step.settle.output}: job ${result.jobId} has outcome "${result.outcome}", which is not an outcome of "${pipeline.playbook.id}" (use ${allowed.join(", ")}, or no outcome key for a job that stays in its batch). Fix it and call report_step_result again.`);
      }
    }
  }

  /**
   * What a step changed that it must not have: a readonly role's edits to its checkout, and, in an
   * isolated run, any change to the original workspace checkout (the agent worked in the wrong tree).
   */
  private async checkoutViolation(run: Run, attempt: Attempt): Promise<Violation | null> {
    // An unreadable checkout (after the reads' retries) is infrastructure, not a change: it is reported only when no real violation is found.
    let infra: Violation | null = null;
    if (attempt.readonlySnapshot !== null) {
      const detail = snapshotDiff(attempt.readonlySnapshot, await checkoutSnapshot(engine.workDir(run)));
      // Unreadable after the retries: infrastructure, not a change. The other guards are still checked.
      if (detail === UNREADABLE_CHECKOUT) infra = { kind: "infra", detail };
      else if (detail) return { kind: "readonly", detail };
    }
    const baseline = run.worktree?.workspaceSnapshot;
    if (baseline) {
      const detail = await checkoutViolationSince(run.worktree?.sourceRepo ?? run.workspaceDir, baseline);
      if (detail === UNREADABLE_CHECKOUT) infra ??= { kind: "infra", detail };
      else if (detail) return { kind: "isolation", detail, ...(run.worktree?.sourceRepo ? { sourceRepo: run.worktree.sourceRepo } : {}) };
    }
    const wt = run.worktree;
    if (wt && !run.playbook.isolation.allowGitlinkRemoval) {
      const removed = await removedGitlinks(wt.path, wt.baseSha);
      if (removed.length > 0) return { kind: "gitlink", detail: removed.join(", ") };
    }
    return infra;
  }

  /**
   * A report for an attempt whose turn already ended (after the reminder, say, the agent ended its
   * turn waiting, then a background task woke it). Its next turn end is ignored as the step is no
   * longer running, so the manager is woken here, as if the turn had ended with the report.
   */
  private async onLateReport(runId: string, stepId: string, agent: AgentKey, attemptNo: number): Promise<void> {
    const run = this.store.get(runId)!;
    const attempt = run.steps[stepId]!.attempts.at(-1)!;
    if (run.steps[stepId]!.status !== "reported" || attempt.n !== attemptNo || attemptAgent(attempt) !== agent || !attempt.report) return;
    if (isManagerless(run)) {
      const found = await this.checkoutViolation(run, attempt);
      if (found) await this.store.mutate(runId, (current) => engine.markReadonlyViolation(current, stepId, found.detail, nowIso(), found.kind));
      await this.tick();
      return;
    }
    const violation = await this.checkoutViolation(run, attempt);
    if (violation) await this.store.mutate(runId, (current) => engine.markReadonlyViolation(current, stepId, violation.detail, nowIso(), violation.kind));
    if (!violation && (await this.autoCompleteReport(runId, stepId))) return;
    const asked = violation ? null : await this.openReportedAsk(runId, stepId);
    await this.enqueue(runId, [
      `${reportedLine(stepId, attempt.n, this.store.get(runId)!.steps[stepId]!.attempts.at(-1)!.report!)} It reported after its turn had ended.`,
      violation ? violationLine(violation) : "",
      ...(asked ?? [`Call complete_step for "${stepId}".`]),
    ].filter(Boolean));
    await this.deliver(runId);
  }

  /**
   * `role.completion.auto`: a step whose agent reported an outcome the step lists is completed by the plugin, the
   * same way the manager's complete_step would (same validation, same events), and the steps that become ready
   * are started. Only when everything that follows is an agent or script step (engine.autoCompleteBlocker);
   * otherwise it stays reported and the manager is woken as usual. The manager gets a line in its inbox but is not
   * woken for it, unless a ready step could not be started. Returns whether the step was applied.
   */
  private async autoCompleteReport(runId: string, stepId: string): Promise<boolean> {
    const run = this.store.get(runId);
    if (!run || isPaused(run) || !isActive(run) || isPipeline(run)) return false;
    const step = engine.stepDef(run, stepId);
    const attempt = run.steps[stepId]?.attempts.at(-1);
    const report = attempt?.report;
    if (step.kind !== "agent" || !step.autoComplete?.length || !attempt || !report || run.steps[stepId]!.status !== "reported" || !isStepLive(run, stepId)) return false;
    if (!step.autoComplete.includes(report.outcome)) return false;
    const input = { outcome: report.outcome, summary: report.summary, outputs: report.outputs, now: nowIso() };
    let effects: engine.Effects | null;
    try {
      // Checked again inside the mutation: the run may have moved since the snapshot above.
      effects = await this.store.mutate(runId, (current) => {
        const live = current.steps[stepId];
        if (live?.status !== "reported" || live.attempts.at(-1)?.n !== attempt.n || isPaused(current)) return null;
        if (engine.autoCompleteBlocker(current, stepId, input) !== null) return null;
        return this.withStops(current, engine.completeStep(current, stepId, input));
      });
    } catch (error) {
      console.error(`[playbooks] could not auto-complete step "${stepId}" of ${runId}:`, errorText(error));
      return false;
    }
    if (!effects) return false;
    await this.applyEffects(runId, effects);
    await this.admitQueued(runId);
    // Quiet: the ready steps start by themselves (tick) and the report is in the run log. The manager is told only when the
    // step asks for it (manage.notify), when it must start or open what comes next, or when the run ended.
    const after = this.store.get(runId)!;
    if (engine.stepDef(after, stepId).notify || this.managerNeeded(after)) {
      await this.enqueue(runId, [
        reportedLine(stepId, attempt.n, report, attempt.host !== undefined),
        `The plugin applied it (role.completion.auto): do not call complete_step for "${stepId}".`,
        ...effects.notes,
      ]);
      await this.deliver(runId);
    }
    return true;
  }

  async onStepTurnEnded(runId: string, agent: AgentKey, turnEnd: "completed" | "failed" | "canceled" | "lost" | "timeout", canWait = true, safetyDiagnostic = false, remoteProblem: string | null = null): Promise<void> {
    const run = this.store.get(runId);
    if (!run) return;
    const found = engine.findAttemptByAgent(run, agent);
    if (!found || run.steps[found.stepId]!.status !== "running") return;
    this.clearTimeout(agent);
    const { agentId } = found.attempt;
    const baseline = this.stepPromptBaselines.get(runId)?.get(found.stepId);
    if (turnEnd === "completed" && baseline?.agentId === agentId && baseline.attempt === found.attempt.n && baseline.sessionId === null) {
      // A fresh provider thread may not have an identifier until its first turn has run.
      const snapshot = await this.api().agents.ref(agentId).refresh().catch(() => null);
      baseline.sessionId = snapshot?.agent.runtimeInfo?.sessionId ?? null;
    }
    let lastMessage: string | null = null;
    let outOfTokens = false;
    const providerTurn = turnEnd === "completed" || turnEnd === "failed" || turnEnd === "canceled";
    const wanted = !safetyDiagnostic && (providerTurn || !found.attempt.report);
    const page = !wanted ? null : found.attempt.host
      // The plugin wrote a failure because the host is out of reach: there is no conversation to read.
      ? turnEnd === "failed" && found.attempt.report ? null : await this.readRemoteTimeline(found.attempt.host, agentId, { limit: 30 }).catch(() => null)
      : (await this.api().agents.ref(agentId).timeline?.refetch({ direction: "tail", limit: 30 }).catch(() => null)) ?? null;
    const safetyStop = safetyDiagnostic || (providerTurn && page !== null && hasProviderSafetyStop(page.entries as never));
    if (!found.attempt.report && !safetyStop) {
      lastMessage = page ? lastAssistantText(page.entries as never) : null;
      // A failed turn whose error says so, or a turn that ended on the provider's own notice ("You've hit your weekly limit").
      const reason = turnEnd === "failed" && page ? failureText(page.entries as never) : turnEnd === "completed" ? lastMessage : null;
      outOfTokens = turnEnd === "failed" ? isQuotaError(reason) : isQuotaMessage(reason);
      if (found.attempt.host && lastMessage) lastMessage = hostText(lastMessage, REMOTE_MESSAGE_MAX);
      if (outOfTokens && !isPaused(run)) {
        if (found.attempt.host) {
          if (await this.failOverRemoteStep(runId, found.stepId, agent, reason ?? "", { canWait, resuming: false })) return;
        } else if (await this.failOverStep(runId, found.stepId, agentId, reason ?? "", { canWait, attemptNo: found.attempt.n })) return;
      }
      if (turnEnd === "completed" && !outOfTokens && !found.attempt.reminded && !isPaused(run) && (await (found.attempt.host
        ? this.remindRemoteStep(runId, found.stepId, agent, found.attempt.n, remoteProblem ?? undefined)
        : this.remindToReport(runId, found.stepId, agentId, found.attempt.n)))) return;
    }
    const violation = await this.checkoutViolation(run, found.attempt);
    const ended = await this.store.mutate(runId, (current) => {
      if (engine.currentAttempt(current, found.stepId)?.n !== found.attempt.n) return null;
      const result = engine.endTurn(current, agent, { turnEnd, lastMessage, now: nowIso() });
      if (result && safetyStop && isActive(current)) engine.pauseRun(current, nowIso(), { agentId, stepId: result.stepId });
      if (result && violation) engine.markReadonlyViolation(current, result.stepId, violation.detail, nowIso(), violation.kind);
      return result;
    });
    if (!ended || safetyStop) return;
    // No manager: the plugin applies the report (or the failure) itself, in its tick.
    if (isManagerless(run)) {
      await this.tick();
      return;
    }
    const report = this.store.get(runId)!.steps[ended.stepId]!.attempts.at(-1)!.report;
    const head = `step "${ended.stepId}" attempt ${ended.attempt.n}`;
    const line = !report && outOfTokens
      ? `${head} ended (${turnEnd}) without reporting: its provider ${ended.attempt.target || "(unknown)"} is out of tokens${ended.attempt.host ? ` on host "${ended.attempt.host.serverId}"` : ""} and no fallback of its role is available.${lastMessage ? ` Last message: ${lastMessage.slice(0, 500)}` : ""} Move it to another model: nudge_step with model (a provider/model from list_providers and list_models; the same attempt, no retry used), or wait for the reset and nudge_step it without model. To avoid this, ${ended.attempt.host ? "give its tier several targets with the same host" : "set providers.fallback"} in defaults/main.yaml.`
      : report
      ? `${reportedLine(ended.stepId, ended.attempt.n, report, ended.attempt.host !== undefined)}${turnEnd === "timeout" ? " If its work is in fact done, nudge_step it to report: its report replaces the timeout failure. Or call complete_step with the outputs from its conversation." : ""}`
      : ended.attempt.reminded
        ? `${head} ended (${turnEnd}) without reporting, even after the plugin asked it to.${lastMessage ? ` Last message: ${lastMessage.slice(0, 1500)}` : ""} If it is still waiting on something, nudge_step it later. If it could not report (e.g. report_step_result "not found"), check the outputs it gave in its conversation and call complete_step with them.`
        : `${head} ended (${turnEnd}) without reporting.${lastMessage ? ` Last message: ${lastMessage.slice(0, 1500)}` : ""} Use nudge_step to ask it to report, or complete_step.`;
    if (report && !violation && turnEnd === "completed" && (await this.autoCompleteReport(runId, ended.stepId))) return;
    const asked = report && !violation ? await this.openReportedAsk(runId, ended.stepId) : null;
    const others = Object.entries(this.store.get(runId)!.steps)
      .filter(([, state]) => state.status === "running")
      .map(([id]) => id);
    await this.enqueue(runId, [
      line,
      !report && remoteProblem ? `It runs on host "${found.attempt.host?.serverId}" and the plugin could not record its result: ${remoteProblem}. Read its conversation with read_agent_conversation.` : "",
      report && ended.attempt.branchCheck?.result === "unverified" ? `Its branch "${ended.attempt.branch}" could not be checked (${ended.attempt.branchCheck.detail}): make sure it was pushed.` : "",
      violation ? violationLine(violation) : "",
      ...(asked ?? [`Call complete_step for "${ended.stepId}".`]),
      others.length > 0 ? `Still running: ${others.join(", ")}.` : "",
    ].filter(Boolean));
    await this.deliver(runId);
  }

  /**
   * A step agent's turn failed because its provider is out of tokens: the same attempt restarts
   * on the next target of its chain, with the same prompt and without using a retry. False if no
   * target is left or the new agent could not start (the failure then goes to the manager).
   */
  private async failOverStep(runId: string, stepId: string, agentId: string, reason: string, options: { canWait?: boolean; resuming?: boolean; attemptNo: number }): Promise<boolean> {
    const run = this.store.get(runId);
    const attempt = run?.steps[stepId]?.attempts.at(-1);
    if (!run || !attempt || attempt.agentId !== agentId || !attempt.target || isAgentlessAttempt(agentId)) return false;
    const step = engine.stepDef(run, stepId);
    if (step.kind !== "agent" || !step.role) return false;
    this.guardDispatch(runId, stepId, agentId, options.attemptNo);
    const exhausted = attempt.target;
    const probe = structuredClone(run);
    if (!options.resuming) engine.markTarget(probe, exhausted, nowIso());
    let config: AgentConfig;
    const skips: string[] = [];
    try {
      config = await this.stepAgentConfig(probe, step, STEP_TOOL_NAMES, undefined, skips);
    } catch (error) {
      const refusal = `The fallback for step "${stepId}" could not start: ${errorText(error)}`;
      await this.store.mutate(runId, (current) => engine.markExhausted(current, stepId, exhausted, nowIso(), refusal));
      await this.enqueue(runId, [refusal]);
      return false;
    }
    // Every target of the chain is out: marked exhausted by a failure, or at the usage threshold.
    let chain: string[] = [];
    let blocks = new Map<string, UsageBlock>();
    try {
      const candidates = await this.stepCandidates(probe, step);
      chain = candidates.map((candidate) => `${candidate.provider}/${candidate.model}`);
      blocks = await this.usageBlocks(probe.playbook, candidates);
    } catch {
      // The chain stays unknown: the check below falls back to the exhausted marks alone.
    }
    const marked = engine.activeExhausted(probe);
    if (marked.includes(config.provider ?? exhausted) || (chain.length > 0 && chain.every((target) => marked.includes(target) || blocks.has(target)))) {
      if (run.playbook.onExhausted === "wait" && options.canWait !== false) {
        // A target is back at its provider's reset time when usage names one, else at the end of its `exhausted_for`.
        const backs = chain
          .map((target) => {
            const reset = blocks.get(target)?.resetsAt;
            return reset ? Date.parse(reset) : engine.exhaustedUntil(probe, [target]);
          })
          .filter((time): time is number => time !== null && Number.isFinite(time));
        const resetAt = backs.length > 0 ? Math.min(...backs) : null;
        const first = !attempt.waiting;
        const waiting = await this.store.mutate(runId, (current) => {
          if (!options.resuming) engine.markTarget(current, exhausted, nowIso());
          return engine.startWaiting(current, stepId, { target: exhausted, reason, now: nowIso(), resetAt });
        });
        if (waiting) {
          this.armWait(this.store.get(runId)!, stepId);
          const until = this.store.get(runId)!.steps[stepId]!.attempts.at(-1)!.waiting!.until;
          if (first) {
            await this.enqueue(runId, [`step "${stepId}" attempt ${attempt.n}: every provider of its role is out of tokens; the plugin waits and restarts the attempt with the same brief at ${new Date(until).toLocaleString()} (no retry used)${run.playbook.maxWaitMs ? `, giving up after ${humanDuration(run.playbook.maxWaitMs)} in all` : ""}. Nothing to do: do not nudge or complete it; you are woken when it reports or fails.`]);
            await this.deliver(runId);
          }
          return true;
        }
      }
      await this.store.mutate(runId, (current) => {
        engine.markExhausted(current, stepId, exhausted, nowIso(), reason);
        const last = engine.currentAttempt(current, stepId);
        if (last) last.waiting = null;
      });
      return false;
    }
    const role = run.playbook.roles[step.role]!;
    await verifyResources(role, engine.workDir(probe));
    let agent;
    this.guardDispatch(runId, stepId, agentId, attempt.n);
    try {
      agent = await this.createStepAgent(run, stepId, attempt.n,
        withCodexQuestionGuidance({ ...config, systemPrompt: stepSystemPrompt(run.playbook, step, role, probe) }),
        `${run.playbook.title} · ${role.title} #${attempt.n}`);
    } catch (error) {
      console.error(`[playbooks] could not restart step "${stepId}" of ${runId} on ${config.provider}:`, errorText(error));
      await this.store.mutate(runId, (current) => engine.markExhausted(current, stepId, exhausted, nowIso(), reason));
      return false;
    }
    await this.replaceAttemptAgent(runId, stepId, attempt, agent.id, current => {
      engine.failOverAttempt(current, stepId, { target: exhausted, agentId: agent.id, newTarget: config.provider ?? "", now: nowIso(), reason, resumed: options.resuming === true });
    });
    this.guardDispatch(runId, stepId, agent.id, attempt.n);
    try {
      await this.sendStepContinuation(runId, stepId, agent.id, () =>
        agent.send(withPreamble(attempt.prompt, this.store.get(runId)!)).catch((error: unknown) => console.error(`[playbooks] could not brief ${agent.id}:`, errorText(error))));
    } catch (error) {
      await this.archiveStepAgent(agent.id).catch(() => undefined);
      if (!(error instanceof UserError || error instanceof engine.EngineError)) throw error;
      await this.store.mutate(runId, current => engine.noteEvent(current, "review_blocked", stepId, errorText(error), nowIso()));
      if (engine.currentAttempt(this.store.get(runId)!, stepId)?.agentId !== agent.id) return false;
      await this.onStepTurnEnded(runId, agent.id, "lost");
      return true;
    }
    this.armTimeout(this.store.get(runId)!, stepId);
    await this.archiveStepAgent(agentId);
    if (options.resuming) {
      // Informational (the step history records it): the manager is not woken.
      return true;
    }
    // Informational (the step history records the failover): the manager is not woken.
    return true;
  }

  /** `failOverStep` for a step on another host: the next target of its tier, on the same host. True: the attempt goes on, waits, or its failure is recorded. */
  private async failOverRemoteStep(runId: string, stepId: string, agent: AgentKey, reason: string, { canWait, resuming }: { canWait: boolean; resuming: boolean }): Promise<boolean> {
    const run = this.store.get(runId);
    const attempt = this.remoteAttempt(runId, stepId, agent);
    if (!run || !attempt?.target) return false;
    const { host, agentId, target: exhausted } = attempt;
    const step = engine.stepDef(run, stepId);
    // The definition now names another host: this attempt has nowhere to go on.
    if (!step.role || !stepHost(step) || !sameHost(stepHost(step)!, host)) return false;
    const why = hostText(reason, 200);
    const probe = structuredClone(run);
    if (!resuming) engine.markHostTarget(probe, host.serverId, exhausted, nowIso());
    const { targets, free, blocks } = await this.remoteTargets(probe, step, host);
    if (!this.remoteAttempt(runId, stepId, agent)) return true;
    if (!free) {
      if (run.playbook.onExhausted === "wait" && canWait) {
        const backs = targets
          .map((target) => (blocks.get(targetName(target))?.resetsAt ? Date.parse(blocks.get(targetName(target))!.resetsAt!) : engine.exhaustedUntil(engine.hostMarks(probe, host.serverId), [targetName(target)])))
          .filter((time): time is number => time !== null && Number.isFinite(time));
        // A reset date is the host's word: one that is far away is looked at again before.
        const back = backs.length > 0 ? Math.min(...backs, Date.now() + REMOTE_WAIT_MAX_MS) : Date.now() + run.playbook.exhaustedForMs;
        const resetAt = Math.max(back, Date.now() + (this.options.remoteWaitMinMs ?? REMOTE_WAIT_MIN_MS));
        const waiting = await this.store.mutate(runId, (current) => {
          if (!resuming) engine.markHostTarget(current, host.serverId, exhausted, nowIso());
          return engine.startWaiting(current, stepId, { target: `${exhausted} on host "${host.serverId}"`, reason: why, now: nowIso(), resetAt });
        });
        if (waiting) {
          this.armWait(this.store.get(runId)!, stepId);
          if (!attempt.waiting) {
            const until = this.store.get(runId)!.steps[stepId]!.attempts.at(-1)!.waiting!.until;
            await this.enqueue(runId, [`step "${stepId}" attempt ${attempt.n}: every target of its tier is out of tokens on host "${host.serverId}"; the plugin waits and restarts the attempt there with the same brief at ${new Date(until).toLocaleString()} (no retry used)${run.playbook.maxWaitMs ? `, giving up after ${humanDuration(run.playbook.maxWaitMs)} in all` : ""}. Nothing to do: do not nudge or complete it; you are woken when it reports or fails.`]);
            await this.deliver(runId);
          }
          return true;
        }
      }
      await this.store.mutate(runId, (current) => {
        engine.markHostTarget(current, host.serverId, exhausted, nowIso());
        engine.noteEvent(current, "provider_exhausted", stepId, `${exhausted} is out of tokens on host "${host.serverId}" (${why}); no other target of its tier is left there`, nowIso());
        const last = engine.currentAttempt(current, stepId);
        if (last) last.waiting = null;
      });
      return false;
    }
    let fresh: Awaited<ReturnType<Runtime["createRemoteStepAgent"]>>;
    let config: AgentConfig;
    try {
      config = await this.hosts.repeatable(host, (api) => this.remoteStepConfig(run, step, api, free));
      fresh = await this.createRemoteStepAgent(run, step, host, attempt.n, config);
    } catch (error) {
      if (this.disposed || !this.remoteAttempt(runId, stepId, agent)) return true;
      await this.store.mutate(runId, (current) => {
        engine.markHostTarget(current, host.serverId, exhausted, nowIso());
        current.steps[stepId]!.attempts.at(-1)!.waiting = null;
      });
      await this.failRemoteStep(runId, stepId, agent, `${exhausted} is out of tokens on host "${host.serverId}", and ${targetName(free)} could not take over: ${hostText(errorText(error), HOST_ERROR_MAX)}`);
      return true;
    }
    if (!this.remoteAttempt(runId, stepId, agent)) {
      await this.stopRemoteAgent(fresh.id, { host, runId }, true);
      return true;
    }
    const moved = await this.replaceAttemptAgent(runId, stepId, attempt, fresh.id, (current) => {
      this.unchangedAttempt(current, stepId, attempt, ["running"]);
      this.planRemoteStop(current, agentId, host, true);
      engine.failOverHostedAttempt(current, stepId, { serverId: host.serverId, target: exhausted, agentId: fresh.id, newTarget: config.provider, now: nowIso(), reason: why, resumed: resuming });
      const handover = `A previous agent of this attempt (agent ${agentId}, on ${exhausted}) ran out of tokens; you take over on ${config.provider}. Check what it already did (git log, git status, the PRs) before redoing work.`;
      this.owe(runId, stepId, engine.currentAttempt(current, stepId)!, [attempt.prompt, handover, REMOTE_RESULT_RULE].join("\n\n"));
    }).then(() => true, (error: unknown) => {
      if (error instanceof StepChangedError) return false;
      throw error;
    });
    // A result recorded meanwhile is what this turn ends with.
    if (!moved) return !this.remoteAttempt(runId, stepId, agent)?.report;
    // A prompt that could not be sent is recorded there, as the step's failure or by following the agent.
    await this.takeOverRemoteStep(runId, stepId, host, agentId, fresh)
      .catch((error: unknown) => console.error(`[playbooks] could not brief ${fresh.id}:`, errorText(error)));
    return true;
  }

  /** Schedules the restart of an attempt that waits for tokens (`attempt.waiting.until`). */
  private armWait(run: Run, stepId: string): void {
    const attempt = run.steps[stepId]?.attempts.at(-1);
    if (!attempt?.waiting) return;
    const agent = attemptAgent(attempt);
    this.clearTimeout(agent);
    const due = Date.parse(attempt.waiting.until) - Date.now();
    const timer = setTimeout(() => void this.onWaitEnded(run.id, stepId, agent, attempt.n), Math.max(0, due));
    (timer as unknown as { unref?: () => void }).unref?.();
    this.timers.set(agent, timer);
  }

  /** The wait is over: restart the attempt on the first provider that is back, wait again if none is, or fail once `max_wait` is spent. */
  private async onWaitEnded(runId: string, stepId: string, agent: AgentKey, attemptNo: number): Promise<void> {
    this.timers.delete(agent);
    const run = this.store.get(runId);
    const attempt = run?.steps[stepId]?.attempts.at(-1);
    if (!run || !attempt || attemptAgent(attempt) !== agent || !attempt.waiting || run.steps[stepId]!.status !== "running") return;
    if (run.planningOnly && attempt.n !== attemptNo) return;
    // A paused run starts nothing: look again in a minute.
    if (isPaused(run)) {
      const timer = setTimeout(() => void this.onWaitEnded(runId, stepId, agent, attempt.n), 60_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.timers.set(agent, timer);
      return;
    }
    if (attempt.host) {
      if (await this.failOverRemoteStep(runId, stepId, agent, "tokens still out", { canWait: true, resuming: true })) return;
    } else if (await this.failOverStep(runId, stepId, agent, "tokens still out", { resuming: true, attemptNo: attempt.n })) return;
    // No wait left (max_wait spent, or the new agent could not start): the failure goes to the manager.
    await this.store.mutate(runId, (current) => {
      const last = engine.currentAttempt(current, stepId);
      if (last && attemptAgent(last) === agent) last.waiting = null;
    });
    await this.onStepTurnEnded(runId, agent, "failed", false);
  }

  /**
   * A step's turn completed without a report: ask the agent once, in the same conversation, before
   * waking the manager. Paseo binds plugin tools to the plugin instance a session opened with, so a
   * plugin reload during a long turn makes report_step_result "not found" until the agent's next
   * prompt reopens the session; this prompt is that reopening. Returns false if it could not be sent.
   */
  private async remindToReport(runId: string, stepId: string, agentId: string, attemptNo: number): Promise<boolean> {
    await this.store.mutate(runId, (current) => {
      if (current.planningOnly && current.steps[stepId]?.attempts.at(-1)?.n !== attemptNo) return;
      current.steps[stepId]!.attempts.at(-1)!.reminded = true;
    });
    try {
      this.guardDispatch(runId, stepId, agentId, attemptNo);
      await this.sendStepContinuation(runId, stepId, agentId, () => this.api().agents.ref(agentId).send(reportReminder(stepId)));
    } catch (error) {
      console.error(`[playbooks] could not remind step "${stepId}" of ${runId} to report:`, errorText(error));
      return false;
    }
    this.armTimeout(this.store.get(runId)!, stepId);
    return true;
  }

  /** `remindToReport` for a step on another host, told what was wrong with its result. */
  private async remindRemoteStep(runId: string, stepId: string, agent: AgentKey, attemptNo: number, problem = "it has no result"): Promise<boolean> {
    // Its conversation was read over the network: the run may have been canceled or paused since.
    const waiting = () => {
      const run = this.store.get(runId);
      const attempt = run && isActive(run) && !isPaused(run) ? this.remoteAttempt(runId, stepId, agent) : null;
      return attempt?.n === attemptNo ? attempt : null;
    };
    const attempt = waiting();
    if (!attempt) return false;
    const { host, agentId } = attempt;
    try {
      const handle = (await this.hosts.api(host)).agents.ref(agentId);
      const saved = await this.store.mutate(runId, (current) => {
        const last = current.steps[stepId]?.attempts.at(-1);
        if (current.steps[stepId]?.status !== "running" || !last || attemptAgent(last) !== agent || last.n !== attemptNo || !isActive(current) || isPaused(current)) return false;
        last.reminded = true;
        this.owe(runId, stepId, last, remoteReportReminder(stepId, problem));
        return true;
      });
      if (!saved) return false;
      // Paused at this very moment: it is saved, and sent once the run goes on.
      if (waiting()) await this.sendOwed(runId, stepId, host, handle);
    } catch (error) {
      console.error(`[playbooks] could not remind step "${stepId}" of ${runId} to report on its host:`, hostText(errorText(error)));
      const owed = this.remoteAttempt(runId, stepId, agent)?.owed;
      // Surely not sent, or not even saved: the turn ends without a result. Else whoever follows the agent finds out whether it arrived.
      if (!owed) return false;
      if (neverSent(error) || refusedByHost(error)) {
        await this.clearOwed(runId, stepId, owed);
        return false;
      }
    }
    this.armTimeout(this.store.get(runId)!, stepId);
    this.watchRemoteStep(runId, stepId, agent);
    return true;
  }

  /** Whether it works for a run: a step's or a decider's agent. */
  private worksForRun(agent: AgentKey): boolean {
    return this.stepRunOf(agent) !== null || this.deciderOf(agent) !== null;
  }

  /** An agent the plugin set up: a manager, or a step or decider agent of a run. */
  private isRunAgent(agent: AgentKey): boolean {
    return this.runsOfManager(agent).length > 0 || this.worksForRun(agent);
  }

  /**
   * After a plugin reload: reloads the idle agents whose session holds the old plugin's tools
   * (those still running are reloaded when their turn ends). Off with `reload_stale_sessions: false`.
   */
  private async reloadStaleSessions(): Promise<void> {
    const started = Date.now();
    const loopDelay = monitorEventLoopDelay({ resolution: 10 });
    loopDelay.enable();
    const listed = await this.api().agents.list({});
    let reloaded = 0;
    let gone = 0;
    let busy = 0;
    const failed = new Map<string, number>();
    const candidates = listed.entries.map(({ agent }) => agent).filter((agent) => !agent.archivedAt && agent.status === "idle");
    // A running agent is reloaded when its turn ends (onTurnEnded). A few reloads at a time, with a
    // yield between two: each one makes the daemon call back (session-open hook) and must not starve hooks and RPCs.
    let next = 0;
    const worker = async () => {
      while (next < candidates.length) {
        const agent = candidates[next++]!;
        const outcome = await this.sessions.tryReload(this.api(), agent.id, { quiet: true, known: agent.labels?.[STEP_LABEL] !== undefined || agent.labels?.[GATE_LABEL] !== undefined || this.isRunAgent(agent.id) });
        if (outcome.kind === "reloaded") reloaded++;
        else if (outcome.kind === "gone") gone++;
        else if (outcome.kind === "busy") busy++;
        else if (outcome.kind === "failed") failed.set(outcome.reason, (failed.get(outcome.reason) ?? 0) + 1);
        await new Promise<void>((resolve) => setTimeout(resolve, this.options.reloadPauseMs ?? 20));
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.options.reloadConcurrency ?? RELOAD_CONCURRENCY, candidates.length) }, worker));
    loopDelay.disable();
    const maxLoopDelayMs = Math.round(loopDelay.max / 1e6);
    const stale = new Set(this.sessions.staleIds());
    const running = listed.entries.filter(({ agent }) => !agent.archivedAt && agent.status !== "idle" && stale.has(agent.id)).length;
    const failures = [...failed].map(([reason, count]) => `${count}× ${reason}`).join("; ");
    if (reloaded + gone + busy + running + failed.size > 0) {
      console.log(`[playbooks] session reload after the plugin update: ${reloaded} reloaded, ${gone} skipped because their working directory is gone, ${running + busy} deferred (mid-turn: reloaded when the turn ends, or retried), ${[...failed.values()].reduce((a, b) => a + b, 0)} failed${failures ? ` (${failures}); retrying` : ""}; took ${((Date.now() - started) / 1000).toFixed(1)}s, max event-loop delay ${maxLoopDelayMs}ms`);
    }
  }

  /** Lifecycle hook: any agent's turn ended. */
  async onTurnEnded(agentId: string, outcome: "completed" | "failed" | "canceled", parentAgentId: string | null = null, providerError = ""): Promise<void> {
    // Its host is this daemon: whoever waits for it there reads its result, and records its tokens.
    if (this.hostedNamesakes(agentId).length > 0 && (await this.keyHere(agentId)) !== agentId) return;
    const safetyDiagnostic = isProviderSafetyDiagnostic(providerError);
    const initialStep = this.stepRunOf(agentId);
    const initialAttempt = initialStep?.run.steps[initialStep.stepId]?.attempts.at(-1)?.n;
    // First, while the agent is idle: what follows may send it a new turn.
    const reloaded = await this.sessions.reloadIfStale(this.api(), agentId, { known: this.isRunAgent(agentId) });
    if (reloaded && initialStep) this.stepPromptBaselines.get(initialStep.run.id)?.delete(initialStep.stepId);
    await this.recordUsage(agentId);
    if (await this.onProjectPlaybooksManagerTurnEnded(agentId, parentAgentId, outcome).catch((error) => (console.error("[playbooks] ProjectPlaybooksManager turn handling failed:", errorText(error)), false))) return;
    const decider = this.deciderOf(agentId);
    if (decider) return this.onDeciderTurnEnded(decider.run.id, decider.gate.id, agentId, outcome);
    const step = this.stepRunOf(agentId);
    if (step && (!engine.stepDef(step.run, step.stepId).reuseAgentOnReentry
      || (initialStep?.run.id === step.run.id && initialStep.stepId === step.stepId && initialAttempt === step.run.steps[step.stepId]!.attempts.at(-1)?.n))) {
      await this.onStepTurnEnded(step.run.id, agentId, outcome, true, safetyDiagnostic);
    }
    const managedRuns = this.runsOfManager(agentId).filter((run) => isActive(run) && !run.archivedAt);
    if (managedRuns.length > 0) {
      const page = safetyDiagnostic ? null : (await this.api().agents.ref(agentId).timeline?.refetch({ direction: "tail", limit: 30 }).catch(() => null)) ?? null;
      if (safetyDiagnostic || (page && hasProviderSafetyStop(page.entries as never))) {
        for (const managed of managedRuns) {
          await this.store.mutate(managed.id, (run) => {
            if (isActive(run) && !run.archivedAt && run.managerAgentId === agentId) {
              engine.pauseRun(run, nowIso(), { agentId, stepId: null });
            }
          });
        }
        this.busyManagers.delete(agentId);
        return;
      }
    }
    const handoff = this.pendingHandoffs.get(agentId);
    if (handoff) {
      this.pendingHandoffs.delete(agentId);
      this.busyManagers.delete(agentId);
      for (const id of handoff) {
        const run = this.store.get(id);
        if (!run || run.managerAgentId !== agentId || isTerminal(run.status)) continue;
        await this.enqueue(id, [managerTakeover(run, engine.readySteps(run))]);
      }
      await this.api().agents.ref(agentId).reload();
      await this.onManagerTurnEnded(agentId);
      return;
    }
    for (const managerRun of managedRuns) {
      if (outcome === "canceled") break;
      const quota = await this.managerQuota(agentId, outcome).catch(() => undefined);
      if (quota) {
        this.busyManagers.delete(agentId);
        await this.recoverManager(managerRun.id, agentId, "provider quota", undefined, outcome).catch((error) =>
          console.error(`[playbooks] manager recovery of ${managerRun.id}:`, errorText(error)));
        continue;
      }
      if (quota === null && outcome === "completed" && managerRun.managerQuotaBlockedId === agentId) {
        await this.store.mutate(managerRun.id, (run) => {
          if (run.managerAgentId === agentId) run.managerQuotaBlockedId = null;
        });
      }
    }
    await this.onManagerTurnEnded(agentId);
    await this.askGatesInChat().catch((error) => console.error("[playbooks] gate question failed:", errorText(error)));
    await this.cleanupEndedWorktrees().catch((error) => console.error("[playbooks] worktree cleanup failed:", errorText(error)));
    this.kickArchives();
  }

  /** Where the tokens went (see shared/analytics.ts), over the runs on disk. */
  async analytics(options: { days?: number | undefined; playbook?: string | undefined; projectId?: string | undefined; timeZone?: string | undefined; limit?: number | undefined } = {}): Promise<Analytics> {
    const since = options.days ? new Date(Date.now() - options.days * 86_400_000).toISOString() : null;
    return analyze(this.store.list(), { since, playbook: options.playbook ?? null, projectId: options.projectId ?? null, agents: await this.usageLedger.list(), rates: this.costs.rows(), timeZone: options.timeZone ?? null, ...(options.limit ? { limit: options.limit } : {}) });
  }

  /**
   * Records what the agent spent since its last turn: `lastUsage` is cumulative for the session, so the
   * ledger turns it into a delta, which goes to the step attempt, gate decider or manager run it belongs
   * to. Every agent that ends a turn goes in the ledger, also those outside the runs.
   */
  private async recordUsage(agentId: string): Promise<void> {
    try {
      const managed = this.runsOfManager(agentId);
      const active = managed.filter(isActive);
      // A shared turn has one provider reading. Leave it unattributed instead of billing a random run.
      const run = this.deciderOf(agentId)?.run ?? this.stepRunOf(agentId)?.run ?? (active.length > 1 ? undefined : active[0] ?? managed[0]);
      const agent = (await this.api().agents.ref(agentId).refresh())?.agent;
      const reading = agent?.lastUsage;
      if (!agent || !reading) return;
      const decider = this.deciderOf(agentId);
      const found = run ? engine.findAttemptByAgent(run, agentId) : null;
      const stepRole = found ? run!.playbook.steps.find((step) => step.id === found.stepId)?.role ?? null : null;
      const kind = decider ? "decider" : found ? "step" : run?.managerAgentId === agentId ? "manager" : agent.labels?.[PROJECT_PLAYBOOKS_MANAGER_LABEL] !== undefined ? "project_manager" : "other";
      const delta = await this.usageLedger.record(
        agentId,
        { title: agent.title ?? "", kind, role: decider ? decider.gate.decider.role ?? null : stepRole, model: [agent.provider, agent.model].filter(Boolean).join("/") || null, runId: run?.id ?? null },
        reading as UsageReading & { totalCostUsd?: number | null },
      );
      const turnSeq = await this.usageLedger.turnsOf(agentId);
      const row: UsageRow = {
        v: 1,
        ts: new Date().toISOString(),
        agentId,
        turnSeq,
        runId: run?.id ?? null,
        playbook: run?.playbook.id ?? null,
        step: decider ? decider.gate.stepId : found?.stepId ?? null,
        attempt: found && !decider ? found.attempt.n : null,
        role: decider ? decider.gate.decider.role ?? null : stepRole,
        tier: !decider && found ? found.attempt.tier ?? null : run?.managerAgentId === agentId ? run.managerTier ?? null : null,
        provider: agent.provider ?? null,
        model: agent.model ?? null,
        kind,
        delta: { input: delta.inputTokens ?? 0, cacheRead: delta.cachedInputTokens ?? 0, cacheWrite: null, output: delta.outputTokens ?? 0 },
        contextUsed: delta.contextWindowUsedTokens ?? 0,
        costUsd: delta.costUsd,
        retry: !decider && found ? found.attempt.retry ?? null : null,
      };
      void this.usageLog.append(row);
      if (!run) return;
      await this.store.mutate(run.id, (current) => {
        const gate = current.gates.find((candidate) => deciderAgent(candidate) === agentId);
        if (gate) {
          gate.usage = addUsage(gate.usage, delta);
          return;
        }
        const attemptOf = engine.findAttemptByAgent(current, agentId);
        if (attemptOf) {
          const attempt = current.steps[attemptOf.stepId]!.attempts.at(-1)!;
          attempt.usage = addUsage(attempt.usage, delta);
          return;
        }
        if (current.managerAgentId === agentId) current.managerUsage = addUsage(current.managerUsage, delta);
      });
    } catch (error) {
      console.error(`[playbooks] could not record usage of ${agentId}:`, errorText(error));
    }
  }

  /** `recordUsage` for an agent on another host, whose turn end is no event here. Marked with the host: it is that host's quota. */
  private async recordRemoteUsage(
    { runId, host, agentId, kind, stepId, role, attempt }: { runId: string; host: StepHost; agentId: string; kind: "step" | "decider"; stepId: string; role: string | null; attempt: Attempt | null },
    save: (run: Run, add: (usage: Usage | null | undefined) => Usage) => void,
  ): Promise<void> {
    try {
      const read = this.hosts.api(host).then((api) => api.agents.ref(agentId).refresh());
      const agent = (await withinDeadline(read, REMOTE_USAGE_MS, host.serverId, "say what its agent spent"))?.agent;
      const reading = remoteReading(agent?.lastUsage);
      if (!agent || !reading) return;
      const run = this.store.get(runId)!;
      const name = (value: unknown) => (typeof value === "string" && value ? hostText(value, 200) : null);
      const [provider, model] = [name(agent.provider), name(agent.model)];
      const delta = await this.usageLedger.record(agentId, { title: name(agent.title) ?? "", kind, role, model: [provider, model].filter(Boolean).join("/") || null, runId, host: host.serverId }, reading);
      void this.usageLog.append({
        v: 1,
        ts: nowIso(),
        agentId,
        host: host.serverId,
        turnSeq: await this.usageLedger.turnsOf(agentId, host.serverId),
        runId,
        playbook: run.playbook.id,
        step: stepId,
        attempt: attempt?.n ?? null,
        role,
        tier: attempt?.tier ?? null,
        provider,
        model,
        kind,
        delta: { input: delta.inputTokens ?? 0, cacheRead: delta.cachedInputTokens ?? 0, cacheWrite: null, output: delta.outputTokens ?? 0 },
        contextUsed: delta.contextWindowUsedTokens ?? 0,
        costUsd: delta.costUsd,
        retry: attempt?.retry ?? null,
      });
      await this.store.mutate(runId, (current) => save(current, (usage) => addUsage(usage, delta)));
    } catch (error) {
      console.error(`[playbooks] could not record usage of ${agentId} on its host:`, hostText(errorText(error)));
    }
  }

  async onAgentArchived(agentId: string, parentAgentId: string | null = null): Promise<void> {
    const at = Date.now();
    this.recentArchives = [...this.recentArchives.filter((entry) => at - entry.at < 5000), { id: agentId, at }];
    this.pendingHandoffs.delete(agentId);
    await this.bus.dropOwner(agentId);
    await this.onPermissionResolved(agentId, null, "the agent was archived").catch((error) => console.error("[playbooks] permission gate close failed:", errorText(error)));
    // Its host is this daemon: whoever waits for it there sees that it is gone.
    if (this.hostedNamesakes(agentId).length > 0 && (await this.keyHere(agentId)) !== agentId) return;
    const decider = this.deciderOf(agentId);
    if (decider) {
      this.stoppedDeciders.add(agentId);
      await this.escalate(decider.run.id, decider.gate.id, "its agent was archived before deciding");
      return;
    }
    for (const active of this.runsOfManager(agentId).filter(isActive)) {
      if (isPipeline(active)) {
        await this.managerOperation(active.id, () => this.store.mutate(active.id, run => {
          if (run.managerAgentId === agentId) engine.replaceManager(run, "", "pipeline owner archived", nowIso());
        }));
        continue;
      }
      const adopted = active.callerManagerId === agentId
        ? await this.adoptOrphanedRun(active.id, null)
        : parentAgentId !== null && (await this.archivedWithParent(parentAgentId)) && (await this.adoptOrphanedRun(active.id, parentAgentId));
      if (!adopted) await this.failManagerLost(active.id, "manager lost (archived)", await this.archiveCause(agentId, parentAgentId, active.workspaceId), parentAgentId);
    }
    // Archiving the manager archives its runs (an adopted one is no longer its own; another active one was just failed).
    for (const run of this.runsOfManager(agentId)) {
      if (!run.archivedAt) await this.archiveRun(run.id).catch(() => undefined);
    }
    const step = this.stepRunOf(agentId);
    if (step) await this.onStepTurnEnded(step.run.id, agentId, "lost");
  }

  /** Agents archived in the last few seconds, to tell a batch archive from a single one. */
  private recentArchives: Array<{ id: string; at: number }> = [];

  /**
   * What the plugin can tell about an archive: the host's hook names the agent and its parent,
   * not who called it (an agent, the UI, a workspace archive or a cleanup), so the cause lists
   * the evidence: a cascade from an archived parent, a workspace that is gone, and the other
   * managers archived within the same couple of seconds.
   */
  private async archiveCause(agentId: string, parentAgentId: string | null, workspaceId: string): Promise<string> {
    const parts = [`manager ${agentId} was archived; the host does not say by whom (an agent, the UI, a workspace archive or a cleanup)`];
    if (parentAgentId) parts.push(`its parent ${parentAgentId} is ${(await this.archivedWithParent(parentAgentId)) ? "archived too" : "still active"}`);
    const origin = await this.workspaceOf(workspaceId).then((found) => (found ? "still exists" : "is gone"), () => "could not be checked");
    parts.push(`workspace ${workspaceId} ${origin}`);
    const now = Date.now();
    const together = this.recentArchives.filter((entry) => entry.id !== agentId && now - entry.at < 2000 && this.runsOfManager(entry.id).length > 0).map((entry) => entry.id);
    if (together.length > 0) parts.push(`other managers archived within 2 s: ${together.join(", ")} (one batch, probably one source)`);
    return parts.join("; ");
  }

  /**
   * Fails a run whose manager is gone, records why in its history, and tells the agent that
   * created the manager (the plugin has no push notification or Slack facility; the run's
   * failure shows in the panel and in list_runs).
   */
  private async failManagerLost(runId: string, reason: string, cause: string, notify: string | null): Promise<void> {
    const before = this.store.get(runId)!;
    const reached = Object.entries(before.steps).filter(([, state]) => state.status === "running" || state.status === "reported" || state.status === "waiting").map(([id]) => id);
    await this.store.mutate(runId, (current) => engine.noteEvent(current, "manager_archived", null, cause, nowIso()));
    await this.failRun(runId, reason);
    if (!notify) return;
    const run = this.store.get(runId)!;
    const restartable = run.playbook.steps.filter((step) => restartBlocker(run, step.id) === null).map((step) => step.id);
    const parent = await this.api().agents.ref(notify).refresh().catch(() => null);
    if (!parent || parent.agent.archivedAt) return;
    await this.api().agents.ref(notify).send(managerLostNotice(run, reached, restartable, cause)).catch((error: unknown) => console.error(`[playbooks] could not tell agent ${notify} that run ${runId} lost its manager:`, errorText(error)));
  }

  /** Whether the agent was archived by Paseo's cascade from its archived parent, not on its own. */
  private async archivedWithParent(parentAgentId: string): Promise<boolean> {
    const parent = await this.api().agents.ref(parentAgentId).refresh().catch(() => null);
    return !parent || Boolean(parent.agent.archivedAt);
  }

  async onWorkspaceArchived(workspaceId: string): Promise<void> {
    for (const run of this.store.list().filter((candidate) => candidate.workspaceId === workspaceId)) {
      // A cancellation can trigger workspace archiving. Keep its saved run for get_run and restart_run.
      if (isActive(run)) await this.cancelRun(run.id, "worktree archived", null).catch(() => undefined);
      if (run.status === "canceled") continue;
      const wt = this.store.get(run.id)?.worktree;
      if (wt && wt.state !== "removed") await this.dropWorktree(run.id, wt, await this.repoOf(run, wt), true).catch((error: unknown) => console.error(`[playbooks] could not remove the worktree of ${run.id}:`, errorText(error)));
      await this.dropRunScripts(run.id);
      // Keep finished runs readable after the workspace and manager are gone.
      if (!isTerminal(run.status)) await this.store.delete(run.id);
    }
    this.reservations.delete(workspaceId);
    await this.admitQueued();
  }

  private clearTimeout(agent: AgentKey): void {
    for (const timers of [this.timers, this.watches]) {
      const timer = timers.get(agent);
      if (timer) clearTimeout(timer);
      timers.delete(agent);
    }
  }

  /** Arms the step's timeout and, for an agent step, its silence check. */
  private armTimeout(run: Run, stepId: string): void {
    const step = engine.stepDef(run, stepId);
    const attempt = run.steps[stepId]!.attempts.at(-1);
    if (!attempt) return;
    // An attempt waiting for tokens has no timeout or silence check: its new agent gets them whole.
    if (attempt.waiting) return;
    const agent = attemptAgent(attempt);
    this.clearTimeout(agent);
    this.armWatch(run, stepId, Date.parse(attempt.reopenedAt ?? attempt.startedAt));
    const timeoutMs = attemptTimeoutMs(step, attempt);
    if (!timeoutMs) return;
    // Waiting on other PRs or runs is not the step taking long: no timer while it waits, and the waits that are over push the deadline back.
    if (attempt.dependencyWait) return;
    const due = Date.parse(attempt.reopenedAt ?? attempt.startedAt) + timeoutMs + attemptWaitedMs(attempt) - Date.now();
    const timer = setTimeout(() => void this.onTimeout(run.id, stepId, agent, timeoutMs, attempt.n), Math.max(0, due));
    (timer as unknown as { unref?: () => void }).unref?.();
    this.timers.set(agent, timer);
  }

  /**
   * Schedules the silence check of a running agent step: when it has shown no activity for
   * its `silence` (since `activeAt`), or shortly before its timeout, whichever comes first,
   * and not before `notBefore`.
   */
  private armWatch(run: Run, stepId: string, activeAt: number, notBefore = 0): void {
    const step = engine.stepDef(run, stepId);
    const attempt = run.steps[stepId]!.attempts.at(-1);
    // No manager (manager.mode: none): no stall handling beyond the step's own `timeout`; the silence reminder is a nudge.
    if (!attempt || isManagerless(run) || isAgentlessAttempt(attempt.agentId) || attempt.silenceReminded || run.steps[stepId]!.status !== "running") return;
    const due = silenceDue(step, attempt, activeAt);
    if (due === null) return;
    const agent = attemptAgent(attempt);
    const existing = this.watches.get(agent);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => void this.checkSilence(run.id, stepId, agent), Math.max(0, due - Date.now(), notBefore - Date.now()));
    (timer as unknown as { unref?: () => void }).unref?.();
    this.watches.set(agent, timer);
  }

  /**
   * A running step agent went silent, or its timeout is close: ask it once, in its turn, to
   * report or say what it is waiting for, and tell the manager. Otherwise check again later.
   */
  async checkSilence(runId: string, stepId: string, agent: AgentKey): Promise<void> {
    this.watches.delete(agent);
    const run = this.store.get(runId);
    const attempt = run?.steps[stepId]?.attempts.at(-1);
    if (!run || isManagerless(run) || !attempt || attemptAgent(attempt) !== agent || attempt.silenceReminded || run.steps[stepId]!.status !== "running") return;
    if (attempt.host) return this.checkRemoteSilence(runId, stepId, agent);
    const { agentId } = attempt;
    const step = engine.stepDef(run, stepId);
    const snapshot = await this.api().agents.ref(agentId).refresh().catch(() => null);
    // An agent that is not running has ended its turn: the turn-end hook handles it.
    if (!snapshot || snapshot.agent.status !== "running") return;
    const now = Date.now();
    const windowStart = Date.parse(attempt.reopenedAt ?? attempt.startedAt);
    // The newest timeline entry (a message, a tool call) is the agent's last activity.
    const page = await this.api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1 }).catch(() => null);
    const lastActivity = Date.parse((page?.entries.at(-1) as { timestamp?: string } | undefined)?.timestamp ?? "");
    const activeAt = Math.max(windowStart, Number.isNaN(lastActivity) ? windowStart : lastActivity);
    const due = silenceDue(step, attempt, activeAt);
    if (due === null) return;
    if (due > now) {
      this.armWatch(run, stepId, activeAt);
      return;
    }
    // A paused run sends nothing: look again in a minute.
    if (isPaused(run)) {
      this.armWatch(run, stepId, activeAt, now + 60_000);
      return;
    }
    const timeoutMs = attemptTimeoutMs(step, attempt);
    const deadline = timeoutMs ? windowStart + timeoutMs : null;
    // Past its timeout: the timeout ends the step.
    if (deadline !== null && now >= deadline) return;
    const silentMin = Math.round((now - activeAt) / 60_000);
    const leftMin = deadline !== null && deadline - now <= timeoutLead(timeoutMs!) ? Math.max(1, Math.round((deadline - now) / 60_000)) : null;
    const marked = await this.store.mutate(runId, (current) => {
      const last = current.steps[stepId]!.attempts.at(-1)!;
      if (last.n !== attempt.n || last.agentId !== agentId || last.silenceReminded || current.steps[stepId]!.status !== "running") return false;
      last.silenceReminded = true;
      return true;
    });
    if (!marked) return;
    try {
      this.guardDispatch(runId, stepId, agentId, attempt.n);
      await this.sendStepContinuation(runId, stepId, agentId, () => this.api().agents.ref(agentId).send(silenceReminder(stepId, silentMin, leftMin), { activeTurnBehavior: "steer" }));
    } catch (error) {
      console.error(`[playbooks] could not remind silent step "${stepId}" of ${runId}:`, errorText(error));
      return;
    }
    const why = leftMin !== null ? `its timeout fires in about ${leftMin} min` : `it has shown no activity for ${silentMin} min`;
    await this.enqueue(runId, [
      `step "${stepId}" attempt ${attempt.n} is still running and ${why}. The plugin asked it to report, or say what it is waiting for. Nothing to do now: you are woken when its turn ends.`,
    ]);
    await this.deliver(runId);
  }

  /** `checkSilence` for a step on another host. */
  private async checkRemoteSilence(runId: string, stepId: string, agent: AgentKey): Promise<void> {
    const run = this.store.get(runId);
    const attempt = run?.steps[stepId]?.attempts.at(-1);
    if (!run || isManagerless(run) || !attempt || attemptAgent(attempt) !== agent || attempt.silenceReminded || run.steps[stepId]!.status !== "running") return;
    const step = engine.stepDef(run, stepId);
    if (!attempt.host) return;
    const { agentId } = attempt;
    const api = await this.hosts.api(attempt.host).catch(() => null);
    if (!api) return;
    const snapshot = await api.agents.ref(agentId).refresh().catch(() => null);
    // An agent that is not running has ended its turn: the turn-end hook handles it.
    if (!snapshot || snapshot.agent.status !== "running") return;
    const now = Date.now();
    const windowStart = Date.parse(attempt.reopenedAt ?? attempt.startedAt);
    // The newest timeline entry (a message, a tool call) is the agent's last activity.
    const page = await api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1 }).catch(() => null);
    const lastActivity = Date.parse((page?.entries.at(-1) as { timestamp?: string } | undefined)?.timestamp ?? "");
    const activeAt = Math.max(windowStart, Number.isNaN(lastActivity) ? windowStart : lastActivity);
    const due = silenceDue(step, attempt, activeAt);
    if (due === null) return;
    if (due > now) {
      this.armWatch(run, stepId, activeAt);
      return;
    }
    // A paused run sends nothing: look again in a minute.
    if (isPaused(run)) {
      this.armWatch(run, stepId, activeAt, now + 60_000);
      return;
    }
    const timeoutMs = attemptTimeoutMs(step, attempt);
    const deadline = timeoutMs ? windowStart + timeoutMs : null;
    // Past its timeout: the timeout ends the step.
    if (deadline !== null && now >= deadline) return;
    const silentMin = Math.round((now - activeAt) / 60_000);
    const leftMin = deadline !== null && deadline - now <= timeoutLead(timeoutMs!) ? Math.max(1, Math.round((deadline - now) / 60_000)) : null;
    const marked = await this.store.mutate(runId, (current) => {
      const last = current.steps[stepId]!.attempts.at(-1)!;
      if (last.n !== attempt.n || attemptAgent(last) !== agent || last.silenceReminded || current.steps[stepId]!.status !== "running") return false;
      last.silenceReminded = true;
      return true;
    });
    if (!marked) return;
    try {
      // Its turn may have ended while the host was read: a prompt would start another one.
      if (this.remoteEnds.has(agent) || !this.remoteAttempt(runId, stepId, agent)) return;
      await this.sendRemote(agent, async () => {
        if (this.remoteAttempt(runId, stepId, agent)) await api.agents.ref(agentId).send(remoteSilenceReminder(stepId, silentMin, leftMin), { activeTurnBehavior: "steer" });
      });
    } catch (error) {
      console.error(`[playbooks] could not remind silent step "${stepId}" of ${runId}:`, errorText(error));
      return;
    }
    const why = leftMin !== null ? `its timeout fires in about ${leftMin} min` : `it has shown no activity for ${silentMin} min`;
    await this.enqueue(runId, [
      `step "${stepId}" attempt ${attempt.n} is still running and ${why}. The plugin asked it to report, or say what it is waiting for. Nothing to do now: you are woken when its turn ends.`,
    ]);
    await this.deliver(runId);
  }

  private async onTimeout(runId: string, stepId: string, agent: AgentKey, timeoutMs: number, attemptNo?: number): Promise<void> {
    const run = this.store.get(runId);
    const attempt = run?.steps[stepId]?.attempts.at(-1);
    if (!run || !attempt || attemptAgent(attempt) !== agent || run.steps[stepId]!.status !== "running" || (attemptNo !== undefined && attempt.n !== attemptNo)) return;
    this.timers.delete(agent);
    const { agentId } = attempt;
    // In a dependency wait: not timed out (the wait's end arms the timeout again, later by what was waited).
    if (attempt.dependencyWait) return;
    if (isHandoffAttempt(agentId)) {
      if (engine.stepDef(run, stepId).handoffReceipt) return this.reconcileReceipt(runId, stepId, agentId);
      await this.withdrawHandoff(runId, agentId, `its hand-off step timed out after ${Math.round(timeoutMs / 60000)} min`);
      await this.finishHandoff(runId, stepId, agentId, { outcome: "failure", summary: `timed out after ${Math.round(timeoutMs / 60000)} min waiting for its job`, outputs: {} });
      return;
    }
    if (isFanoutAttempt(agentId)) {
      await this.cancelFanoutChildren(runId, agentId, "its fan-out step timed out");
      await this.finishFanout(runId, stepId, agentId, { outcome: "failure", summary: `timed out after ${Math.round(timeoutMs / 60000)} min waiting for its runs`, outputs: {} });
      return;
    }
    if (isScriptAttempt(agentId)) {
      const checks = attempt.checks;
      // The last line the script printed is usually the reason it never finished ("not yet" forever): show it.
      const lastLine = (attempt.lastMessage ?? "").split("\n").map((line) => line.trim()).filter(Boolean).at(-1);
      await this.finishScript(runId, stepId, agentId, { outcome: "failure", summary: `timed out after ${Math.round(timeoutMs / 60000)} min (${checks} check(s))${lastLine ? `; last output: ${lastLine.slice(0, 300)}` : ""}`, outputs: {} }, "timeout");
      return;
    }
    let stop: RemoteStop | null = null;
    const timedOut = await this.store.mutate(runId, (current) => {
      const last = current.steps[stepId]!.attempts.at(-1)!;
      if (last.n !== attempt.n || attemptAgent(last) !== agent || current.steps[stepId]!.status !== "running") return false;
      if (last.report?.outcome !== "failure") last.report = { outcome: "failure", summary: `timed out after ${Math.round(timeoutMs / 60000)} min`, outputs: {} };
      if (last.host) stop = this.planRemoteStop(current, agentId, last.host, false);
      return true;
    });
    if (!timedOut) return;
    await this.onStepTurnEnded(runId, agent, "timeout");
    if (attempt.host) return stop ? this.tryRemoteStop(runId, stop) : undefined;
    await this.api().agents.ref(agentId).reload().catch(() => undefined);
  }

  // ---------------------------------------------------------------- Start (panel)

  /** Agents of a workspace that can manage a run: not step agents, not archived; most recent first. */
  async workspaceAgents(workspaceId: string) {
    const workspace = await this.lookupWorkspace(workspaceId);
    if (!workspace) throw new UserError("workspace not found");
    const listed = await this.api().agents.list({ filter: { projectKeys: [workspace.projectId] } });
    const recent = (agent: { lastUserMessageAt: string | null; updatedAt: string }) => agent.lastUserMessageAt ?? agent.updatedAt;
    return listed.entries
      .map((entry) => entry.agent)
      .filter((agent) => agent.workspaceId === workspaceId && !agent.archivedAt && !agent.internal && !agent.labels?.[STEP_LABEL])
      .sort((a, b) => recent(b).localeCompare(recent(a)))
      .map((agent) => ({
        id: agent.id,
        title: agent.title ?? null,
        provider: agent.provider,
        status: agent.status,
        managing: this.runsOfManager(agent.id).find(isActive)?.id ?? null,
      }));
  }

  /** Makes an existing agent of the workspace the manager: creates the run here, reloads the agent for the tools, sends the kickoff. */
  private async startWithAgent(workspaceId: string, agentId: string, playbook: Playbook, inputs: Record<string, VarValue>, options: { autoStart?: boolean | undefined; priority?: number | undefined; quotaExempt?: boolean | undefined; subscribeToCompletion?: ((runId: string) => Promise<void | string>) | undefined } = {}) {
    const handle = this.api().agents.ref(agentId);
    const agent = (await handle.refresh())?.agent;
    if (!agent || agent.archivedAt) throw new UserError("that agent no longer exists");
    if (agent.workspaceId !== workspaceId) throw new UserError("that agent is not in this workspace");
    if (agent.labels?.[STEP_LABEL]) throw new UserError("a step agent cannot manage a run");
    const run = await this.startPlaybook({ id: agentId, workspaceId, cwd: agent.cwd }, playbook.id, inputs, { playbook, hold: options.autoStart === false, ...(options.priority !== undefined ? { priority: options.priority } : {}), ...(options.quotaExempt ? { quotaExempt: true } : {}), ...(options.subscribeToCompletion ? { beforeCreate: async (runId) => { await options.subscribeToCompletion?.(runId); } } : {}) });
    // A busy agent is never interrupted: the kickoff waits for the end of its current turn.
    if (agent.status === "running" || this.busyManagers.has(agentId)) {
      this.pendingHandoffs.set(agentId, [...(this.pendingHandoffs.get(agentId) ?? []), run.id]);
      return { status: "started" as const, workspaceId, managerAgentId: agentId, runId: run.id, queued: true };
    }
    await this.handOff(agentId, run.id, true);
    return { status: "started" as const, workspaceId, managerAgentId: agentId, runId: run.id, queued: false };
  }

  /** Reloads the agent (session_open then gives it the manager tools) and sends it the kickoff. */
  private async handOff(agentId: string, runId: string, rethrow: boolean, reload = true): Promise<void> {
    const run = this.store.get(runId);
    if (!run || isTerminal(run.status)) return;
    try {
      const handle = this.api().agents.ref(agentId);
      if (reload) await handle.reload();
      await handle.send(managerTakeover(run, engine.readySteps(run)));
    } catch (error) {
      await this.cancelRun(runId, "could not hand the run to the agent", null).catch(() => undefined);
      if (rethrow) throw error;
      console.error(`[playbooks] hand-off of ${runId} to ${agentId} failed:`, errorText(error));
    }
  }

  /** Agent config of a new Playbook Manager for this playbook. */
  /** The manager's targets (its tier, primary first) with their resolved provider and model. */
  private managerTargets(playbook: Playbook, recoveryFallback: ManagerRecoveryConfig["fallback"] = null) {
    const targets: AgentSettings[] = [playbook.manager, ...(playbook.manager.fallback ?? [])];
    const own = targets.map((target) => {
      const provider = target.provider ?? DEFAULT_PROVIDER;
      return { target, provider, model: target.model ?? (provider === DEFAULT_PROVIDER ? DEFAULT_MODEL : undefined) };
    });
    const all = [...own, ...providerFallbacks(own, playbook.fallback ?? [])];
    // `manager_recovery.fallback` (opt-in): the last resort of a recovery, after the manager's own chain.
    if (recoveryFallback && !all.some((candidate) => candidate.provider === recoveryFallback.provider && candidate.model === recoveryFallback.model)) {
      all.push({ target: inheritTarget({ ...own[0]!.target, provider: own[0]!.provider }, recoveryFallback.provider, recoveryFallback.model), provider: recoveryFallback.provider, model: recoveryFallback.model });
    }
    return all;
  }

  /** `manager_recovery` in effect for a playbook: its own fields, then the user config, then the defaults (retry on, no fallback). */
  private async managerRecovery(playbook: Playbook | undefined): Promise<ManagerRecoveryConfig> {
    const user = await readManagerRecoveryConfig().catch(() => ({}) as Partial<ManagerRecoveryConfig>);
    return {
      retry: playbook?.managerRecovery?.retry ?? user.retry ?? DEFAULT_MANAGER_RECOVERY.retry,
      fallback: playbook?.managerRecovery?.fallback ?? user.fallback ?? DEFAULT_MANAGER_RECOVERY.fallback,
    };
  }

  /** Whether the provider's usage reading is available and shows no window of `provider`/`model` at the playbook's threshold. */
  private async usageShowsHeadroom(playbook: Playbook, provider: string, model: string | undefined): Promise<boolean> {
    if (!playbook.usageCheck) return false;
    const snapshot = await this.usage.read().catch(() => null);
    if (!snapshot || !snapshot.providers.some((entry) => entry.providerId === provider && (entry.status === undefined || entry.status === "available"))) return false;
    return usageBlock(snapshot, provider, model, playbook.usageThreshold) === null;
  }

  /** `exhausted` plus the manager targets whose provider's usage is at the threshold: what a new manager skips. */
  private async managerSkips(playbook: Playbook, exhausted: string[] = [], recoveryFallback: ManagerRecoveryConfig["fallback"] = null): Promise<string[]> {
    const blocks = await this.usageBlocks(playbook, this.managerTargets(playbook, recoveryFallback));
    return [...exhausted, ...blocks.keys()];
  }

  private managerConfig(playbook: Playbook, exhausted: string[] = []): AgentConfig {
    // A multi-entry tier: the first target not out of tokens (nor at the usage threshold) at creation (recovery uses the same configured chain).
    const resolved = this.managerTargets(playbook);
    const { target, provider, model } = resolved.find((candidate) => candidate.model && !exhausted.includes(`${candidate.provider}/${candidate.model}`)) ?? resolved[0]!;
    if (!model) throw new UserError(`no model for the manager on provider "${provider}"; set manager.model in defaults/main.yaml`);
    const config: AgentConfig = { provider: `${provider}/${model}` };
    if (target.mode) config.modeId = target.mode;
    if (target.thinking) config.thinkingOptionId = target.thinking;
    preapprove(config, provider, MANAGER_TOOL_NAMES);
    return withCodexQuestionGuidance(config);
  }

  /**
   * start_playbook called with `workspaceId`, or by a ProjectPlaybooksManager: the run starts in that existing workspace (a new Playbook
   * Manager there) or, with `newWorkspace`, in a new workspace branched off it. The caller is not the manager. A ProjectPlaybooksManager
   * must name a workspace of its own project, and never its own hidden one.
   */
  async isProjectPlaybooksManager(agentId: string): Promise<boolean> {
    return (await this.projectManagerRegistry.findByAgent(agentId)) !== null;
  }

  async startAttachedPlaybook(caller: { id: string; workspaceId: string | null }, input: {
    playbook: string;
    inputs: Record<string, VarValue>;
    managerAgentId?: string | undefined;
    autoStart: boolean;
    priority?: number | undefined;
    quotaExempt: boolean;
    allowDuplicate: boolean;
    notifyOnCompletion?: boolean | undefined;
    requestKey?: LaunchRequestKey | undefined;
    managerTarget?: ExactManagerTarget | undefined;
    checkout?: CheckoutRequest | undefined;
  }) {
    if (!caller.workspaceId) throw new UserError("An attached manager needs the caller's workspace.");
    if (await this.isProjectPlaybooksManager(caller.id)) throw new UserError("A Project Playbooks Manager launches runs outside its hidden workspace.");
    if (input.managerAgentId && input.managerAgentId !== caller.id) {
      const manager = (await this.api().agents.ref(input.managerAgentId).refresh())?.agent;
      if (!manager || manager.archivedAt || manager.workspaceId !== caller.workspaceId || (manager as { parentAgentId?: string | null }).parentAgentId !== caller.id) {
        throw new UserError("managerAgentId must identify the caller or one of its active direct subagents in this workspace.");
      }
    }
    let subscriptionId: string | undefined;
    const subscribeToCompletion = input.notifyOnCompletion ? async (runId: string) => {
      const existing = input.requestKey && (await this.bus.list(caller.id)).find((subscription) =>
        subscription.sink.kind === "agent" && subscription.sink.target === caller.id &&
        Object.keys(subscription.filter).length === 1 && subscription.filter.runId === runId &&
        subscription.types.length === COMPLETION_EVENTS.length && COMPLETION_EVENTS.every((type) => subscription.types.includes(type)));
      const subscription = existing || await this.bus.subscribe(caller.id, { kind: "agent", target: caller.id }, COMPLETION_EVENTS, { runId });
      subscriptionId = subscription.id;
      return subscription.id;
    } : undefined;
    try {
      const result = await this.startFromPanel({
        workspaceId: caller.workspaceId,
        playbook: input.playbook,
        inputs: input.inputs,
        force: input.allowDuplicate,
        sameWorkspace: true,
        agentId: input.managerAgentId,
        managerParentId: input.managerAgentId ? undefined : caller.id,
        autoStart: input.autoStart,
        priority: input.priority,
        quotaExempt: input.quotaExempt,
        subscribeToCompletion,
        requestKey: input.requestKey,
        managerTarget: input.managerTarget,
        checkout: input.checkout,
      });
      return { ...result, ...(subscriptionId ? { subscriptionId } : {}) };
    } catch (error) {
      if (subscriptionId && !input.requestKey) await this.unsubscribeEvents(caller.id, subscriptionId).catch(() => undefined);
      throw error;
    }
  }

  async startPlaybookInWorkspace(caller: { id: string; workspaceId: string | null }, input: { projectId?: string | undefined; playbook: string; inputs: Record<string, VarValue>; workspaceId: string | undefined; newWorkspace: boolean; autoStart?: boolean; workspaceName?: string | undefined; priority?: number | undefined; quotaExempt?: boolean | undefined; allowDuplicate?: boolean | undefined; reuseDuplicate?: boolean | undefined; requestKey?: LaunchRequestKey | undefined }, background?: BackgroundLaunch) {
    if (background) await this.loadLaunchJobs();
    if (input.projectId) {
      if (input.workspaceId || !input.newWorkspace) throw new UserError("projectId requires a new target workspace.");
      const root = await this.projectRootFor(caller.id, input.projectId);
      return this.startFromVerifiedProject(input.projectId, root, input, background);
    }
    const isProjectPlaybooksManager = await this.isProjectPlaybooksManager(caller.id);
    if (input.workspaceName && !input.newWorkspace) throw new UserError("workspaceName names the new workspace: pass it with newWorkspace");
    // Without workspaceId a ProjectPlaybooksManager branches the new workspace off its own (hidden) one, which is the project's root checkout.
    const baseId = input.workspaceId ?? (isProjectPlaybooksManager && input.newWorkspace ? caller.workspaceId : !isProjectPlaybooksManager ? caller.workspaceId : null);
    if (!baseId) throw new UserError("workspaceId is missing: name a workspace of this project (list_workspaces) to branch the new workspace off");
    if (!input.newWorkspace && isProjectPlaybooksManager && (!input.workspaceId || input.workspaceId === caller.workspaceId)) throw new UserError("a ProjectPlaybooksManager never runs in its own hidden workspace: pass workspaceId of an existing workspace, or start the run in a new one");
    if (!input.newWorkspace && !(await this.isIsolatedPlaybook(baseId, input.playbook))) throw new UserError(`"${input.playbook}" has no \`isolation: { mode: worktree }\`: it starts in a new workspace, never in an existing one`);
    const workspace = await this.lookupWorkspace(baseId);
    if (!workspace) throw new UserError(isProjectPlaybooksManager && !input.workspaceId ? "the ProjectPlaybooksManager's own workspace is gone, so there is no project root to branch the new workspace off: pass workspaceId (list_workspaces)" : `workspace "${baseId}" not found (list_workspaces lists them)`);
    // Fail closed: when the caller's project cannot be determined, nothing says the workspace is the caller's own.
    if (!caller.workspaceId) throw new UserError("cannot check that workspace against the caller's project: the caller has no workspace");
    const callerProject = (await this.lookupWorkspace(caller.workspaceId))?.projectId;
    if (!callerProject) throw new UserError("cannot check that workspace against the caller's project: the caller's own workspace is not listed (list_workspaces)");
    if (workspace.projectId !== callerProject) throw new UserError("that workspace belongs to another project");
    if (isProjectPlaybooksManager && input.newWorkspace && !input.workspaceId && (await this.projectManagerRegistry.findByAgent(caller.id))?.projectId === workspace.projectId) {
      return this.startFromVerifiedProject(workspace.projectId, workspace.projectRootPath, input, background);
    }
    const started = await this.startFromPanel({ workspaceId: workspace.id, playbook: input.playbook, inputs: input.inputs, force: input.allowDuplicate === true, sameWorkspace: !input.newWorkspace, autoStart: input.autoStart !== false, workspaceName: input.workspaceName, priority: input.priority, quotaExempt: input.quotaExempt, requestKey: input.requestKey }, undefined, background);
    if (started.status === "duplicate" && input.reuseDuplicate) return started;
    if (started.status === "duplicate") throw new UserError(`${started.message} Not started again.`);
    return started;
  }

  async startFromDialog(input: Parameters<Runtime["startFromPanel"]>[0]) {
    let reportWorkspace!: (result: { status: "preparing"; workspaceId: string; runId: string }) => void;
    const preparing = new Promise<Parameters<typeof reportWorkspace>[0]>((resolve) => { reportWorkspace = resolve; });
    return Promise.race([this.startFromPanel(input, reportWorkspace), preparing]).catch((error: unknown) => {
      if (error instanceof DeferredStart) return error.launch;
      throw error;
    });
  }

  async preflightExternalPlaybooks(agent: { workspaceId: string | null; cwd: string }, request: CheckoutRequest, dir?: string) {
    const workspace = agent.workspaceId ? await this.lookupWorkspace(agent.workspaceId) : null;
    return this.prepareExternalLaunch(dir ?? workspace?.workspaceDirectory ?? workspace?.projectRootPath ?? agent.cwd, request, workspace?.projectId ?? undefined);
  }

  private async prepareExternalLaunch(workspaceDir: string, request: CheckoutRequest, projectId?: string, pinned?: PinnedCheckout) {
    try {
      const checkout = pinned ?? await resolveExternalCheckout(request);
      const entries = (await externalPlaybooks(workspaceDir, checkout, projectId ? { projectId } : {})).map(({ entry, ...source }) => {
        if (entry.playbook && (!isAdoptable(entry) || entry.playbook.managerMode === "none")) {
          return { ...source, entry: { ...entry, playbook: null, errors: [...entry.errors, "External checkout launches require a standalone worktree-isolated playbook with a manager."] } };
        }
        return { ...source, entry };
      });
      return { checkout, entries };
    } catch (error) {
      throw new UserError(errorText(error), { cause: error });
    }
  }

  async startFromPanel(input: {
    workspaceId: string;
    playbook: string;
    inputs: Record<string, VarValue>;
    after?: StartCondition[] | undefined;
    force: boolean;
    agentId?: string | undefined;
    managerParentId?: string | undefined;
    subscribeToCompletion?: ((runId: string) => Promise<void | string>) | undefined;
    sameWorkspace?: boolean | undefined;
    requestKey?: LaunchRequestKey | undefined;
    managerTarget?: ExactManagerTarget | undefined;
    checkout?: CheckoutRequest | undefined;
    /** false: the new manager creates the run and leaves its ready steps unstarted (default true). */
    autoStart?: boolean | undefined;
    /** Title of the new workspace (only when one is created); empty: the default title. */
    workspaceName?: string | undefined;
    /** A host execution choice for this launch’s workspace. */
    executionId?: string | undefined;
    /** Rate-limit priority of the run (overrides the playbook's); unset: the playbook's. */
    priority?: number | undefined;
    /** Not subject to burn rate limiting (`start_playbook` `quota.exempt`). */
    quotaExempt?: boolean | undefined;
    /** A fan-out step starting a child run: its id (reserved before the workspace exists) and its parent link. */
    child?: { runId: string; parent: NonNullable<Run["parent"]>; attemptId?: string } | undefined;
    /** A project with no workspace: its id and root checkout, instead of `workspaceId` (empty). The run always starts in a new workspace. */
    project?: { id: string; root: string } | undefined;
  }, reportWorkspace?: (result: { status: "preparing"; workspaceId: string; runId: string }) => void, background?: BackgroundLaunch) {
    if (input.project && !input.workspaceId) {
      // No workspace to start in: whatever the caller asked for (this workspace, a given agent), the run gets a new one.
      input = { ...input, agentId: undefined, sameWorkspace: false };
    }
    if (input.workspaceName?.trim() && (input.agentId || input.sameWorkspace)) throw new UserError("workspaceName names a new workspace: it does not apply when the run starts in this one");
    const workspace = input.workspaceId ? await this.lookupWorkspace(input.workspaceId) : input.project ? await this.projectCheckout(input.project) : null;
    if (!workspace) throw new UserError(input.workspaceId ? "workspace not found" : "project not found");
    const workspaceDir = workspace.workspaceDirectory ?? workspace.projectRootPath;
    const prior = input.requestKey && await this.readInPlaceLaunch(input.requestKey);
    if (prior && prior.workspaceId !== workspace.id) throw new UserError("This request_id belongs to another workspace.");
    const prepared = input.checkout ? await this.prepareExternalLaunch(workspaceDir, input.checkout, workspace.projectId, prior?.checkout) : undefined;
    const checkout = prepared?.checkout;
    const entries = prepared?.entries.map(({ entry }) => entry) ?? (await loadPlaybooks(workspaceDir, { projectId: workspace.projectId })).entries;
    const entry = lookup(entries, input.playbook);
    if (!entry?.playbook) throw new UserError(entry ? `playbook "${input.playbook}" is invalid:\n${entry.errors.join("\n")}` : `no playbook "${input.playbook}"`);
    const playbook = { ...entry.playbook, managerMode: background?.managerMode ?? entry.playbook.managerMode };
    const after = [...(playbook.startAfter ?? []), ...(input.after ?? background?.after ?? [])];
    const checkedChild = input.child?.attemptId && playbook.startClaim && playbook.startAfter?.length === 1 &&
      after.length === 1 && "check" in after[0]! ? input.child : null;
    if (after.length > 0) {
      await this.loadLaunchJobs();
      if (input.sameWorkspace || input.agentId || (input.child && !checkedChild) || playbook.singleton || background?.forbidDeferred) {
        throw new UserError("Start prerequisites require a standalone run in a new workspace.");
      }
    }
    if (checkout && !input.sameWorkspace) throw new UserError("repo and baseRef start a run in the caller's workspace.");
    const source = prepared?.entries.find((candidate) => candidate.entry === entry)?.source;
    const external: ExternalRunCheckout | undefined = checkout && source ? {
      checkout,
      definition: { source, ref: source === "origin" ? checkout.ref : null, sha: source === "origin" ? checkout.sha : null, note: null, warning: null },
    } : undefined;
    if (input.executionId && (input.agentId || input.sameWorkspace || input.child || playbook.singleton)) {
      throw new UserError("Execution isolation can only be overridden when starting a standalone playbook in a new workspace.");
    }
    if ((input.managerParentId || (input.agentId && input.sameWorkspace)) && (playbook.singleton || playbook.managerMode === "none")) {
      throw new UserError("Only a playbook with its own manager can use an attached manager.");
    }
    if (!playbook.singleton && (background?.takeOver || background?.expectedManagerId)) throw new UserError("Use adopt_run for an ordinary run.");
    if (playbook.singleton) {
      const run = await this.startPipeline(workspaceDir, workspace.projectId, playbook, background);
      return { status: "started" as const, workspaceId: run.workspaceId, managerAgentId: run.managerAgentId, runId: run.id, queued: false };
    }
    const resolved = engine.resolveRunInputs(playbook, input.inputs);
    if (!resolved.ok) throw new UserError(resolved.errors.join("; "));
    if ((!input.force || after.length > 0) && !prior) {
      const duplicate = this.duplicateOf(workspace.projectId, playbook.id, resolved.inputs, checkout);
      if (duplicate) {
        if (input.managerTarget) throw new UserError(`Run "${duplicate.runId}" already has these inputs. Use its original request_id to recover it, or allow_duplicate to launch with an exact manager target.`);
        return duplicate;
      }
    }
    if (after.length === 0) this.checkConcurrency(playbook, workspace.projectId);
    if ((input.agentId || input.sameWorkspace) && this.recoveringLaunches.has(workspace.id)) throw new UserError("a launch recovery is in progress in this workspace");
    if (input.agentId && playbook.managerMode === "none") throw new UserError(`"${playbook.id}" has no Playbook Manager (manager.mode: none): no agent manages it; start it without choosing one`);
    if (input.sameWorkspace && background?.callerId && playbook.managerMode === "caller") {
      return this.startInPlaceRequest(input.requestKey, prior, workspace, playbook, resolved.inputs, { ...input, agentId: background.callerId }, undefined, external, true);
    }
    if (input.sameWorkspace && (input.requestKey || input.managerTarget || external)) {
      const exactConfig = input.managerTarget ? await this.exactManagerConfig(input.managerTarget) : undefined;
      return this.startInPlaceRequest(input.requestKey, prior, workspace, playbook, resolved.inputs, input, exactConfig, external);
    }
    if (input.agentId) return this.startWithAgent(workspace.id, input.agentId, playbook, resolved.inputs, input);
    if (input.sameWorkspace && playbook.managerMode === "none") {
      const busy = this.workspaceConflict(workspace.id, playbook.isolation.mode === "worktree");
      if (busy) throw new UserError(`this workspace already has an active run (${busy.id}); use "Start in a new workspace"${playbook.isolation.mode === "worktree" ? "" : ", or give the playbook `isolation: worktree` so runs can share a workspace"}`);
      const run = await this.startPlaybook({ id: "", workspaceId: workspace.id, cwd: workspaceDir }, playbook.id, resolved.inputs, { playbook, ...(input.priority !== undefined ? { priority: input.priority } : {}), ...(input.quotaExempt ? { quotaExempt: true } : {}) });
      return { status: "started" as const, workspaceId: workspace.id, managerAgentId: "", runId: run.id, queued: false };
    }
    if (input.sameWorkspace) {
      const busy = this.workspaceConflict(workspace.id, playbook.isolation.mode === "worktree");
      if (busy) throw new UserError(`this workspace already has an active run (${busy.id}); use "Start in a new workspace"${playbook.isolation.mode === "worktree" ? "" : ", or give the playbook `isolation: worktree` so runs can share a workspace"}`);
      // The new agent creates the run itself with start_playbook, which takes this reserved id.
      const runId = `run_${shortId()}`;
      const reservation: Reservation = { runId, projectId: workspace.projectId, branch: null, playbook, inputs: resolved.inputs, ...(input.priority !== undefined ? { priority: input.priority } : {}), ...(input.quotaExempt ? { quotaExempt: true } : {}) };
      this.addReservation(workspace.id, reservation);
      try {
        await input.subscribeToCompletion?.(runId);
        const manager = await this.api().workspaces.ref(workspace.id).agents.create({
          ...(input.managerParentId ? { parent: input.managerParentId } : {}),
          config: this.managerConfig(playbook, await this.managerSkips(playbook)),
          title: `Playbook Manager · ${playbook.title}`,
          labels: { [MANAGER_LABEL]: "true" },
          prompt: managerKickoff(playbook, resolved.inputs, input.autoStart !== false),
        });
        reservation.managerAgentId = manager.id;
        return { status: "started" as const, workspaceId: workspace.id, managerAgentId: manager.id, runId, queued: false };
      } catch (error) {
        this.dropReservation(workspace.id, reservation);
        throw error;
      }
    }
    if (input.child) {
      const parent = this.store.get(input.child.parent.runId);
      const fanout = parent && engine.stepDef(parent, input.child.parent.stepId).fanout;
      const background = fanout?.background === true || ("background" in workspace && workspace.background === true);
      if (checkedChild) {
        return this.withStartClaim(workspace.projectId, playbook, resolved.inputs, checkedChild.runId, false, async () => {
          const assertLive = () => this.assertClaimedChild(checkedChild.parent, checkedChild.runId, checkedChild.attemptId!, resolved.inputs, playbook);
          assertLive();
          const condition = resolveStartConditions(after, resolved.inputs)[0]!;
          if (!("check" in condition)) throw new UserError("A checked fan-out requires one installed check.");
          const { result } = await runStartCheck(path.dirname(this.worktreesDir), condition.check.name, {
            requestId: checkedChild.runId, projectId: workspace.projectId, inputs: condition.check.inputs,
          }, this.launchShutdown.signal);
          if (result.status !== "ready" || result.blockers.length)
            throw new UserError(`Child preflight ${result.status}: ${result.blockers[0]?.detail ?? "not ready"}`);
          assertLive();
          this.checkConcurrency(playbook, workspace.projectId);
          return this.startInNewWorkspace(workspace.projectId, workspaceDir, playbook, resolved.inputs, input.workspaceName,
            { ...checkedChild, background, checkedAttempt: checkedChild.attemptId }, input.priority, input.quotaExempt);
        });
      }
      return this.startInNewWorkspace(workspace.projectId, workspaceDir, playbook, resolved.inputs, input.workspaceName, { ...input.child, background }, input.priority, input.quotaExempt);
    }
    return this.trackNewStart(workspace.projectId, playbook, resolved.inputs, (runId) => this.startInNewWorkspace(workspace.projectId, workspaceDir, playbook, resolved.inputs, input.workspaceName, undefined, input.priority, input.quotaExempt, runId, undefined, input.force, reportWorkspace, background, input.autoStart !== false, input.executionId, after, workspace.projectRootPath), input.force);
  }

  private async verifiedProjectPlaybooks(projectId: string, root: string) {
    const base = await defaultBranch(root);
    if (!base) throw new UserError("the project has no default Git branch to verify");
    const { ref, fetchError } = await freshRefInfo(root, base);
    if (fetchError || ref !== `origin/${base}`) throw new UserError(`could not verify origin/${base} from the project checkout; check daemon Git read access`);
    const sha = await resolveCommit(root, ref);
    const source = await readAtRef(root, sha, { projectId });
    if ("error" in source) throw new UserError(source.error);
    const global = (await loadPlaybooks(root, { projectId })).entries.filter((entry) => isGlobalPlaybook(entry.id));
    return { ref, sha, entries: [...source.loaded.entries, ...global] };
  }

  async listPlaybooksForAgent(agent: { id: string; workspaceId: string | null; cwd: string }) {
    const manager = await this.projectManagerRegistry.findByAgent(agent.id);
    const workspace = agent.workspaceId ? await this.lookupWorkspace(agent.workspaceId) : null;
    if (manager && workspace?.projectId === manager.projectId) return this.verifiedProjectPlaybooks(workspace.projectId, workspace.projectRootPath);
    return loadPlaybooks(agent.cwd, workspace ? { projectId: workspace.projectId } : {});
  }

  private get launchIntentsDir(): string {
    return path.join(path.dirname(this.worktreesDir), "launch-intents");
  }

  private get launchJobsDir() {
    return path.join(this.launchIntentsDir, "jobs");
  }

  private inPlaceLaunchFile(key: string): string {
    return path.join(this.launchIntentsDir, "in-place", `${key}.json`);
  }

  async readInPlaceLaunch(request: LaunchRequestKey): Promise<InPlaceLaunch | undefined> {
    const saved = await readFile(this.inPlaceLaunchFile(request.key), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (saved === null) return;
    const launch = JSON.parse(saved) as InPlaceLaunch;
    if (launch?.key !== request.key || !/^run_[a-f0-9]{6}$/.test(launch.runId) || !launch.workspaceId) {
      throw new UserError("Could not read the saved in-place launch for this request_id.");
    }
    if (launch.fingerprint !== request.fingerprint) throw new UserError("This request_id already belongs to a launch with different arguments.");
    return launch;
  }

  completedInPlaceRequest(launch: InPlaceLaunch) {
    const run = this.store.get(launch.runId);
    if (!run) {
      if (launch.committed) throw new UserError(`The original run "${launch.runId}" is no longer available. Use a new request_id to start another run.`);
      return;
    }
    return {
      status: "started" as const, runId: run.id, workspaceId: launch.workspaceId,
      managerAgentId: launch.managerAgentId ?? run.managerAgentId, queued: launch.queued ?? false,
      ...(launch.subscriptionId ? { subscriptionId: launch.subscriptionId } : {}),
    };
  }

  private async startInPlaceRequest(
    request: LaunchRequestKey | undefined,
    previous: InPlaceLaunch | undefined,
    workspace: { id: string; workspaceDirectory?: string | null; projectRootPath: string },
    playbook: Playbook,
    inputs: Record<string, VarValue>,
    options: Parameters<Runtime["startFromPanel"]>[0],
    exactConfig?: AgentConfig,
    external?: ExternalRunCheckout,
    callerManager = false,
  ) {
    const launch = previous ?? { ...request, runId: `run_${shortId()}`, workspaceId: workspace.id, ...(external ? { checkout: external.checkout } : {}) };
    const file = request && this.inPlaceLaunchFile(request.key);
    const cwd = workspace.workspaceDirectory ?? workspace.projectRootPath;
    this.checkWorkspaceFree(workspace.id, playbook.isolation.mode === "worktree");
    if (this.workspaceStarts.has(workspace.id) || this.recoveringLaunches.has(workspace.id)) throw new UserError("another launch is in progress in this workspace");
    this.recoveringLaunches.set(workspace.id, launch.runId);
    const save = async () => {
      if (!file) return;
      await writeFile(`${file}.tmp`, JSON.stringify(launch), { mode: 0o600, flush: true });
      await rename(`${file}.tmp`, file);
    };
    try {
      if (!previous && file) {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await save();
      }
      if (options.agentId) {
        const agent = (await this.api().agents.ref(options.agentId).refresh())?.agent;
        if (!agent || agent.archivedAt || agent.labels?.[STEP_LABEL] || (!callerManager && agent.workspaceId !== workspace.id)) {
          throw new UserError("The chosen manager must be an active agent in this workspace and cannot be a step agent.");
        }
        launch.managerAgentId = agent.id;
        launch.queued = agent.status === "running" || this.busyManagers.has(agent.id);
        await save();
      }
      if (launch.managerAgentId === undefined) {
        if (playbook.managerMode === "none" && !launch.managerRequest) {
          launch.managerAgentId = "";
        } else {
          if (!launch.managerRequest) {
            launch.managerRequest = {
              ...(options.managerParentId ? { parent: options.managerParentId } : {}),
              config: exactConfig ?? this.managerConfig(playbook, await this.managerSkips(playbook)),
              title: `Playbook Manager · ${playbook.title}`,
            };
            await save();
          }
          launch.managerAgentId = (await this.api().workspaces.ref(workspace.id).agents.create({
            ...launch.managerRequest,
            ...(request ? { idempotencyKey: `playbooks:in-place:${request.key}` } : {}),
            labels: { [MANAGER_LABEL]: "true" },
          })).id;
        }
        await save();
      }
      if (exactConfig) {
        const handle = this.api().agents.ref(launch.managerAgentId);
        const snapshot = (await handle.refresh())?.agent;
        if (!snapshot || snapshot.archivedAt || snapshot.workspaceId !== workspace.id) {
          throw new UserError("Could not verify the selected manager in the caller's workspace before kickoff.");
        }
        const mismatches = [
          `${snapshot.provider}/${snapshot.model}` !== exactConfig.provider ? "provider/model" : null,
          exactConfig.modeId !== undefined && snapshot.currentModeId !== exactConfig.modeId ? "mode" : null,
          exactConfig.thinkingOptionId !== undefined && snapshot.thinkingOptionId !== exactConfig.thinkingOptionId ? "thinking" : null,
        ].filter(Boolean);
        if (mismatches.length > 0) {
          if (!options.agentId) await handle.archive().catch(() => undefined);
          throw new UserError(`Manager "${launch.managerAgentId}" did not match the requested ${mismatches.join(", ")}. Kickoff was withheld.`);
        }
      }
      if (!launch.subscriptionId && options.subscribeToCompletion) {
        const subscriptionId = await options.subscribeToCompletion(launch.runId);
        if (subscriptionId) {
          launch.subscriptionId = subscriptionId;
          await save();
        }
      }
      const run = await this.startPlaybook({ id: launch.managerAgentId, workspaceId: workspace.id, cwd }, playbook.id, inputs, {
        playbook, callerManager, inPlaceLaunchId: launch.runId, hold: options.autoStart === false,
        ...(external ? { external } : {}),
        ...(options.priority !== undefined ? { priority: options.priority } : {}),
        ...(options.quotaExempt ? { quotaExempt: true } : {}),
      });
      launch.committed = true;
      await save();
      if (run.managerRecoveryPrompt && !launch.queued) {
        if (options.agentId && !callerManager) await this.api().agents.ref(launch.managerAgentId).reload();
        await this.deliver(run.id);
      }
      return { status: "started" as const, workspaceId: workspace.id, managerAgentId: launch.managerAgentId, runId: run.id, queued: launch.queued ?? false,
        ...(launch.subscriptionId ? { subscriptionId: launch.subscriptionId } : {}) };
    } finally {
      this.recoveringLaunches.delete(workspace.id);
    }
  }

  private async saveLaunchJob(job: LaunchJob): Promise<void> {
    await mkdir(this.launchJobsDir, { recursive: true, mode: 0o700 });
    const file = path.join(this.launchJobsDir, `${job.runId}.json`);
    await writeFile(`${file}.tmp`, JSON.stringify(job), { mode: 0o600, flush: true });
    await rename(`${file}.tmp`, file);
    const previous = this.launchJobs.get(job.runId);
    this.launchJobs.set(job.runId, job);
    if (previous && previous.status !== job.status && !this.store.get(job.runId)) await this.announceLaunch(job.runId, job.status);
  }

  private async announceLaunch(runId: string, status: string) {
    await this.bus.emit("launch.changed", { runId, status }, { runId, source: "launches" })
      .catch(error => console.error("[playbooks] launch notification failed", error));
  }

  private loadLaunchJobs(): Promise<void> {
    return this.loadingLaunchJobs ??= (async () => {
      const files = await readdir(this.launchJobsDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return [];
      });
      for (const file of files) {
        if (!/^run_[a-f0-9]{6}\.json$/.test(file)) continue;
        try {
          const job = JSON.parse(await readFile(path.join(this.launchJobsDir, file), "utf8")) as LaunchJob;
          if (!job || `${job.runId}.json` !== file || job.reservation?.runId !== job.runId ||
              job.request?.idempotencyKey !== `playbooks:workspace:${job.runId}` ||
              !/^[a-f0-9]{64}$/.test(job.fingerprint)) throw new Error("invalid saved launch job");
          this.launchJobs.set(job.runId, job);
          if (this.store.get(job.runId)) continue;
          if (this.launchShutdown.signal.aborted) return;
          if (job.status === "preparing") {
            void this.runLaunchJob(job).catch((error: unknown) =>
              console.warn(`[playbooks] launch ${job.runId} needs attention:`, errorText(error)));
          } else if (job.status === "starting") {
            await this.saveLaunchJob({ ...job, status: "recovery-required", error: "Manager dispatch was interrupted. Inspect the original workspace before recovering it." });
          }
        } catch (error) {
          console.error(`[playbooks] could not restore launch job ${file}:`, errorText(error));
        }
      }
    })();
  }

  private launchJobSummary(job: LaunchJob): LaunchAcknowledgment {
    const { runId, workspaceId, status, error, managerAgentId, blockers, deferred, reservation } = job;
    return {
      runId, workspaceId, status, ...(error ? { error } : {}), ...(managerAgentId ? { managerAgentId } : {}),
      ...(blockers ? { blockers } : {}),
      ...(deferred ? { inputs: reservation.inputs, playbook: reservation.playbook.id, projectId: reservation.projectId } : {}),
    };
  }

  private wakeDeferredStarts(): void {
    void this.reconcileDeferredStarts().catch((error: unknown) =>
      console.error("[playbooks] deferred launch reconciliation:", errorText(error)));
  }

  async reconcileDeferredStarts(): Promise<void> {
    await Promise.all((["run", "check"] as const).map((kind) => {
      const current = this.checkingDeferred.get(kind);
      if (current) return current;
      const sweep = this.checkDeferredStarts(kind).finally(() => this.checkingDeferred.delete(kind));
      this.checkingDeferred.set(kind, sweep);
      return sweep;
    }));
  }

  private async checkDeferredStarts(kind: "run" | "check"): Promise<void> {
    await this.loadLaunchJobs();
    for (const job of this.launchJobs.values()) {
      if (this.launchShutdown.signal.aborted) return;
      if (job.status !== "deferred" || !job.deferred) continue;
      const hasCheck = job.deferred.conditions.some((condition) => "check" in condition);
      if (hasCheck !== (kind === "check")) continue;
      await this.checkDeferredStart(job, job.deferred).catch((error: unknown) =>
        console.error(`[playbooks] could not check launch ${job.runId}:`, errorText(error)));
    }
  }

  private async checkDeferredStart(job: LaunchJob, deferred: NonNullable<LaunchJob["deferred"]>): Promise<void> {
    const blockers: LaunchBlocker[] = [];
    let impossible = false;
    const states = [...deferred.states];
    const now = Date.now();
    const checksDue = deferred.nextCheckAt <= now;
    let nextIntervalMs = 0;
    for (const [index, condition] of deferred.conditions.entries()) {
      if (this.launchShutdown.signal.aborted || this.launchJobs.get(job.runId) !== job) return;
      if ("run" in condition) {
        const { id, outcome } = condition.run;
        const upstream = this.store.get(id);
        const launch = this.launchJobs.get(id);
        if (upstream && isTerminal(upstream.status)) {
          if (outcome === "terminal" || upstream.status === "completed") continue;
          impossible = true;
          blockers.push({ ref: id, detail: `Run ended as ${upstream.status}; success is required.` });
        } else if (id === job.runId || (!upstream && (launch?.status === "dismissed" || launch?.status === "failed" || launch?.status === "blocked"))) {
          impossible = true;
          blockers.push({ ref: id, detail: "The prerequisite cannot produce the requested run outcome." });
        } else {
          blockers.push({ ref: id, detail: outcome === "success" ? "Waiting for the run to succeed." : "Waiting for the run to finish." });
        }
        continue;
      }
      // A hard blocker immediately wins over any check. Otherwise reevaluate all external
      // conditions together at claim time, so an earlier ready result cannot authorize a later launch.
      if (impossible || !checksDue) continue;
      const { name, inputs } = condition.check;
      try {
        const { result, intervalMs } = await runStartCheck(path.dirname(this.worktreesDir), name, {
          requestId: job.runId, projectId: job.reservation.projectId, inputs, state: states[index],
        }, this.launchShutdown.signal);
        nextIntervalMs = Math.max(nextIntervalMs, intervalMs);
        states[index] = result.state === undefined ? states[index] : result.state;
        if (result.status !== "ready") blockers.push(...result.blockers);
        if (result.status === "blocked") impossible = true;
      } catch {
        nextIntervalMs = Math.max(nextIntervalMs, DEFAULT_START_CHECK_INTERVAL_MS);
        blockers.push({ ref: name, detail: "The approved pre-launch check is unavailable or did not return a valid result. It will be retried." });
      }
    }
    if (!checksDue && deferred.conditions.some((condition) => "check" in condition) && !impossible) return;
    if (blockers.length === 0) {
      try {
        if (job.reservation.projectId) this.checkConcurrency(job.reservation.playbook, job.reservation.projectId);
      } catch (error) {
        if (!(error instanceof ConcurrencyError)) throw error;
        blockers.push({ ref: job.reservation.playbook.id, detail: error.message });
      }
    }
    await this.changeLaunchJob(job.runId, async () => {
      if (this.launchShutdown.signal.aborted || this.launchJobs.get(job.runId) !== job) return;
      const status = impossible ? "blocked" : blockers.length > 0 ? "deferred" : "preparing";
      const next = {
        ...job, status, blockers: blockers.slice(0, 20),
        deferred: { ...deferred, states, nextCheckAt: nextIntervalMs > 0 ? Date.now() + nextIntervalMs : deferred.nextCheckAt },
      } satisfies LaunchJob;
      // This journal write is the provisioning claim and shares the lock with dismissal.
      await this.saveLaunchJob(next);
      if (status === "preparing" && !this.launchShutdown.signal.aborted) {
        void this.runLaunchJob(next).catch((error: unknown) =>
          console.warn(`[playbooks] deferred launch ${job.runId} needs attention:`, errorText(error)));
      }
    });
  }

  private changeLaunchJob<T>(runId: string, change: () => Promise<T>): Promise<T> {
    const next = (this.launchJobChanges.get(runId) ?? Promise.resolve()).catch(() => undefined).then(change);
    this.launchJobChanges.set(runId, next);
    return next.finally(() => {
      if (this.launchJobChanges.get(runId) === next) this.launchJobChanges.delete(runId);
    });
  }

  private async reconcileArchivedLaunchManager(runId: string, managerAgentId: string, archivedAt: string): Promise<void> {
    await this.changeLaunchJob(runId, async () => {
      const job = this.launchJobs.get(runId);
      if (job?.status !== "manager-started" || job.managerAgentId !== managerAgentId ||
          this.store.get(runId) || this.runningLaunchJobs.has(runId) ||
          (job.workspaceId && (this.workspaceStarts.has(job.workspaceId) || this.recoveringLaunches.has(job.workspaceId)))) return;
      await this.saveLaunchJob({ ...job, status: "failed", error: `Manager ${managerAgentId} was archived at ${archivedAt} before the run was saved.` });
      if (job.workspaceId) {
        const reservation = this.reservations.get(job.workspaceId)?.find((item) => item.runId === runId);
        if (reservation) this.dropReservation(job.workspaceId, reservation);
      }
    });
  }

  private canDismissLaunch(job: LaunchJob): boolean {
    if (job.dismissedAt || this.store.get(job.runId) || this.runningLaunchJobs.has(job.runId) ||
        (job.workspaceId && (this.workspaceStarts.has(job.workspaceId) || this.recoveringLaunches.has(job.workspaceId)))) return false;
    if (job.deferred && (job.status === "deferred" || job.status === "blocked")) return true;
    return job.status === "failed" && !job.followUp;
  }

  async dismissLaunch(runId: string): Promise<void> {
    await this.loadLaunchJobs();
    await this.changeLaunchJob(runId, async () => {
      const job = this.launchJobs.get(runId);
      if (job?.dismissedAt || job?.status === "dismissed") return;
      if (!job || !this.canDismissLaunch(job)) {
        throw new UserError(job?.deferred && job.status !== "failed"
          ? "Provisioning already claimed this launch."
          : "Only a terminal launch reservation can be dismissed.");
      }
      const status = job.status === "failed" ? "failed" : "dismissed";
      await this.saveLaunchJob({ ...job, status, dismissedAt: nowIso() });
    });
  }

  async overviewLaunches() {
    await this.loadLaunchJobs();
    const launches = new Map<string, { reservation: Pick<Reservation, "runId" | "playbook" | "projectId">; workspaceId: string | null; managerAgentId?: string; error?: string }>();
    for (const { runId, projectId, playbook } of this.startsInFlight.values()) {
      if (playbook) launches.set(runId, { reservation: { runId, playbook, projectId: projectId ?? null }, workspaceId: null });
    }
    for (const [workspaceId, reservations] of this.reservations) {
      for (const reservation of reservations) {
        launches.set(reservation.runId, { reservation, workspaceId, managerAgentId: reservation.managerAgentId });
      }
    }
    for (const job of this.launchJobs.values()) {
      launches.set(job.runId, { reservation: job.reservation, workspaceId: job.workspaceId, managerAgentId: job.managerAgentId ?? launches.get(job.runId)?.managerAgentId, error: job.error });
    }
    const pending = await Promise.all([...launches.values()].filter(({ reservation }) => !this.store.get(reservation.runId)).map(async ({ reservation, workspaceId, managerAgentId, error }) => {
      const job = this.launchJobs.get(reservation.runId);
      const current = managerAgentId && job?.status !== "failed" ? await this.api().agents.ref(managerAgentId).refresh().catch(() => null) : null;
      if (managerAgentId && current?.agent.archivedAt) {
        await this.reconcileArchivedLaunchManager(reservation.runId, managerAgentId, current.agent.archivedAt);
      }
      const latest = this.launchJobs.get(reservation.runId);
      const waiting = !current?.agent.archivedAt && Boolean(current?.agent.pendingPermissions?.length || current?.agent.attentionReason === "permission");
      return {
        runId: reservation.runId,
        playbook: reservation.playbook.title,
        projectId: reservation.projectId,
        workspaceId,
        managerAgentId: managerAgentId ?? null,
        waiting,
        error: latest?.error ?? error ?? null,
        dismissible: latest ? this.canDismissLaunch(latest) : false,
        ...(latest?.deferred ? { deferred: latest.status === "deferred" || latest.status === "blocked" ? latest.status : undefined, blockers: latest.blockers ?? [] } : {}),
      };
    }));
    return pending.filter(({ runId }) => !this.store.get(runId) && !this.launchJobs.get(runId)?.dismissedAt);
  }

  async pendingLaunch(runId: string): Promise<LaunchAcknowledgment | undefined> {
    await this.loadLaunchJobs();
    const job = this.launchJobs.get(runId);
    if (!job || this.store.get(runId)) return;
    if (job.status === "manager-started" && job.managerAgentId) {
      const manager = await this.api().agents.ref(job.managerAgentId).refresh().catch(() => null);
      if (manager?.agent.archivedAt) await this.reconcileArchivedLaunchManager(runId, job.managerAgentId, manager.agent.archivedAt);
    }
    return this.store.get(runId) ? undefined : this.launchJobSummary(this.launchJobs.get(runId) ?? job);
  }

  async launchForRequest(request: LaunchRequestKey): Promise<LaunchAcknowledgment | undefined> {
    await this.loadLaunchJobs();
    const job = [...this.launchJobs.values()].find((item) => item.requestKey?.key === request.key);
    if (!job) return;
    if (job.requestKey?.fingerprint !== request.fingerprint) throw new UserError("This request_id already belongs to a launch with different arguments.");
    const run = this.store.get(job.runId);
    return run
      ? { runId: run.id, workspaceId: run.workspaceId, status: "manager-started", managerAgentId: run.managerAgentId }
      : this.launchJobSummary(job);
  }

  async waitForLaunch(initial: LaunchAcknowledgment, waitMs: number): Promise<LaunchAcknowledgment> {
    if (waitMs === 0) return initial;
    const running = this.runningLaunchJobs.get(initial.runId);
    if (running) {
      const timer = new AbortController();
      try {
        await Promise.race([running.catch(() => undefined), sleep(waitMs, undefined, { signal: timer.signal })]);
      } finally {
        timer.abort();
      }
    }
    const job = this.launchJobs.get(initial.runId);
    return job ? this.launchJobSummary(job) : initial;
  }

  private runLaunchJob(job: LaunchJob): Promise<StartedWorkspace> {
    const running = this.runningLaunchJobs.get(job.runId);
    if (running) return running;
    const key = this.inFlightKey(job.reservation.projectId, job.reservation.playbook.id, job.reservation.inputs);
    const entry = { runId: job.runId };
    this.startsInFlight.set(key, entry);
    const promise = this.finishLaunchJob(job).finally(() => {
      this.runningLaunchJobs.delete(job.runId);
      if (this.startsInFlight.get(key) === entry) this.startsInFlight.delete(key);
    });
    this.runningLaunchJobs.set(job.runId, promise);
    return promise;
  }

  private async finishLaunchJob(job: LaunchJob): Promise<StartedWorkspace> {
    const { runId, reservation, fingerprint } = job;
    const { playbook, inputs, priority, quotaExempt } = reservation;
    let workspaceId = job.workspaceId;
    let dispatching = false;
    const setStartup = async (value: string | null) => {
      if (workspaceId) await this.api().workspaces.ref(workspaceId)
        .setMetadata({ "playbooks.manager-startup": value }).catch((error: unknown) =>
          console.warn(`[playbooks] could not update launch ${runId} status:`, errorText(error)));
    };
    const signal = this.launchShutdown.signal;
    const beforeDispatch = async () => {
      signal.throwIfAborted();
      await this.saveLaunchJob({ ...job, workspaceId, status: "starting" });
      dispatching = true;
      await setStartup("starting");
      signal.throwIfAborted();
    };
    try {
      signal.throwIfAborted();
      if (!workspaceId) {
        // The daemon may have created the workspace before its response was lost.
        const created = await this.createWorkspace(job.request).catch(() => {
          signal.throwIfAborted();
          return this.createWorkspace(job.request);
        });
        workspaceId = created.id;
        signal.throwIfAborted();
        await this.saveLaunchJob({ ...job, workspaceId });
      }
      const workspace = this.api().workspaces.ref(workspaceId);
      if (!this.reservationFor(workspaceId, playbook.id, inputs)) this.addReservation(workspaceId, reservation);
      await setStartup("preparing");
      let result: StartedWorkspace;
      if (reservation.verifiedLaunch) {
        result = await this.finishVerifiedLaunch(workspaceId, reservation, beforeDispatch);
      } else {
        this.recoveringLaunches.set(workspaceId, runId);
        try {
          await this.awaitVerifiedWorkspace(workspaceId);
          const readyWorkspace = await workspace.refresh();
          if (!readyWorkspace || readyWorkspace.archivingAt || readyWorkspace.projectId !== reservation.projectId) {
            throw new UserError("the reserved workspace is unavailable");
          }
          if (reservation.callerId) {
            // A deferred launch can outlive its conversation.
            const owner = await this.api().agents.ref(reservation.callerId).refresh();
            if (!owner || owner.agent.archivedAt) delete reservation.callerId;
          }
          if (job.followUp || job.deferred || reservation.callerId) {
            await beforeDispatch();
            if (!reservation.callerId && playbook.managerMode !== "none") await this.reserveKickoff(fingerprint, {
              runId, workspaceId, branch: reservation.branch!, priority, quotaExempt, managed: true, autoStart: job.autoStart,
            });
            const cwd = readyWorkspace.workspaceDirectory ?? readyWorkspace.projectRootPath;
            const managerAgentId = playbook.managerMode === "none" ? "" : reservation.callerId ?? (await this.createReplacementManager(workspaceId, playbook, { runId, fingerprint })).id;
            const run = await this.startPlaybook({ id: managerAgentId, workspaceId, cwd }, playbook.id, inputs, {
              playbook, recoveredLaunchId: runId, kickoffAfterSave: true, hold: !job.autoStart,
            });
            if (run.managerRecoveryPrompt) await this.deliver(runId);
            result = { status: "started", workspaceId, runId, managerAgentId };
          } else {
            const config = this.managerConfig(playbook, await this.managerSkips(playbook));
            await beforeDispatch();
            await this.reserveKickoff(fingerprint, { runId, workspaceId, branch: reservation.branch!, priority, quotaExempt });
            signal.throwIfAborted();
            const manager = await workspace.agents.create({
              config,
              title: `Playbook Manager · ${playbook.title}`,
              labels: { [MANAGER_LABEL]: "true", [LAUNCH_RECOVERY_LABEL]: runId, [LAUNCH_RECOVERY_INPUTS_LABEL]: fingerprint },
              prompt: managerKickoff(playbook, inputs, job.autoStart),
            });
            result = { status: "started", workspaceId, runId, managerAgentId: manager.id };
          }
        } finally {
          this.recoveringLaunches.delete(workspaceId);
        }
      }
      signal.throwIfAborted();
      await this.saveLaunchJob({ ...job, workspaceId, status: "manager-started", managerAgentId: result.managerAgentId });
      await setStartup(null);
      return result;
    } catch (error) {
      if (signal.aborted) throw error;
      const message = errorText(error);
      await this.saveLaunchJob({ ...job, workspaceId, status: dispatching ? "recovery-required" : "failed", error: message });
      await setStartup(dispatching ? "manager-failed" : workspaceReadinessFailure(error));
      throw new UserError(`Launch ${runId}: ${message}`);
    }
  }

  private async readLaunchIntent(file: string): Promise<LaunchIntent | null> {
    const saved = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (saved === null) return null;
    try {
      const intent = JSON.parse(saved) as LaunchIntent;
      if (!intent || !/^run_[a-f0-9]{6}$/.test(intent.runId) || typeof intent.branch !== "string" ||
        typeof intent.playbook?.id !== "string" || !/^[a-f0-9]{40,64}$/.test(intent.verified?.sha) ||
        typeof intent.verified.ref !== "string" || typeof intent.verified.autoStart !== "boolean" ||
        !intent.verified.requestFingerprint || !/^[a-f0-9]{64}$/.test(intent.verified.requestFingerprint) ||
        intent.request?.idempotencyKey !== `playbooks:workspace:${intent.runId}` ||
        intent.request.source?.kind !== "worktree" || intent.request.source.branchName !== intent.branch ||
        intent.request.source.refName !== intent.verified.sha) {
        throw new Error("invalid saved launch");
      }
      return intent;
    } catch {
      throw new UserError(`Could not read the saved launch intent ${path.basename(file)}. Inspect the daemon's workspace creation receipt before retrying.`);
    }
  }

  private async clearLaunchIntent(fingerprint: string, runId: string): Promise<void> {
    const file = path.join(this.launchIntentsDir, `${fingerprint}.json`);
    const saved = await this.readLaunchIntent(file);
    if (saved?.runId !== runId) return;
    if (saved.verified.requestFingerprint) {
      await rm(path.join(this.launchIntentsDir, `request-${saved.verified.requestFingerprint}`), { force: true });
    }
    await rm(file, { force: true });
  }

  private kickoffDir(fingerprint: string): string {
    return path.join(this.launchIntentsDir, "manager-kickoff", fingerprint);
  }

  private kickoffFile(fingerprint: string, runId: string): string {
    return path.join(this.kickoffDir(fingerprint), `${runId}.json`);
  }

  private async matchingKickoff(fingerprint: string, workspaceId?: string): Promise<PendingKickoff | null> {
    const names = await readdir(this.kickoffDir(fingerprint)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    for (const name of names) {
      if (!/^run_[a-f0-9]{6}\.json$/.test(name)) continue;
      const pending = await this.pendingKickoff(fingerprint, name.slice(0, -5));
      if (!pending) continue;
      if (workspaceId !== undefined) {
        if (pending.workspaceId === workspaceId) return pending;
        continue;
      }
      if (!await this.isOrphanedKickoff(pending).catch(() => false)) return pending;
      await rm(this.kickoffFile(fingerprint, pending.runId), { force: true });
    }
    return null;
  }

  private async isOrphanedKickoff({ runId, workspaceId }: PendingKickoff): Promise<boolean> {
    const hasLocalLaunch = () => this.store.get(runId) || this.isReservedRun(runId) ||
      this.launchJobs.has(runId) || this.workspaceStarts.has(workspaceId) ||
      this.recoveringLaunches.has(workspaceId) ||
      [...this.startsInFlight.values()].some((start) => start.runId === runId);
    if (hasLocalLaunch() || await this.lookupWorkspace(workspaceId)) return false;

    // A persisted job may still be restored, even if it is absent from the in-memory index.
    const job = await stat(path.join(this.launchJobsDir, `${runId}.json`)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (job) return false;

    // A manager can outlive a workspace listing or have been moved. Include background
    // agents and require every page to succeed before treating the receipt as orphaned.
    let cursor: string | undefined;
    do {
      const listed = await this.api().agents.list({
        includeBackground: true,
        page: { limit: 100, ...(cursor ? { cursor } : {}) },
      });
      if (listed.entries.some(({ agent }) => !agent.archivedAt &&
        (agent.workspaceId === workspaceId || agent.labels?.[LAUNCH_RECOVERY_LABEL] === runId))) return false;
      cursor = listed.pageInfo.nextCursor ?? undefined;
    } while (cursor);

    return !hasLocalLaunch();
  }

  private async pendingKickoff(fingerprint: string, runId: string): Promise<PendingKickoff | null> {
    const file = this.kickoffFile(fingerprint, runId);
    const saved = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (saved === null) return null;
    try {
      const result = JSON.parse(saved) as PendingKickoff;
      if (!result || result.runId !== runId || typeof result.workspaceId !== "string" ||
          !result.workspaceId || typeof result.branch !== "string" || !result.branch ||
          (result.priority !== undefined && !Number.isFinite(result.priority)) ||
          (result.quotaExempt !== undefined && typeof result.quotaExempt !== "boolean")) throw new Error("invalid receipt");
      return result;
    } catch {
      throw new UserError("Could not read the previous manager kickoff receipt. Inspect the original launch before starting another.");
    }
  }

  private async reserveKickoff(fingerprint: string, receipt: PendingKickoff): Promise<void> {
    const file = this.kickoffFile(fingerprint, receipt.runId);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      await writeFile(file, JSON.stringify(receipt), { mode: 0o600, flag: "wx", flush: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new UserError("A matching launch has an unconfirmed manager kickoff. Inspect the original launch before starting another.");
    }
  }

  /** A project manager can start from the verified default branch without a base workspace. */
  private async startFromVerifiedProject(projectId: string, root: string, input: { playbook: string; inputs: Record<string, VarValue>; workspaceName?: string | undefined; autoStart?: boolean | undefined; priority?: number | undefined; quotaExempt?: boolean | undefined; allowDuplicate?: boolean | undefined; reuseDuplicate?: boolean | undefined }, background?: BackgroundLaunch) {
    const requestFingerprint = input.allowDuplicate ? undefined : createHash("sha256").update(this.inFlightKey(projectId, input.playbook, input.inputs)).digest("hex");
    let previous: LaunchIntent | null = null;
    if (requestFingerprint) {
      // The playbook or its input defaults may have changed since we submitted the original request.
      const key = await readFile(path.join(this.launchIntentsDir, `request-${requestFingerprint}`), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (key !== null) {
        if (!/^[a-f0-9]{64}$/.test(key)) throw new UserError("The saved launch request index is invalid; inspect the original daemon creation receipt before retrying.");
        const saved = await this.readLaunchIntent(path.join(this.launchIntentsDir, `${key}.json`));
        if (saved?.verified.requestFingerprint === requestFingerprint) {
          if (this.store.get(saved.runId)) await this.clearLaunchIntent(key, saved.runId);
          else previous = saved;
        }
      }
    }
    const source = previous ? previous.verified : await this.verifiedProjectPlaybooks(projectId, root);
    const { ref, sha } = source;
    const entry = "entries" in source ? lookup(source.entries, input.playbook) : undefined;
    const playbook = previous?.playbook ?? entry?.playbook;
    if (!playbook) throw new UserError(entry ? `playbook "${entry.id}" is invalid on ${ref}:\n${entry.errors.join("\n")}` : `no playbook "${input.playbook}" on ${ref}`);
    if (!playbook.singleton && (background?.takeOver || background?.expectedManagerId)) throw new UserError("Use adopt_run for an ordinary run.");
    if (playbook.singleton) {
      if (background?.after?.length) throw new UserError("A pipeline cannot have start prerequisites.");
      const run = await this.startPipeline(root, projectId, playbook, background);
      return { status: "started" as const, workspaceId: run.workspaceId, managerAgentId: run.managerAgentId, runId: run.id };
    }
    const after = [...(playbook.startAfter ?? []), ...(background?.after ?? [])];
    if (after.length > 0) {
      if (background?.forbidDeferred) throw new UserError("A fan-out replacement cannot have start prerequisites.");
      await this.loadLaunchJobs();
    }
    const resolved = engine.resolveRunInputs(playbook, input.inputs);
    if (!resolved.ok) throw new UserError(resolved.errors.join("; "));
    const key = this.inFlightKey(projectId, playbook.id, resolved.inputs);
    if (!input.allowDuplicate || after.length > 0) {
      const duplicate = this.duplicateOf(projectId, playbook.id, resolved.inputs);
      if (duplicate) {
        if (!input.reuseDuplicate) throw new UserError(duplicate.message);
        const workspaceId = duplicate.workspaceId;
        const reserved = workspaceId ? this.reservationFor(workspaceId, playbook.id, resolved.inputs) : undefined;
        if (workspaceId && reserved?.runId === duplicate.runId && reserved.verifiedLaunch?.phase === "preflight" && !this.startsInFlight.has(key)) {
          this.startsInFlight.set(key, { runId: reserved.runId });
          try {
            return await this.finishVerifiedLaunch(workspaceId, reserved);
          } finally {
            if (this.startsInFlight.get(key)?.runId === reserved.runId) this.startsInFlight.delete(key);
          }
        }
        return duplicate;
      }
      // The workspace metadata survives plugin reloads; an unfinished launch is recovered in place.
      const fingerprint = createHash("sha256").update(key).digest("hex");
      const prior = (await this.workspaces.all()).find((workspace) => {
        if (workspace.projectId !== projectId) return false;
        const launch = workspace.metadata?.["playbooks.launch"];
        return launch && typeof launch === "object" && !Array.isArray(launch) && launch.fingerprint === fingerprint && typeof launch.runId === "string" && !this.store.get(launch.runId);
      });
      if (prior) {
        const launch = prior.metadata!["playbooks.launch"] as { runId: string };
        throw new UserError(`Run ${launch.runId} already reserved workspace ${prior.id}. Verify the Workspace is ready and resume that launch with recover_launch.`);
      }
      // The workspace lookup above yields. A competing start may have reserved it since the first check.
      const pending = this.duplicateOf(projectId, playbook.id, resolved.inputs);
      if (pending) {
        if (!input.reuseDuplicate) throw new UserError(pending.message);
        return pending;
      }
    }
    if (after.length === 0) this.checkConcurrency(playbook, projectId);
    return this.trackNewStart(projectId, playbook, resolved.inputs, (runId) =>
      this.startInNewWorkspace(projectId, root, playbook, resolved.inputs, input.workspaceName, undefined, input.priority, input.quotaExempt, runId, { sha, ref, autoStart: input.autoStart !== false, requestFingerprint }, input.allowDuplicate, undefined, background, input.autoStart !== false, undefined, after), input.allowDuplicate,
    );
  }


  /**
   * The ProjectPlaybooksManager of a project: one coordinator agent in a hidden background workspace whose directory is the
   * project root, defined by the project's `project_manager/` files. Created on first use and again if it was
   * archived; the plugin subscribes it to the events it watches, for this project's runs. Concurrent calls
   * for a project share one creation.
   */
  openProjectPlaybooksManager(workspaceId: string): Promise<{ projectId: string; workspaceId: string; agentId: string; created: boolean }> {
    return this.withProject(workspaceId, (project) => this.openProjectConversation(project, false));
  }

  async openProjectManager(projectId: string, executionId?: string) {
    const { projects } = await this.api().projects.list();
    const project = projects.find((candidate) => candidate.projectId === projectId);
    if (!project) throw new UserError("project not found");
    return this.openProjectConversation({
      projectId,
      label: project.projectCustomName || project.projectDisplayName,
      root: project.projectRootPath,
    }, true, executionId);
  }

  private openProjectConversation(project: { projectId: string; label: string; root: string }, foreground: boolean, executionId?: string) {
    const pending = this.projectManagerOpening.get(project.projectId);
    if (pending) return pending;
    const creation = this.serialProjectPlaybooksManager(project.projectId, () => this.ensureProjectPlaybooksManager(project, foreground, executionId)).finally(() => this.projectManagerOpening.delete(project.projectId));
    this.projectManagerOpening.set(project.projectId, creation);
    return creation;
  }

  async projectManagerStatuses() {
    const registry = await this.projectManagerRegistry.all();
    const statuses = await Promise.all(Object.entries(registry).map(async ([projectId, record]) => {
      const agent = (await this.api().agents.ref(record.agentId).refresh())?.agent;
      if (!agent || agent.archivedAt) return null;
      const status = agent.pendingPermissions?.length || agent.attentionReason === "permission" ? "waiting"
        : agent.status === "error" ? "failed"
        : agent.activeTurn || agent.backgroundWork?.count || agent.status === "running" || agent.status === "initializing" ? "running"
        : agent.requiresAttention ? "attention"
        : "idle";
      return { projectId, status } as const;
    }));
    return statuses.filter((entry) => entry !== null);
  }

  /**
   * The human's "restart session": replaces the project's ProjectPlaybooksManager by a new agent that starts from the
   * last hand-off it saved (none: a blank start). The old agent is archived, even mid-turn. Shares the
   * opening lock, so it never races an open.
   */
  restartProjectPlaybooksManager(workspaceId: string): Promise<{ projectId: string; workspaceId: string; agentId: string; created: boolean }> {
    return this.withProject(workspaceId, async (project) => {
      const restart = this.serialProjectPlaybooksManager(project.projectId, async () => {
        const known = await this.projectManagerRegistry.read(project.projectId);
        if (!known) return this.ensureProjectPlaybooksManager(project);
        const load = await loadProjectPlaybooksManager(project.root, { projectId: project.projectId });
        if (!load.configured) throw new UserError(`this project has no ProjectPlaybooksManager: add a project_manager/ folder to its playbooks folder (see "Create the ProjectPlaybooksManager files")`);
        if (!load.config) throw new UserError(`the ProjectPlaybooksManager files have errors:\n${load.errors.join("\n")}`);
        this.forgetProjectPlaybooksManager(known.agentId);
        await this.api().agents.ref(known.agentId).archive().catch(() => undefined);
        return this.launchProjectPlaybooksManager(project, load, known, known.handoff);
      }).finally(() => this.projectManagerOpening.delete(project.projectId));
      this.projectManagerOpening.set(project.projectId, restart);
      return restart;
    });
  }

  /** Runs a ProjectPlaybooksManager creation, restart or replacement after the ones before it for the same project. */
  private serialProjectPlaybooksManager<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.projectManagerChains.get(projectId) ?? Promise.resolve()).catch(() => undefined).then(fn);
    const tail = next.catch(() => undefined);
    this.projectManagerChains.set(projectId, tail);
    void tail.then(() => this.projectManagerChains.get(projectId) === tail && this.projectManagerChains.delete(projectId));
    return next;
  }

  /** What the plugin remembers about a ProjectPlaybooksManager agent in memory, dropped when the agent is replaced. */
  private forgetProjectPlaybooksManager(agentId: string): void {
    this.projectManagerCompactNext.delete(agentId);
    this.projectManagerCompacting.delete(agentId);
    this.projectManagerCompactedAt.delete(agentId);
    this.projectManagerSwept.delete(agentId);
    this.projectManagerHeld.delete(agentId);
    this.projectManagerHeldAgents.delete(agentId);
  }

  /** The workspace's project: id, label and root directory. */
  private async projectOf(workspaceId: string) {
    const workspace = await this.lookupWorkspace(workspaceId);
    if (!workspace) throw new UserError("workspace not found");
    return {
      projectId: workspace.projectId,
      label: workspace.projectDisplayName || path.basename(workspace.projectRootPath),
      root: workspace.projectRootPath,
    };
  }

  private async withProject<T>(workspaceId: string, fn: (project: { projectId: string; label: string; root: string }) => Promise<T>): Promise<T> {
    return fn(await this.projectOf(workspaceId));
  }

  /** The project of a workspace (null when it is unknown): for callers that load the playbooks a project has turned profiles on for. */
  async projectIdOf(workspaceId: string | null | undefined): Promise<string | null> {
    if (!workspaceId) return null;
    return (await this.projectOf(workspaceId).catch(() => null))?.projectId ?? null;
  }

  /** The directories of every workspace the daemon lists (where an image shown in the chat may be read from). */
  async workspaceDirectories(): Promise<string[]> {
    return (await this.workspaces.all()).map((workspace) => workspace.workspaceDirectory);
  }

  /** The project root of a workspace, for callers that act on the project's files. */
  async projectRootOf(workspaceId: string): Promise<string> {
    return (await this.projectOf(workspaceId)).root;
  }

  /** For each project (given by one of its workspaces): its ProjectPlaybooksManager config, agent and active runs. */
  async projectManagerProjects(workspaces: Array<{ projectId: string; workspaceId: string }>) {
    const registry = await this.projectManagerRegistry.all();
    // Independent per project (a workspace lookup, a read of its files, an agent refresh): all at once, in the input's order.
    const open = this.store.list().filter((run) => !run.archivedAt);
    const found = await Promise.all(
      workspaces.map(async ({ projectId, workspaceId }) => {
        const project = await this.projectOf(workspaceId).catch(() => null);
        if (!project) return null;
        const record = registry[projectId];
        const [load, agent] = await Promise.all([loadProjectPlaybooksManagerForDisplay(project.root, { projectId }), record ? this.api().agents.ref(record.agentId).refresh().catch(() => null) : null]);
        const mine = open.filter((run) => run.projectId === projectId);
        return {
          projectId,
          workspaceId,
          label: project.label,
          configured: load.configured,
          errors: load.errors,
          agentId: agent && !agent.agent.archivedAt ? record!.agentId : null,
          activeRuns: mine.filter((run) => !isTerminal(run.status)).length,
          compacting: Boolean(agent && !agent.agent.archivedAt && this.projectManagerCompacting.has(record!.agentId)),
          needYou: mine.reduce((count, run) => count + run.gates.filter(needsReview).length, 0),
        };
      }),
    );
    return found.filter((project) => project !== null);
  }

  private async ensureProjectPlaybooksManager(project: { projectId: string; label: string; root: string }, foreground = false, executionId?: string) {
    const known = await this.projectManagerRegistry.read(project.projectId);
    if (known) {
      const agent = await this.api().agents.ref(known.agentId).refresh();
      if (agent && !agent.agent.archivedAt) return { projectId: project.projectId, ...known, created: false };
    }
    const load = await loadProjectPlaybooksManager(project.root, { projectId: project.projectId });
    if (!load.configured && !foreground) throw new UserError("this project has no ProjectPlaybooksManager: add a project_manager/ folder to its playbooks folder");
    if (load.configured && !load.config) throw new UserError(`the Project Playbooks Manager files have errors:\n${load.errors.join("\n")}`);
    const settings = load.config ? load : { ...load, config: { watch: DEFAULT_PROJECT_PLAYBOOKS_MANAGER_WATCH } };
    const choices = foreground ? await workspaceExecutions() : [];
    const execution = executionId ? choices.find(({ id }) => id === executionId) : choices.length === 1 ? choices[0] : undefined;
    if (executionId && !execution) throw new UserError("This execution choice expired or is no longer available. Open the picker again.");
    return this.launchProjectPlaybooksManager(project, settings, known, known?.handoff, foreground, execution);
  }

  /** Targets (`provider/model`) of the ProjectPlaybooksManager's agents found out of tokens, with the time they come back (ms). In memory: a restart forgets them. */
  private readonly projectManagerExhausted = new Map<string, number>();

  /** The model catalog of a provider, or null when the daemon cannot use it (disabled, unavailable or not loaded). */
  private async projectManagerModels(provider: string) {
    try {
      const result = await this.api().providers.listModels(provider);
      return result.error ? null : (result.models ?? []);
    } catch {
      return null;
    }
  }

  /**
   * The chain of a ProjectPlaybooksManager agent (or its subagents): the written target, the rest of its tier, then `providers.fallback`.
   * `available` are the ones whose provider can be used, not marked out of tokens and not at their provider's usage threshold; same rules as a role's chain.
   */
  private async projectManagerCandidates(primary: AgentTarget, fallback: AgentTarget[] | undefined, providers: ProjectPlaybooksManagerProviders | undefined) {
    const own = [primary, ...(fallback ?? [])].map((target) => {
      const provider = target.provider ?? DEFAULT_PROVIDER;
      return { target, provider, model: target.model ?? (provider === DEFAULT_PROVIDER ? DEFAULT_MODEL : undefined) };
    });
    const all = [...own, ...providerFallbacks(own, providers?.fallback ?? [])];
    const providerNames = [...new Set(all.map((candidate) => candidate.provider))];
    const catalogs = new Map(await Promise.all(providerNames.map(async (provider) => [provider, await this.projectManagerModels(provider)] as const)));
    const selectable = all.filter(({ provider, model }) => model && catalogs.get(provider)?.some(
      (entry) => entry.isSelectable !== false && (entry.id === model || entry.aliases?.includes(model)),
    ));
    const blocks = providers ? await this.usageBlocks({ usageCheck: providers.usageCheck, usageThreshold: providers.usageThreshold }, selectable) : new Map<string, UsageBlock>();
    const now = Date.now();
    const available = selectable.filter(({ provider, model }) => {
      const key = `${provider}/${model}`;
      return (this.projectManagerExhausted.get(key) ?? 0) <= now && !blocks.has(key);
    });
    return { all, selectable, available };
  }

  private async projectManagerTarget(primary: AgentTarget, fallback: AgentTarget[] | undefined, providers: ProjectPlaybooksManagerProviders | undefined) {
    const { all, available } = await this.projectManagerCandidates(primary, fallback, providers);
    if (all.length === 1) return all[0]!;
    if (available[0]) return available[0];
    throw new UserError("No usable Project Playbooks Manager target in the configured chain. Check model availability and provider usage limits.");
  }

  /**
   * A ProjectPlaybooksManager's turn ended on its provider's out-of-tokens notice: that target is marked out for `providers.exhausted_for`,
   * and when another target of its chain is available the agent is replaced by a new one on it (same hand-off, as after a
   * failed compaction). True for a recognized quota ending, including when no target remains (it stays visible without a retry).
   */
  private async failOverProjectPlaybooksManager(own: { projectId: string; record: { workspaceId: string; agentId: string; handoff?: string | undefined } }, config: ProjectPlaybooksManagerConfig | null, outcome: string): Promise<boolean> {
    if (!config || (outcome !== "failed" && outcome !== "completed")) return false;
    const chain = (config.fallback?.length ?? 0) > 0 || (config.providers?.fallback.length ?? 0) > 0;
    if (!chain) return false;
    const agent = (await this.api().agents.ref(own.record.agentId).refresh().catch(() => null))?.agent;
    const page = agent ? await this.api().agents.ref(own.record.agentId).timeline.refetch({ direction: "tail", limit: 30 }).catch(() => null) : null;
    if (!agent || !page) return false;
    const reason = outcome === "failed" ? failureText(page.entries as never) : lastAssistantText(page.entries as never);
    if (!(outcome === "failed" ? isQuotaError(reason) : isQuotaMessage(reason))) return false;
    const current = agent.model ? `${agent.provider}/${agent.model}` : agent.provider;
    this.projectManagerExhausted.set(current, Date.now() + (config.providers?.exhaustedForMs ?? DEFAULT_EXHAUSTED_FOR_MS));
    const { available } = await this.projectManagerCandidates({ provider: config.provider, model: config.model, mode: config.mode, thinking: config.thinking }, config.fallback, config.providers);
    if (available.length === 0) return true; // Recognized quota ending: leave it visible, including when compaction failed.
    await this.replaceProjectPlaybooksManager(own.projectId, own.record, `${current} is out of tokens; moving to ${available[0]!.provider}/${available[0]!.model}`);
    await this.bus.flush();
    return true;
  }

  private async defaultProjectManagerTarget(): Promise<AgentTarget> {
    let providers: Array<{ provider: string; available: boolean }>;
    try {
      providers = (await this.api().providers.listAvailable()).providers;
    } catch {
      return {}; // An older or partial daemon exposes no provider catalog: keep the historical built-in default.
    }
    const available = providers.filter(({ available }) => available);
    const first = available.find(({ provider }) => provider === DEFAULT_PROVIDER);
    const ordered = first ? [first, ...available.filter(({ provider }) => provider !== DEFAULT_PROVIDER)] : available;
    for (const { provider } of ordered) {
      const models = await this.projectManagerModels(provider);
      if (!models) continue;
      const selectable = models.filter(({ isSelectable }) => isSelectable !== false);
      if (provider === DEFAULT_PROVIDER && selectable.some(({ id, aliases }) => id === DEFAULT_MODEL || aliases?.includes(DEFAULT_MODEL))) return {};
      const model = selectable.find(({ isDefault }) => isDefault) ?? selectable[0];
      if (model) return { provider, model: model.id };
    }
    throw new UserError("Project Playbooks Manager needs an available provider and model on this daemon");
  }

  /** Creates the manager agent, saves it, and subscribes it to project events. */
  private async launchProjectPlaybooksManager(project: { projectId: string; label: string; root: string }, load: Awaited<ReturnType<typeof loadProjectPlaybooksManager>>, known: { workspaceId: string } | null, handoff: string | undefined, foreground = false, execution?: WorkspaceExecution) {
    const settings = load.config!;
    // The tier's first usable target (unavailable, out of tokens, or at its usage threshold is passed over); without a target, an available provider.
    const primary = { provider: settings.provider, model: settings.model, mode: settings.mode, thinking: settings.thinking };
    const targetDefaults = !settings.provider && !settings.model && !settings.tier
      ? await this.defaultProjectManagerTarget()
      : {};
    const { target, provider, model } = await this.projectManagerTarget({ ...primary, ...targetDefaults }, settings.fallback, settings.providers);
    if (!model) throw new UserError(`no model for the ProjectPlaybooksManager on provider "${provider}"; set project_playbooks_manager.model in project_manager/project_manager.yaml`);
    const config: AgentConfig = { provider: `${provider}/${model}` };
    if (target.mode) config.modeId = target.mode;
    if (target.thinking) config.thinkingOptionId = target.thinking;
    preapprove(config, provider, PROJECT_PLAYBOOKS_MANAGER_PLUGIN_TOOLS);
    if (config.options) {
      config.options.allowedTools.push(...PROJECT_PLAYBOOKS_MANAGER_PASEO_TOOLS.map((tool) => `mcp__paseo__${tool}`));
    }
    const subs = settings.subagents;
    const defaultSubagent = provider === DEFAULT_PROVIDER ? DEFAULT_PROJECT_PLAYBOOKS_MANAGER_SUBAGENT : { provider, model };
    const subChain = settings.providers || subs?.fallback ? await this.projectManagerCandidates({ provider: subs?.provider ?? defaultSubagent.provider, model: subs?.model ?? (subs?.provider ? undefined : defaultSubagent.model), ...(subs?.mode ? { mode: subs.mode } : {}), ...(subs?.thinking ? { thinking: subs.thinking } : {}) }, subs?.fallback, settings.providers) : null;
    if (subChain && subChain.all.length > 1 && subChain.available.length === 0) {
      throw new UserError("No usable Project Playbooks Manager subagent target in the configured chain. Check model availability and provider usage limits.");
    }
    const subPick = subChain?.available[0] ?? subChain?.all[0] ?? null;
    const subagent = { ...defaultSubagent, ...(!subPick && settings.mode ? { mode: settings.mode } : {}), ...pickAgentSettings(subPick && subPick.model ? { provider: subPick.provider, model: subPick.model, ...(subPick.target.mode ? { mode: subPick.target.mode } : {}), ...(subPick.target.thinking ? { thinking: subPick.target.thinking } : {}) } : subs) };
    const subFallback = subChain && subPick ? subChain.all.slice(subChain.all.indexOf(subPick) + 1).filter((candidate) => candidate.model && subChain.selectable.includes(candidate)).map((candidate) => ({ provider: candidate.provider, model: candidate.model!, ...(candidate.target.mode ? { mode: candidate.target.mode } : {}), ...(candidate.target.thinking ? { thinking: candidate.target.thinking } : {}) })) : [];
    // Reuse the workspace while it is alive and has the visibility required by the caller.
    let workspaceId = known?.workspaceId ?? null;
    if (workspaceId) {
      const workspace = await this.workspaceOf(workspaceId);
      if (!workspace || (foreground && workspace.background)) workspaceId = null;
    }
    const baseBranch = !workspaceId && execution?.isolation === "worktree" ? await defaultBranch(project.root) : null;
    if (!workspaceId && execution?.isolation === "worktree" && !baseBranch) {
      throw new UserError("This execution choice needs a Git project with a base branch.");
    }
    const workspace = workspaceId
      ? this.api().workspaces.ref(workspaceId)
      : await this.createWorkspace({
          title: PROJECT_PLAYBOOKS_MANAGER_TITLE,
          source: baseBranch
            ? { kind: "worktree", cwd: project.root, action: "branch-off", branchName: `playbooks/project-manager-${randomBytes(4).toString("hex")}`, refName: await freshRef(project.root, baseBranch) }
            : { kind: "directory", path: project.root, ...(foreground ? { projectId: project.projectId } : {}) },
          background: !foreground,
          ...(execution && { metadata: execution.metadata }),
        });
    for (const warning of load.warnings) console.warn(`[playbooks] ${warning}`);
    const agent = await workspace.agents.create({
      config,
      title: PROJECT_PLAYBOOKS_MANAGER_TITLE,
      ...(foreground ? { background: false } : {}),
      labels: { [PROJECT_PLAYBOOKS_MANAGER_LABEL]: "true", [PROJECT_PLAYBOOKS_MANAGER_PROJECT_LABEL]: project.projectId },
      prompt: `${projectManagerPrompt({ projectId: project.projectId, label: project.label, root: project.root, watch: settings.watch, subagent, ...(subFallback.length > 0 ? { subagentFallback: subFallback } : {}), ...(settings.agentRules?.length ? { agentRules: settings.agentRules } : {}), subagentWorkspace: this.subagentArchiveSetting(settings), ...(settings.runs ? { runs: settings.runs } : {}) }, load.instructions)}\n\n${projectManagerKickoff(handoff)}`,
    });
    const record = { workspaceId: workspaceId ?? workspace.id, agentId: agent.id, ...(handoff ? { handoff } : {}) };
    await this.projectManagerRegistry.write(project.projectId, record);
    await this.subscribeEvents(agent.id, settings.watch, { projectId: project.projectId }, "idle").catch((error) =>
      console.error("[playbooks] could not subscribe the ProjectPlaybooksManager:", errorText(error)),
    );
    // Whatever the path that got here, the new agent is the project's only live ProjectPlaybooksManager.
    await this.archiveOtherProjectPlaybooksManagers(project.projectId, agent.id);
    return { projectId: project.projectId, workspaceId: record.workspaceId, agentId: record.agentId, created: true };
  }

  /** Archives every live ProjectPlaybooksManager agent of the project but `keep` (found by labels, not by the registry). Returns the ones archived. */
  private async archiveOtherProjectPlaybooksManagers(projectId: string, keep: string): Promise<string[]> {
    const listed = await this.api().agents.list({}).catch(() => null);
    if (!listed) return [];
    const extra = listed.entries.map(({ agent }) => agent).filter((agent) => agent.labels?.[PROJECT_PLAYBOOKS_MANAGER_LABEL] !== undefined && agent.labels?.[PROJECT_PLAYBOOKS_MANAGER_PROJECT_LABEL] === projectId && !agent.archivedAt && agent.id !== keep);
    const archived: string[] = [];
    for (const agent of extra) {
      try {
        await this.api().agents.ref(agent.id).archive();
        this.forgetProjectPlaybooksManager(agent.id);
        archived.push(agent.id);
        console.warn(`[playbooks] a second live ProjectPlaybooksManager of project ${projectId} (${agent.id}) was archived; the project keeps ${keep}`);
      } catch (error) {
        console.error(`[playbooks] could not archive the duplicate ProjectPlaybooksManager ${agent.id}:`, errorText(error));
      }
    }
    return archived;
  }

  /**
   * After a start or a reload: a project with several live ProjectPlaybooksManagers (a replacement that was cut short, an old plugin) keeps
   * one, the one its record names if it is alive, else the newest, and the others are archived.
   */
  private async reconcileProjectPlaybooksManagers(): Promise<void> {
    const listed = await this.api().agents.list({});
    const live = listed.entries.map(({ agent }) => agent).filter((agent) => agent.labels?.[PROJECT_PLAYBOOKS_MANAGER_LABEL] !== undefined && agent.labels?.[PROJECT_PLAYBOOKS_MANAGER_PROJECT_LABEL] !== undefined && !agent.archivedAt);
    const byProject = new Map<string, typeof live>();
    for (const agent of live) byProject.set(agent.labels![PROJECT_PLAYBOOKS_MANAGER_PROJECT_LABEL]!, [...(byProject.get(agent.labels![PROJECT_PLAYBOOKS_MANAGER_PROJECT_LABEL]!) ?? []), agent]);
    for (const [projectId, agents] of byProject) {
      if (agents.length < 2) continue;
      await this.serialProjectPlaybooksManager(projectId, async () => {
        const record = await this.projectManagerRegistry.read(projectId);
        const newest = [...agents].sort((a, b) => String((b as { createdAt?: string }).createdAt ?? "").localeCompare(String((a as { createdAt?: string }).createdAt ?? "")))[0]!;
        const keep = agents.find((agent) => agent.id === record?.agentId) ?? newest;
        if (record && record.agentId !== keep.id) await this.projectManagerRegistry.write(projectId, { ...record, agentId: keep.id });
        await this.archiveOtherProjectPlaybooksManagers(projectId, keep.id);
      }).catch((error) => console.error(`[playbooks] could not clean up the ProjectPlaybooksManagers of project ${projectId}:`, errorText(error)));
    }
  }

  /**
   * `resume_gate`: an agent that talks to the human (the ProjectPlaybooksManager, a coordinator) relays the human's own answer to an open
   * gate, a human-decided one included, and the run resumes as after a panel click (same path, decidedVia "panel").
   * Refused for an agent that belongs to a run (its manager, a step or role agent, a gate chat, anything they spawned): a
   * run never answers its own human gate. A ProjectPlaybooksManager is held to its project. `gates: { on_behalf: deny }` turns it off.
   */
  async resumeGateOnBehalf(agent: { id: string; title: string | null; parentAgentId: string | null }, input: { runId: string; gateId: string; choice: string; comment: string }): Promise<{ gate: Gate; run: Run }> {
    const run = this.store.get(input.runId);
    if (!run) throw new UserError(`unknown run "${input.runId}"`);
    if (await this.belongsToRun(agent)) throw new UserError("resume_gate is for agents outside the runs: a manager, a step or gate agent (or anything a run started) cannot answer a human gate. Ask the human, who decides in the panel or through the agent they talk to.");
    if ((await gatesOnBehalfSetting(run.workspaceDir)) === "deny") throw new UserError("answering a gate on behalf of the human is turned off here (gates: { on_behalf: deny } in defaults/main.yaml): the human decides in the panel");
    const project_manager = await this.projectManagerRegistry.findByAgent(agent.id);
    if (project_manager && run.projectId !== project_manager.projectId) throw new UserError(`run "${input.runId}" is not a run of this ProjectPlaybooksManager's project`);
    const comment = input.comment.trim();
    if (!comment) throw new UserError("comment is empty: it must carry the human's answer, word for word. Ask them with your interactive question tool first.");
    const gate = run.gates.find((candidate) => candidate.id === input.gateId);
    if (!gate) throw new UserError(`no gate "${input.gateId}" in run ${run.id} (list_gates shows the open ones)`);
    if (gate.status !== "pending") throw new UserError(`gate ${gate.id} is not open: it was already decided (${gate.status}${gate.decidedVia ? ` via ${gate.decidedVia}` : ""})`);
    // The engine refuses a choice the gate does not have, and a comment a choice requires.
    const result = await this.decideGate(run.id, gate.id, { decision: input.choice, comment, by: `agent ${agent.title?.trim() || agent.id} on behalf of the human`, via: "panel", now: nowIso() });
    if (result.alreadyDecided) throw new UserError(`gate ${gate.id} is not open: it was just decided (${result.gate.status} via ${result.gate.decidedVia ?? "?"})`);
    return { gate: result.gate, run: this.store.get(run.id)! };
  }

  /**
   * Defers an open human gate to Waiting (ADR 2026-11-20-deferred-gates): the human's reason and what it waits for are
   * persisted on the gate. The gate stays open and decidable by the same rules; only its Needs you classification changes.
   * A tracked condition must name a run (and gate) of the same project that exists now.
   */
  async deferGate(runId: string, gateId: string, input: { reason: string; condition: GateWaitCondition; remindAt?: string | null }, by: string, actor?: string): Promise<Gate> {
    const run = this.store.get(runId);
    if (!run) throw new UserError(`unknown run "${runId}"`);
    const condition = input.condition;
    if (condition.kind === "run_ended" || condition.kind === "gate_decided") {
      const other = this.store.get(condition.runId);
      if (!other || other.projectId !== run.projectId) throw new UserError(`run "${condition.runId}" is not a run of this project: only runs of the same project can be tracked`);
      if (condition.kind === "gate_decided" && !other.gates.some((gate) => gate.id === condition.gateId)) throw new UserError(`no gate "${condition.gateId}" in run ${other.id} (list_gates shows the open ones)`);
    }
    const gate = await this.store.mutate(runId, (current) => {
      try {
        return engine.deferGate(current, gateId, { ...input, by }, nowIso());
      } catch (error) {
        if (error instanceof engine.EngineError) throw new UserError(error.message);
        throw error;
      }
    });
    const fresh = this.store.get(runId)!;
    const deferral = gate.deferral!;
    await this.bus.emit(
      "gate.deferred",
      { ...runFieldsOf(fresh), gateId: gate.id, stepId: gate.stepId, kind: gate.kind, reason: deferral.reason, waitsFor: describeCondition(deferral), tracked: isTracked(deferral.condition), deferredBy: by },
      { runId, source: "runs", ...(actor ? { actors: [actor] } : {}) },
    );
    return gate;
  }

  /** Brings a deferred gate back to Needs you by hand (the panel, or the ProjectPlaybooksManager for the human). Idempotent: false when it was not deferred. */
  async returnGate(runId: string, gateId: string, by: string, note: string | null, returnedBy: string, actor?: string): Promise<boolean> {
    if (!this.store.get(runId)) throw new UserError(`unknown run "${runId}"`);
    const done = await this.store.mutate(runId, (current) => engine.returnGate(current, gateId, returnedBy, note ? `${by}: ${note}` : by, nowIso()));
    if (done) await this.emitReturned(runId, gateId, returnedBy, note ? `${by}: ${note}` : by, returnedBy !== "human" && returnedBy !== "agent", actor);
    return done;
  }

  private async emitReturned(runId: string, gateId: string, returnedBy: string, note: string | null, automatic: boolean, actor?: string): Promise<void> {
    const run = this.store.get(runId);
    const gate = run?.gates.find((candidate) => candidate.id === gateId);
    if (!run || !gate?.deferral) return;
    // Back to review: an ordinary open gate again, so the run takes its reservation back (for the grace) before any new start asks (ADR 2026-11-24-deferred-releases-now-returning-first).
    this.refreshAdmittedNeeds();
    await this.bus.emit(
      "gate.returned",
      { ...gatePayload(gateListing(run, gate, Date.now())), reason: gate.deferral.reason, returnedBy, returnNote: note, automatic },
      { runId, source: "runs", ...(actor ? { actors: [actor] } : {}) },
    );
  }

  /**
   * One pass over the deferred gates, from the event scan: a gate whose reminder date or tracked condition came is returned to
   * review and announced (gate.returned, which the ProjectPlaybooksManager watches by default). Reads persisted run state only, never chat, so
   * it works across a restart and cannot be fooled by wording. Conditions of "manual" are never checked: they are brought back by hand.
   */
  private async deferralPass(now: number): Promise<void> {
    const iso = new Date(now).toISOString();
    for (const run of this.store.list()) {
      if (run.archivedAt) continue;
      for (const gate of run.gates) {
        if (!isDeferred(gate) || !gate.deferral) continue;
        const { condition, remindAt } = gate.deferral;
        let why: { by: string; note: string } | null = null;
        if (condition.kind === "date" && Date.parse(condition.at) <= now) why = { by: "date", note: `the date ${condition.at} came` };
        else if (remindAt && Date.parse(remindAt) <= now) why = { by: "reminder", note: `the reminder date ${remindAt} came; the condition was not tracked or has not happened` };
        else if (condition.kind === "run_ended") {
          const other = this.store.get(condition.runId);
          if (!other) why = { by: "run_ended", note: `run ${condition.runId} no longer exists` };
          else if (isTerminal(other.status)) why = { by: "run_ended", note: `run ${other.id} ${other.status}` };
        } else if (condition.kind === "gate_decided") {
          const target = this.store.get(condition.runId)?.gates.find((candidate) => candidate.id === condition.gateId);
          if (!target) why = { by: "gate_decided", note: `gate ${condition.gateId} of run ${condition.runId} no longer exists` };
          else if (target.status !== "pending") why = { by: "gate_decided", note: `gate ${target.id} of run ${condition.runId} was decided: ${target.status}` };
        }
        if (!why) continue;
        const { by, note } = why;
        const done = await this.store.mutate(run.id, (current) => engine.returnGate(current, gate.id, by, note, iso));
        if (done) await this.emitReturned(run.id, gate.id, by, note, true);
      }
    }
  }

  /** The agent side of defer/return: the same rules as resume_gate (outside the runs, project-scoped, on_behalf not denied). */
  private async outsideAgentRun(agent: { id: string; title: string | null; parentAgentId: string | null }, runId: string, what: string): Promise<{ run: Run; by: string }> {
    const run = this.store.get(runId);
    if (!run) throw new UserError(`unknown run "${runId}"`);
    if (await this.belongsToRun(agent)) throw new UserError(`${what} is for agents outside the runs: a run's own manager, step or gate agent cannot set its gates aside. The human does it in the panel, or through the agent they talk to.`);
    if ((await gatesOnBehalfSetting(run.workspaceDir)) === "deny") throw new UserError(`${what} on behalf of the human is turned off here (gates: { on_behalf: deny } in defaults/main.yaml): the human does it in the panel`);
    const project_manager = await this.projectManagerRegistry.findByAgent(agent.id);
    if (project_manager && run.projectId !== project_manager.projectId) throw new UserError(`run "${runId}" is not a run of this ProjectPlaybooksManager's project`);
    return { run, by: `agent ${agent.title?.trim() || agent.id} on behalf of the human` };
  }

  async deferGateOnBehalf(agent: { id: string; title: string | null; parentAgentId: string | null }, input: { runId: string; gateId: string; reason: string; condition: GateWaitCondition; remindAt?: string | null; initiative?: "human" | "agent" | undefined }): Promise<Gate> {
    const { by: onBehalf } = await this.outsideAgentRun(agent, input.runId, "defer_gate");
    // A deferral the agent chose is recorded as the agent's own, never as the human's wish.
    const by = input.initiative === "agent" ? `agent ${agent.title?.trim() || agent.id} on its own judgment` : onBehalf;
    return this.deferGate(input.runId, input.gateId, input, by, agent.id);
  }

  async returnGateOnBehalf(agent: { id: string; title: string | null; parentAgentId: string | null }, input: { runId: string; gateId: string; note?: string | undefined }): Promise<boolean> {
    const { by } = await this.outsideAgentRun(agent, input.runId, "return_gate");
    return this.returnGate(input.runId, input.gateId, by, input.note?.trim() || null, "agent", agent.id);
  }

  /** True for an agent a run owns (manager, step, role decider, gate chat) or that one of them started, up to ten generations up. */
  private async belongsToRun(agent: { id: string; parentAgentId: string | null }): Promise<boolean> {
    const owned = (key: AgentKey) => this.store.list().some((run) => run.managerAgentId === key || run.gates.some((gate) => deciderAgent(gate) === key || gate.chatAgentId === key)) || this.stepRunOf(key) !== null;
    for await (const { key } of this.lineage(agent)) if (owned(key)) return true;
    return false;
  }

  /** `save_decision_ledger`: saves the ProjectPlaybooksManager's ledger; with `restart`, its conversation is compacted when its turn ends (the same agent: no new one). */
  async projectManagerHandoff(agentId: string, summary: string, restart: boolean): Promise<string> {
    const found = await this.projectManagerRegistry.findByAgent(agentId);
    if (!found) throw new UserError("only a ProjectPlaybooksManager can hand off");
    await this.projectManagerRegistry.write(found.projectId, { ...found.record, handoff: summary });
    if (!restart) return "Saved. The plugin keeps it through a compaction of your conversation and gives it back to you after.";
    this.projectManagerCompactNext.add(agentId);
    return "Saved. End your turn now: the plugin compacts your conversation (you stay the same agent) and gives you the ledger back.";
  }

  /**
   * The safety net: replaces a ProjectPlaybooksManager by a new agent that starts from its saved hand-off. The old agent is archived
   * first, and only when that worked is the new one created, all under the project's lock: never two live ProjectPlaybooksManagers.
   */
  private replaceProjectPlaybooksManager(projectId: string, record: { workspaceId: string; agentId: string; handoff?: string | undefined }, why: string): Promise<unknown> {
    return this.serialProjectPlaybooksManager(projectId, async () => {
      const current = await this.projectManagerRegistry.read(projectId);
      // Already replaced by someone else (a restart, a concurrent trigger): nothing to do.
      if (!current || current.agentId !== record.agentId) return;
      this.forgetProjectPlaybooksManager(record.agentId);
      const project = { ...(await this.projectOf(record.workspaceId)), projectId };
      const load = await loadProjectPlaybooksManager(project.root, { projectId });
      if (load.configured && !load.config) return;
      const settings = load.config ? load : { ...load, config: { watch: DEFAULT_PROJECT_PLAYBOOKS_MANAGER_WATCH } };
      console.warn(`[playbooks] ProjectPlaybooksManager ${record.agentId} of project ${projectId} is replaced by a new agent: ${why}`);
      await this.api().agents.ref(record.agentId).archive();
      await this.launchProjectPlaybooksManager(project, settings, current, current.handoff, !load.configured);
    });
  }

  /**
   * Sends `/compact` to an idle ProjectPlaybooksManager (like the managers': a message the provider runs as a command), with its saved
   * ledger in the instructions. Returns true when the compaction started or the agent was replaced; false when there is
   * nothing to do. When the send fails (no compaction for this provider) the agent is replaced instead, safely.
   */
  private async compactProjectPlaybooksManager(projectId: string, record: { workspaceId: string; agentId: string; handoff?: string | undefined }, used: number): Promise<boolean> {
    const agentId = record.agentId;
    this.projectManagerCompacting.add(agentId);
    this.busyManagers.add(agentId);
    try {
      await this.api().agents.ref(agentId).send(projectManagerCompactCommand(record.handoff));
      console.log(`[playbooks] ProjectPlaybooksManager ${agentId} of project ${projectId} is compacting its conversation (${used} tokens)`);
      return true;
    } catch (error) {
      this.projectManagerCompacting.delete(agentId);
      this.busyManagers.delete(agentId);
      console.error(`[playbooks] could not compact ProjectPlaybooksManager ${agentId}:`, errorText(error));
      await this.replaceProjectPlaybooksManager(projectId, record, "compaction is not available");
      return true;
    }
  }

  /**
   * A ProjectPlaybooksManager's own turn ended, or a subagent of one did. Subagents' finish notices wait until the
   * ProjectPlaybooksManager is idle (so they never cut into a question to the human); a ProjectPlaybooksManager past its context
   * threshold is compacted (the same agent), and replaced only as a safety net (see replaceProjectPlaybooksManager).
   */
  private async onProjectPlaybooksManagerTurnEnded(agentId: string, parentAgentId: string | null, outcome: string): Promise<boolean> {
    if (parentAgentId) {
      const parent = await this.projectManagerRegistry.findByAgent(parentAgentId);
      if (!parent) return false;
      // Flowly's temporary helper, not delegated work: a notice would start a ProjectPlaybooksManager turn, whose end makes Flowly create another one.
      if (await this.isFlowlySummarizer(agentId)) return true;
      const notice = `[playbooks] Subagent ${agentId.slice(0, 8)} finished its turn (${outcome}); read its report with get_agent_activity (limit 1).`;
      const project_manager = await this.api().agents.ref(parentAgentId).refresh().catch(() => null);
      if (project_manager?.agent.status === "idle") {
        await this.api().agents.ref(parentAgentId).send(notice);
        await this.scheduleSubagentArchive(agentId, parent.projectId, parent.record).catch((error) => console.error("[playbooks] could not schedule the subagent workspace archive:", errorText(error)));
      } else {
        this.projectManagerHeld.set(parentAgentId, [...(this.projectManagerHeld.get(parentAgentId) ?? []), notice]);
        this.projectManagerHeldAgents.set(parentAgentId, [...(this.projectManagerHeldAgents.get(parentAgentId) ?? []), agentId]);
      }
      return true;
    }
    const own = await this.projectManagerRegistry.findByAgent(agentId);
    if (!own) return false;
    // Its turn is over: not busy any more (an end-of-turn send below starts a new one), and held event notices can go out.
    this.busyManagers.delete(agentId);
    const project = await this.projectOf(own.record.workspaceId).catch(() => null);
    const projectManagerConfig = project ? (await loadProjectPlaybooksManager(project.root, { projectId: own.projectId })).config : null;
    if (outcome !== "canceled" && (await this.failOverProjectPlaybooksManager(own, projectManagerConfig, outcome))) return true;
    const limits = projectManagerLimits(projectManagerConfig);
    // A zero (or missing) reading is the one right after a compaction: not a size.
    const used = (await this.api().agents.ref(agentId).refresh().catch(() => null))?.agent.lastUsage?.contextWindowUsedTokens ?? 0;
    let afterCompaction = false;
    if (this.projectManagerCompacting.delete(agentId)) {
      // The turn that just ended is the compaction.
      if (outcome === "failed" || used > limits.hard) {
        await this.replaceProjectPlaybooksManager(own.projectId, own.record, outcome === "failed" ? "its compaction failed" : `its context is still ${used} tokens after the compaction (hard limit ${limits.hard})`);
        await this.bus.flush();
        return true;
      }
      if (used > limits.compact) this.projectManagerCompactedAt.set(agentId, used);
      else this.projectManagerCompactedAt.delete(agentId);
      this.projectManagerSwept.delete(agentId);
      afterCompaction = outcome === "completed";
    } else if (outcome === "completed" && (this.projectManagerCompactNext.delete(agentId) || used > Math.max(limits.compact, (this.projectManagerCompactedAt.get(agentId) ?? 0) * 1.25))) {
      // Idle and past the threshold: compact this same agent; held notices wait for the end of the compaction.
      if (await this.compactProjectPlaybooksManager(own.projectId, own.record, used)) return true;
    }
    const parts = this.projectManagerHeld.get(agentId) ?? [];
    const toldAbout = this.projectManagerHeldAgents.get(agentId) ?? [];
    this.projectManagerHeld.delete(agentId);
    this.projectManagerHeldAgents.delete(agentId);
    if (afterCompaction) parts.unshift(projectManagerCompactedNote((await this.projectManagerRegistry.read(own.projectId))?.handoff));
    // End-of-turn sweep: open gates waiting for a human that this ProjectPlaybooksManager was not yet told about.
    const swept = this.projectManagerSwept.get(agentId) ?? new Set<string>();
    this.projectManagerSwept.set(agentId, swept);
    const open = this.store.list().filter((run) => run.projectId === own.projectId && !run.archivedAt).flatMap((run) => run.gates.filter(needsReview).map((gate) => ({ runId: run.id, gate })));
    const fresh = open.filter(({ runId, gate }) => !swept.has(`${runId}:${gate.id}`));
    for (const key of [...swept]) if (!open.some(({ runId, gate }) => `${runId}:${gate.id}` === key)) swept.delete(key);
    if (fresh.length > 0) {
      for (const { runId, gate } of fresh) swept.add(`${runId}:${gate.id}`);
      parts.push(projectManagerGateSweep(fresh.map(({ runId, gate }) => ({ runId, gateId: gate.id, stepId: gate.stepId }))));
    }
    if (parts.length > 0) {
      this.busyManagers.add(agentId);
      try {
        await this.api().agents.ref(agentId).send(parts.join("\n\n"));
      } catch (error) {
        this.busyManagers.delete(agentId);
        throw error;
      }
      for (const subagentId of toldAbout) await this.scheduleSubagentArchive(subagentId, own.projectId, own.record).catch((error) => console.error("[playbooks] could not schedule the subagent workspace archive:", errorText(error)));
    } else if (this.runsOfManager(agentId).length) await this.onManagerTurnEnded(agentId);
    else await this.bus.flush();
    return true;
  }

  /** Called when an agent's session opens, the one hook that carries labels. */
  noteAgentLabels(agentId: string, labels: Readonly<Record<string, string>>): void {
    this.flowlySummarizers.delete(agentId);
    if (labels.flowly !== "summarizer") return;
    this.flowlySummarizers.set(agentId, Date.now() + 60 * 60_000);
    const oldest = this.flowlySummarizers.keys().next().value;
    if (this.flowlySummarizers.size > 4096 && oldest !== undefined) this.flowlySummarizers.delete(oldest);
  }

  /** The turn-ended hook has no labels: what was noted at session open, else (opened before a plugin reload) the agent's own. */
  private async isFlowlySummarizer(agentId: string): Promise<boolean> {
    if ((this.flowlySummarizers.get(agentId) ?? 0) > Date.now()) return true;
    this.flowlySummarizers.delete(agentId);
    const agent = (await this.api().agents.ref(agentId).refresh().catch(() => null))?.agent;
    return agent?.labels?.flowly === "summarizer";
  }

  // ---------------------------------------------------------------- ProjectPlaybooksManager subagent workspaces

  /** `project_manager.subagents.archive_workspace` and `archive_after`, with their defaults (on, 10 minutes). */
  private subagentArchiveSetting(config: { subagents?: { archiveWorkspace?: boolean; archiveAfterMs?: number } } | null | undefined): { archive: boolean; afterMs: number } {
    return { archive: config?.subagents?.archiveWorkspace ?? true, afterMs: config?.subagents?.archiveAfterMs ?? this.options.subagentArchiveAfterMs ?? DEFAULT_SUBAGENT_ARCHIVE_AFTER_MS };
  }

  /**
   * A ProjectPlaybooksManager was told that its subagent finished: its hidden workspace is archived after the grace period, unless
   * the project's `project_manager.subagents.archive_workspace` is false. The due time is saved, so a restart keeps it, and a
   * new finish of the same subagent moves it back. Only a subagent of a ProjectPlaybooksManager gets here (its parent is the ProjectPlaybooksManager).
   */
  private async scheduleSubagentArchive(subagentId: string, projectId: string, record: { workspaceId: string }): Promise<void> {
    const project = await this.projectOf(record.workspaceId).catch(() => null);
    const setting = this.subagentArchiveSetting(project ? (await loadProjectPlaybooksManager(project.root, { projectId })).config : null);
    if (!setting.archive) return;
    const subagent = (await this.api().agents.ref(subagentId).refresh().catch(() => null))?.agent;
    if (!subagent?.workspaceId || subagent.archivedAt) return;
    const entry = { agentId: subagentId, workspaceId: subagent.workspaceId, projectId, dueAt: Date.now() + setting.afterMs };
    await this.subagentArchives.upsert(entry);
    this.armSubagentArchive(entry);
  }

  private armSubagentArchive(entry: { agentId: string; dueAt: number }): void {
    const previous = this.subagentArchiveTimers.get(entry.agentId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.subagentArchiveTimers.delete(entry.agentId);
      void this.archiveSubagentWorkspace(entry.agentId).catch((error) => console.error(`[playbooks] subagent workspace archive of ${entry.agentId} failed:`, errorText(error)));
    }, Math.min(Math.max(0, entry.dueAt - Date.now()), 2 ** 31 - 1));
    (timer as unknown as { unref?: () => void }).unref?.();
    this.subagentArchiveTimers.set(entry.agentId, timer);
  }

  /** After a restart: the saved archives are armed again with the time left (the ones overdue run at once); nothing runs earlier than saved. */
  private async rearmSubagentArchives(): Promise<void> {
    for (const entry of await this.subagentArchives.all()) this.armSubagentArchive(entry);
  }

  /**
   * The grace period of a ProjectPlaybooksManager subagent is over: archives the subagent and its workspace when every guard
   * holds (`subagentWorkspaceRefusal`: a hidden Paseo worktree made for it, never a checkout of the project or a
   * run's workspace; nothing else in it; nothing running; no uncommitted changes; no unpushed commits).
   * Otherwise the workspace is kept and the reason is logged. The entry is gone either way: a new finish of the subagent starts a new grace.
   */
  async archiveSubagentWorkspace(subagentId: string): Promise<{ archived: boolean; reason: string }> {
    const entry = (await this.subagentArchives.all()).find((candidate) => candidate.agentId === subagentId);
    if (!entry) return { archived: false, reason: "nothing pending" };
    this.subagentArchiveTimers.delete(subagentId);
    const outcome = await this.trySubagentArchive(entry).catch((error: unknown) => ({ archived: false, reason: `could not check: ${errorText(error)}` }));
    await this.subagentArchives.remove(subagentId);
    if (outcome.archived) console.log(`[playbooks] workspace ${entry.workspaceId} of ProjectPlaybooksManager subagent ${subagentId} archived (project_manager.subagents.archive_workspace)`);
    else console.error(`[playbooks] workspace ${entry.workspaceId} of ProjectPlaybooksManager subagent ${subagentId} kept: ${outcome.reason}`);
    return outcome;
  }

  private async trySubagentArchive(entry: { agentId: string; workspaceId: string; projectId: string }): Promise<{ archived: boolean; reason: string }> {
    const keep = (reason: string) => ({ archived: false, reason });
    const project_manager = await this.projectManagerRegistry.read(entry.projectId);
    if (!project_manager) return keep("the project has no ProjectPlaybooksManager any more");
    const project = await this.projectOf(project_manager.workspaceId).catch(() => null);
    if (!project) return keep("the ProjectPlaybooksManager's workspace is gone, so the project root is unknown");
    if (!this.subagentArchiveSetting((await loadProjectPlaybooksManager(project.root, { projectId: entry.projectId })).config).archive) return keep("project_manager.subagents.archive_workspace is off");
    const subagent = (await this.api().agents.ref(entry.agentId).refresh().catch(() => null))?.agent;
    if (subagent && (subagent as { parentAgentId?: string | null }).parentAgentId !== project_manager.agentId) return keep("the agent is not a subagent of the project's ProjectPlaybooksManager");
    if (subagent && subagent.workspaceId !== entry.workspaceId) return keep("the agent is not in the recorded workspace any more");
    const workspace = await this.workspaceOf(entry.workspaceId);
    if (!workspace) return keep("the workspace no longer exists or is already archived");
    const listed = await this.api().agents.list({ filter: { projectKeys: [entry.projectId] } });
    const otherAgents = listed.entries.map((item) => item.agent).filter((agent) => agent.workspaceId === entry.workspaceId && agent.id !== entry.agentId && !agent.archivedAt && !agent.internal).map((agent) => agent.id);
    const directory = workspace.workspaceDirectory ?? null;
    const refusal = subagentWorkspaceRefusal({
      workspace: { id: workspace.id, kind: workspace.workspaceKind, background: workspace.background ?? null, worktreeSlug: workspace.worktreeSlug ?? null, directory },
      projectManagerWorkspaceId: project_manager.workspaceId,
      projectRoot: project.root,
      runWorkspaceIds: this.store.list().map((run) => run.workspaceId),
      otherAgents,
      agent: subagent ? { status: subagent.status, pendingPermissions: subagent.pendingPermissions?.length ?? 0 } : { status: "idle", pendingPermissions: 0 },
      dirty: directory && existsSync(directory) ? await dirtyPaths(directory, []).catch(() => null) : [],
      unpushed: directory && existsSync(directory) ? await unpushedCommits(directory) : [],
    });
    if (refusal) return keep(refusal);
    if (subagent && !subagent.archivedAt) await this.api().agents.ref(entry.agentId).archive().catch((error) => console.error(`[playbooks] could not archive subagent ${entry.agentId}:`, errorText(error)));
    await this.archiveWorkspace(entry.workspaceId);
    return { archived: true, reason: "archived" };
  }

  /** Resumes a failed top-level new-workspace launch, including one whose reservation was lost on reload. */
  async recoverLaunch(callerWorkspaceId: string | null, input: { runId: string; workspaceId: string; playbook: string; inputs: Record<string, VarValue>; failedManagerId?: string | undefined }) {
    const { runId, workspaceId } = input;
    if (!/^run_[a-f0-9]{6}$/.test(runId)) throw new UserError("invalid run id");
    if (this.recoveringLaunches.has(workspaceId) || [...this.recoveringLaunches.values()].includes(runId)) throw new UserError(`launch recovery for ${runId} or workspace ${workspaceId} is already in progress`);
    if (this.workspaceStarts.has(workspaceId)) throw new UserError("a playbook start is already in progress in this workspace");
    this.recoveringLaunches.set(workspaceId, runId);
    try {
      const workspace = await this.lookupWorkspace(workspaceId);
      if (!workspace?.workspaceDirectory || workspace.workspaceKind !== "worktree") throw new UserError("recovery requires the original worktree workspace");
      const callerWorkspace = callerWorkspaceId ? await this.lookupWorkspace(callerWorkspaceId) : null;
      if (!callerWorkspace || callerWorkspace.projectId !== workspace.projectId) throw new UserError("recovery must be requested from the same project");
      const saved = this.store.get(runId);
      if (saved) {
        const resolved = engine.resolveRunInputs(saved.playbook, input.inputs);
        if (saved.workspaceId !== workspaceId || saved.playbook.id !== input.playbook || !resolved.ok || canonicalJson(saved.inputs) !== canonicalJson(resolved.inputs)) {
          throw new UserError("the persisted run does not match the requested workspace, playbook and inputs");
        }
        return { runId, workspaceId, managerAgentId: saved.managerAgentId, status: saved.status, reused: true };
      }
      const branch = worktreeBranch(input.playbook, runId.slice(4));
      if (await currentRef(workspace.workspaceDirectory) !== branch) throw new UserError(`the original workspace must be on branch ${branch}`);
      if (this.store.list().some((run) => Object.values(run.steps).some((step) =>
        step.fanout?.children.some((child) => child.runId === runId) || step.fanout?.pool?.passes.some((pass) => pass.runId === runId),
      ))) throw new UserError("launch recovery is only for standalone runs");
      const reservations = this.reservations.get(workspaceId) ?? [];
      await this.loadLaunchJobs();
      const launchJob = this.launchJobs.get(runId);
      if (this.runningLaunchJobs.has(runId)) throw new UserError("The original launch is still in progress.");
      const reserved = reservations.find((entry) => entry.runId === runId);
      if (reservations.some((entry) => entry !== reserved) || (reserved && (!reserved.created || reserved.parent || reserved.playbook.id !== input.playbook))) {
        throw new UserError("the workspace has an incompatible launch reservation");
      }
      const savedLaunch = workspace.metadata?.["playbooks.launch"];
      const verified = savedLaunch && typeof savedLaunch === "object" && !Array.isArray(savedLaunch) ? savedLaunch : null;
      const readinessSha = reserved?.verifiedLaunch?.sha ?? verified?.sha;
      if (readinessSha !== undefined && (typeof readinessSha !== "string" || !/^[a-f0-9]{40,64}$/.test(readinessSha))) {
        throw new UserError("the reserved checkout commit is invalid");
      }
      let playbook = reserved?.playbook ?? launchJob?.reservation.playbook;
      if (!playbook) {
        const options = { projectId: workspace.projectId };
        if (readinessSha && !isGlobalPlaybook(input.playbook)) {
          const source = await readAtRef(workspace.workspaceDirectory, readinessSha, options);
          if ("error" in source) throw new UserError(source.error);
          playbook = lookup(source.loaded.entries, input.playbook)?.playbook ?? undefined;
        } else {
          playbook = lookup((await loadPlaybooks(workspace.workspaceDirectory, options)).entries, input.playbook)?.playbook ?? undefined;
        }
      }
      if (!playbook || playbook.id !== input.playbook || playbook.singleton || (playbook.managerMode === "none" && !readinessSha && !launchJob?.followUp)) throw new UserError("recovery requires the exact id of a valid standalone playbook with its own workspace");
      const resolved = engine.resolveRunInputs(playbook, input.inputs);
      if (!resolved.ok) throw new UserError(resolved.errors.join("; "));
      if (reserved && canonicalJson(resolved.inputs) !== canonicalJson(reserved.inputs)) throw new UserError("inputs do not match the original launch");
      const key = this.inFlightKey(workspace.projectId, playbook.id, resolved.inputs);
      const fingerprint = createHash("sha256").update(key).digest("hex");
      const kickoff = kickoffMetadata(workspace.metadata);
      if (kickoff && (kickoff.runId !== runId || kickoff.fingerprint !== fingerprint)) {
        throw new UserError("The playbook and inputs must match the original manager kickoff.");
      }
      const pendingKickoff = await this.pendingKickoff(fingerprint, runId);
      if (launchJob && (launchJob.workspaceId !== workspaceId || launchJob.fingerprint !== fingerprint)) throw new UserError("The saved launch job does not match the original workspace and inputs.");
      const managed = pendingKickoff?.managed === true || Boolean(launchJob?.followUp && !pendingKickoff);
      const legacyRetry = Boolean(input.failedManagerId && pendingKickoff && !pendingKickoff.managed &&
        this.store.list().some((run) => isPipeline(run) && run.jobs.some((job) =>
          this.followUpPending(run, job) && job.followUps.some((entry) => entry.runId === runId))));
      if (input.failedManagerId && !legacyRetry) throw new UserError("A failed manager receipt can only be used for an unconfirmed legacy job follow-up.");
      if (input.failedManagerId) {
        const failed = (await this.api().agents.ref(input.failedManagerId).refresh())?.agent;
        if (failed && (!failed.archivedAt || failed.workspaceId !== workspaceId)) {
          throw new UserError("The failed manager receipt does not identify a missing or archived manager of this workspace.");
        }
      }
      const startup = workspace.metadata?.["playbooks.manager-startup"];
      const beforeDispatch = !pendingKickoff && (startup === "preparing" || startup === "starting" || startup === "preflight-failed" || startup === "preflight-timeout");
      if (kickoff && !pendingKickoff && !beforeDispatch && !managed) throw new UserError("The original manager kickoff receipt is unavailable.");
      if (pendingKickoff && (pendingKickoff.runId !== runId || pendingKickoff.workspaceId !== workspaceId || pendingKickoff.branch !== branch)) {
        throw new UserError("The matching kickoff receipt belongs to a different launch.");
      }
      if (verified && (verified.runId !== runId || verified.fingerprint !== fingerprint)) throw new UserError("the workspace launch metadata does not match the requested run and inputs");
      if (this.store.list().some((run) => run.workspaceId === workspaceId || run.id === runId)) throw new UserError("a run already exists for this workspace or run id");
      if (this.startsInFlight.has(key) || [...this.startsInFlight.values()].some((start) => start.runId === runId)) throw new UserError("a matching launch is still in progress");
      if ([...this.reservations.values()].some((entries) => entries.some((entry) =>
        entry !== reserved && (entry.runId === runId || (entry.projectId === workspace.projectId && entry.playbook.id === playbook.id && canonicalJson(entry.inputs) === canonicalJson(resolved.inputs))),
      ))) throw new UserError("another matching launch reservation exists");
      const duplicate = this.duplicateOf(workspace.projectId, playbook.id, resolved.inputs);
      if (duplicate && (duplicate.runId !== runId || duplicate.workspaceId !== workspaceId)) throw new UserError(duplicate.message);
      this.checkConcurrency(playbook, workspace.projectId);
      const entry = { runId };
      this.startsInFlight.set(key, entry);
      try {
        if (typeof readinessSha === "string" || beforeDispatch || managed || legacyRetry) await this.awaitVerifiedWorkspace(workspaceId, readinessSha);
        let cursor: string | undefined;
        let retainedManagerId: string | undefined;
        do {
          const listed = await this.api().agents.list({
            includeBackground: true,
            filter: { projectKeys: [workspace.projectId], includeArchived: true },
            page: { limit: 100, ...(cursor ? { cursor } : {}) },
          });
          for (const { agent } of listed.entries) {
            if (agent.workspaceId !== workspaceId) {
              if (!agent.archivedAt && agent.labels?.[LAUNCH_RECOVERY_LABEL] === runId) throw new UserError("The launch manager exists in another workspace.");
              continue;
            }
            if (legacyRetry && agent.id === input.failedManagerId && agent.archivedAt) continue;
            if (playbook.managerMode === "none" || retainedManagerId || agent.archivedAt || agent.status !== "idle" || agent.pendingPermissions?.length ||
              agent.labels?.[MANAGER_LABEL] !== "true" || agent.labels?.[LAUNCH_RECOVERY_LABEL] !== runId ||
              agent.labels?.[LAUNCH_RECOVERY_INPUTS_LABEL] !== fingerprint ||
              this.store.list().some((run) => run.managerAgentId === agent.id)) {
              throw new UserError("an agent already exists in the launch workspace and cannot be reused for recovery");
            }
            retainedManagerId = agent.id;
          }
          cursor = listed.pageInfo.nextCursor ?? undefined;
        } while (cursor);
        if (this.store.list().some((run) => run.workspaceId === workspaceId || run.id === runId)) throw new UserError("a run appeared during recovery");
        this.checkConcurrency(playbook, workspace.projectId);
        if (pendingKickoff && !retainedManagerId && !managed && !legacyRetry) {
          throw new UserError("The original kickoff may have been accepted. Recovery cannot create another manager or send the kickoff again.");
        }
        if (legacyRetry && retainedManagerId) throw new UserError("A live manager already exists for the legacy launch. Recover it without a failed manager receipt.");
        if (!reserved) this.addReservation(workspaceId, {
          runId, projectId: workspace.projectId, branch, playbook, inputs: resolved.inputs, created: true,
          ...(readinessSha ? { verifiedLaunch: { sha: readinessSha, ref: typeof verified?.ref === "string" ? verified.ref : readinessSha, phase: "manager", autoStart: verified?.autoStart !== false } } : {}),
          ...(pendingKickoff?.priority !== undefined ? { priority: pendingKickoff.priority }
            : launchJob?.reservation.priority !== undefined ? { priority: launchJob.reservation.priority }
            : typeof verified?.priority === "number" ? { priority: verified.priority } : {}),
          ...(pendingKickoff?.quotaExempt || launchJob?.reservation.quotaExempt || verified?.quotaExempt === true ? { quotaExempt: true } : {}),
        });
        const managerId = playbook.managerMode === "none" ? "" : retainedManagerId ?? (await this.createReplacementManager(workspaceId, playbook, { runId, fingerprint })).id;
        try {
          await this.startPlaybook({ id: managerId, workspaceId, cwd: workspace.workspaceDirectory }, playbook.id, resolved.inputs, typeof readinessSha === "string"
            ? { playbook, verifiedLaunchId: runId, recoveredLaunchId: runId, hold: (reserved?.verifiedLaunch?.autoStart ?? verified?.autoStart) === false }
            : { playbook, recoveredLaunchId: runId,
                ...(managed || legacyRetry ? { kickoffAfterSave: true, hold: (pendingKickoff?.autoStart ?? launchJob?.autoStart ?? false) === false }
                  : pendingKickoff ? { hold: true, pauseForKickoffRecovery: true } : {}) });
        } catch (error) {
          throw new UserError(`recovery retained manager ${managerId} in workspace ${workspaceId}; inspect it and run ${runId} before retrying: ${errorText(error)}`);
        }
        if (typeof readinessSha === "string") {
          await this.clearLaunchIntent(fingerprint, runId);
          await this.deliver(runId);
        } else if (managed || legacyRetry) {
          if (this.store.get(runId)?.managerRecoveryPrompt) await this.deliver(runId);
        } else if (!pendingKickoff) await this.handOff(managerId, runId, true, false);
        if (workspace.metadata?.["playbooks.manager-startup"]) await this.api().workspaces.ref(workspaceId)
          .setMetadata({ "playbooks.manager-startup": null }).catch((error: unknown) =>
            console.warn("[playbooks] could not clear manager startup status:", errorText(error)));
        return { runId, workspaceId, managerAgentId: managerId, status: this.store.get(runId)!.status, reused: false };
      } finally {
        if (this.startsInFlight.get(key) === entry) this.startsInFlight.delete(key);
      }
    } finally {
      this.recoveringLaunches.delete(workspaceId);
    }
  }

  /** Registration and native setup alone do not prove that commands can execute. */
  private async awaitVerifiedWorkspace(workspaceId: string, sha?: string, assertCurrent = () => {}, timeoutMs = 10 * 60_000): Promise<void> {
    const signal = this.launchShutdown.signal;
    const deadline = Date.now() + timeoutMs;
    const workspace = this.api().workspaces.ref(workspaceId);
    const check = () => {
      signal.throwIfAborted();
      assertCurrent();
    };
    const pause = async () => {
      const remaining = deadline - Date.now();
      if (remaining > 0) await sleep(Math.min(750, remaining), undefined, { signal });
    };
    // These SDK calls have no AbortSignal. Stop waiting on cancellation or deadline,
    // but still close a terminal whose creation is acknowledged late.
    const bounded = async <T>(phase: string, start: () => Promise<T>, late?: (value: T) => Promise<void>): Promise<T> => {
      check();
      if (Date.now() >= deadline) throw new WorkspacePending("Workspace readiness is still pending.");
      const call = start();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const interrupted = new Promise<never>((_, reject) => {
        const inspect = () => {
          try {
            check();
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw new WorkspaceReadinessTimeout(`Workspace readiness request timed out during ${phase} (${timeoutMs} ms total budget).`);
            timer = setTimeout(inspect, Math.min(250, remaining));
          } catch (error) {
            if (late) void call.then(late, () => {});
            reject(error);
          }
        };
        timer = setTimeout(inspect, Math.min(250, Math.max(0, deadline - Date.now())));
      });
      try {
        return await Promise.race([call, interrupted]);
      } finally {
        clearTimeout(timer);
      }
    };
    const setup = async () => {
      check();
      const info = await bounded("setup lookup", () => this.workspaces.get(workspaceId, { fresh: true }));
      check();
      if (!info || info.archivingAt) throw new UserError("Workspace is unavailable.");
      if (info.setupStatus === "failed") throw new UserError("Workspace setup failed.");
      if (info.setupStatus === "blocked") throw new UserError("Workspace setup is blocked.");
      return info.setupStatus;
    };
    while (Date.now() < deadline) {
      if (await setup() === "running") {
        await pause();
        continue;
      }
      if (Date.now() >= deadline) break;
      if (!workspace.terminals?.create) {
        if (sha) throw new UserError("Verifying the Workspace checkout requires a terminal.");
        return;
      }
      const marker = `playbooks-ready-${randomBytes(12).toString("hex")}`;
      const terminal = await bounded("terminal creation", () => workspace.terminals.create({
        name: "Playbooks startup check",
        command: "sh",
        args: ["-c", 'if test -z "$1" || test "$(git rev-parse HEAD)" = "$1"; then printf "%s\\n" "$2"; else printf "%s\\n" "$2-mismatch"; fi; read -r line', "playbooks-startup", sha ?? "", marker],
      }), late => late.kill().catch(error => console.warn("[playbooks] could not close late startup terminal:", errorText(error))));
      let ready = false;
      let probeFailed = false;
      try {
        const probeDeadline = Math.min(deadline, Date.now() + 60_000);
        while (Date.now() < probeDeadline) {
          check();
          const capture = await bounded("marker capture", () => terminal.capture({ stripAnsi: true }));
          check();
          if (capture.lines.some(line => line.trim() === `${marker}-mismatch`)) {
            throw new UserError("the workspace checkout differs from the verified origin commit");
          }
          if (capture.lines.some(line => line.trim() === marker)) {
            ready = true;
            break;
          }
          await pause();
        }
      } catch (error) {
        probeFailed = true;
        throw error;
      } finally {
        // Cleanup has a separate grace period, including after cancellation or expiry.
        // Never start a second probe while the first may still be open.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([terminal.kill(), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new WorkspaceReadinessTimeout("Workspace probe cleanup timed out.")), 5_000);
          })]);
        } catch (error) {
          if (!probeFailed) throw error;
          console.warn("[playbooks] could not close failed startup terminal:", errorText(error));
        } finally {
          clearTimeout(timer);
        }
      }
      check();
      if (Date.now() >= deadline) break;
      if (ready && await setup() !== "running" && Date.now() < deadline) return;
      await pause();
    }
    check();
    throw new WorkspacePending(`Workspace readiness was not confirmed within ${timeoutMs / 1000} seconds.`);
  }

  private async finishVerifiedLaunch(workspaceId: string, reservation: Reservation, beforeDispatch?: () => Promise<void>) {
    const { runId, playbook, inputs } = reservation;
    const launch = reservation.verifiedLaunch!;
    if (this.recoveringLaunches.has(workspaceId) || this.workspaceStarts.has(workspaceId)) throw new UserError("another launch is in progress in this workspace");
    this.recoveringLaunches.set(workspaceId, runId);
    try {
      await this.awaitVerifiedWorkspace(workspaceId, launch.sha);
      if (reservation.projectId) this.checkConcurrency(playbook, reservation.projectId);
      const workspace = await this.workspaceOf(workspaceId);
      if (!workspace?.workspaceDirectory || workspace.archivingAt || workspace.projectId !== reservation.projectId) throw new UserError("the reserved workspace is unavailable");
      await beforeDispatch?.();
      launch.phase = "manager";
      const fingerprint = createHash("sha256").update(this.inFlightKey(reservation.projectId, playbook.id, inputs)).digest("hex");
      const managerAgentId = playbook.managerMode === "none" ? "" : reservation.callerId ?? (await this.createReplacementManager(workspaceId, playbook, { runId, fingerprint })).id;
      const run = await this.startPlaybook({ id: managerAgentId, workspaceId, cwd: workspace.workspaceDirectory }, playbook.id, inputs, {
        playbook,
        hold: !launch.autoStart,
        verifiedLaunchId: runId,
      });
      await this.clearLaunchIntent(fingerprint, runId);
      if (run.managerRecoveryPrompt) await this.deliver(runId);
      return { status: "started" as const, workspaceId, managerAgentId, runId };
    } catch (error) {
      const action = launch.phase === "preflight"
        ? "Retry the same start after workspace readiness is restored."
        : "Check get_run and the workspace agents before using recover_launch.";
      throw new UserError(`Launch ${runId} kept workspace ${workspaceId}: ${errorText(error)}. ${action}`, { cause: error });
    } finally {
      this.recoveringLaunches.delete(workspaceId);
    }
  }

  private async startInNewWorkspace(projectId: string | null, workspaceDir: string, playbook: Playbook, inputs: Record<string, VarValue>, workspaceName?: string, child?: { runId: string; parent: NonNullable<Run["parent"]>; background?: boolean; attemptId?: string; checkedAttempt?: string }, priority?: number, quotaExempt?: boolean, preassignedRunId?: string, verified?: VerifiedLaunch, allowDuplicate = false, reportWorkspace?: (result: { status: "preparing"; workspaceId: string; runId: string }) => void, background?: BackgroundLaunch, autoStart = true, executionId?: string, after = playbook.startAfter ?? [], checkoutRoot = workspaceDir) {
    if (background?.managerMode) playbook = { ...playbook, managerMode: background.managerMode };
    const caller = child ? this.store.get(child.parent.runId)?.managerAgentId : background?.callerId;
    const callerId = playbook.managerMode === "caller" ? caller : undefined;
    let runId = child?.runId ?? preassignedRunId ?? `run_${shortId()}`;
    let branch = worktreeBranch(playbook.id, runId.replace(/^run_/, ""));
    let base = verified?.sha;
    if (!base && playbook.workspace.base) {
      const branch = playbook.workspace.base.slice("origin/".length);
      const { ref, fetchError } = await freshRefInfo(workspaceDir, branch);
      if (fetchError || ref !== playbook.workspace.base) {
        throw new UserError(`Could not fetch the configured workspace base ${playbook.workspace.base}${fetchError ? `: ${fetchError}` : ""}`);
      }
      base = `refs/remotes/${ref}`;
    }
    base ??= await freshWorktreeBase(workspaceDir);
    const execution = executionId ? (await workspaceExecutions()).find(({ id }) => id === executionId) : undefined;
    if (executionId && !execution) throw new UserError("This execution choice expired or is no longer available. Choose an available option and try again.");
    const configured = workspaceMetadata(playbook);
    const metadata = execution ? { ...configured.metadata, ...execution.metadata } : configured.metadata;
    const key = this.inFlightKey(projectId, playbook.id, inputs);
    const fingerprint = createHash("sha256").update(key).digest("hex");
    const durableKickoff = !callerId && !verified && !child && playbook.managerMode !== "none";
    if (durableKickoff && !allowDuplicate) {
      const pending = await this.matchingKickoff(fingerprint);
      if (pending) {
        throw new UserError(`Launch ${pending.runId} has a saved manager kickoff in workspace ${pending.workspaceId}. Inspect that launch before starting another.`);
      }
    }
    let request: Parameters<PaseoApi["workspaces"]["create"]>[0] = {
      title: workspaceTitle(playbook.title, inputs, workspaceName, playbook.workspace.title),
      ...(verified ? { background: false, idempotencyKey: `playbooks:workspace:${runId}` } : child?.background ? { background: true } : {}),
      ...(verified ? { metadata: { ...metadata, "playbooks.launch": { runId, sha: verified.sha, ref: verified.ref, autoStart: verified.autoStart, ...(priority !== undefined ? { priority } : {}), ...(quotaExempt ? { quotaExempt } : {}), fingerprint } } } : metadata ? { metadata } : {}),
      ...(durableKickoff ? { metadata: { ...metadata, [KICKOFF_METADATA]: { runId, fingerprint } } } : {}),
      source: { kind: "worktree", cwd: workspaceDir, action: "branch-off", branchName: branch, ...(base ? { refName: base } : {}) },
    };
    if (verified?.requestFingerprint && after.length === 0) {
      // Paseo de-duplicates creates only when both the key and request match.
      const intentPath = path.join(this.launchIntentsDir, `${fingerprint}.json`);
      const previous = await this.readLaunchIntent(intentPath);
      if (previous) {
        ({ runId, branch, verified, request, playbook, priority, quotaExempt } = previous);
        const inFlight = this.startsInFlight.get(key);
        if (inFlight) inFlight.runId = runId;
      } else {
        await mkdir(this.launchIntentsDir, { recursive: true });
        const temp = `${intentPath}.tmp`;
        await writeFile(temp, JSON.stringify({ runId, branch, verified, request, playbook, priority, quotaExempt }), { mode: 0o600 });
        await rename(temp, intentPath);
      }
      if (verified.requestFingerprint) {
        const index = path.join(this.launchIntentsDir, `request-${verified.requestFingerprint}`);
        const temp = `${index}.tmp`;
        await writeFile(temp, fingerprint, { mode: 0o600 });
        await rename(temp, index);
      }
    }
    const reservation: Reservation = { runId, projectId, branch, playbook, inputs, created: true, ...(callerId ? { callerId } : {}), ...(child ? { parent: child.parent, checkedAttempt: child.checkedAttempt } : {}), ...(priority !== undefined ? { priority } : {}), ...(quotaExempt ? { quotaExempt: true } : {}), ...(verified ? { verifiedLaunch: { ...verified, phase: "preflight" } } : {}) };
    if (child?.checkedAttempt) {
      this.assertClaimedChild(child.parent, runId, child.checkedAttempt, inputs, playbook);
    } else if (after.length > 0) {
      if (child) throw new UserError("Start prerequisites require a standalone new-workspace launch.");
      const sha = await resolveCommit(workspaceDir, base ?? "HEAD");
      if (!sha || await resolveCommit(checkoutRoot, sha) !== sha) throw new UserError("The launch base is unavailable in the registered project checkout.");
      request = { ...request, source: { kind: "worktree", cwd: checkoutRoot, action: "branch-off", branchName: branch, refName: sha } };
      const conditions = resolveStartConditions(after, inputs);
      const blockers = conditions.map((condition) => "run" in condition
        ? { ref: condition.run.id, detail: "Waiting for the prerequisite run." }
        : { ref: condition.check.name, detail: "Waiting for the approved pre-launch check." });
      const job: LaunchJob = {
        status: "deferred", runId, workspaceId: null, request: { ...request, idempotencyKey: `playbooks:workspace:${runId}` },
        reservation, fingerprint, autoStart, blockers, deferred: { conditions, states: [], nextCheckAt: 0 },
        ...(background?.requestKey ? { requestKey: background.requestKey } : {}),
        ...(background?.followUp ? { followUp: background.followUp } : {}),
      };
      await this.saveLaunchJob(job);
      this.wakeDeferredStarts();
      throw new DeferredStart({ status: "deferred", workspaceId: null, runId, blockers });
    }
    if (background?.acknowledge && (playbook.managerMode !== "none" || background.followUp)) {
      const job: LaunchJob = {
        status: "preparing", runId, workspaceId: null, request: { ...request, idempotencyKey: `playbooks:workspace:${runId}` },
        reservation, fingerprint, autoStart, requestKey: background.requestKey,
        ...(background.followUp ? { followUp: background.followUp } : {}),
      };
      await this.saveLaunchJob(job);
      const running = this.runLaunchJob(job);
      background.acknowledge(this.launchJobSummary(job));
      return running;
    }
    const created = await this.createWorkspace(request);
    this.addReservation(created.id, reservation);
    if (verified) return this.finishVerifiedLaunch(created.id, reservation);
    if (playbook.managerMode === "none") {
      // No manager agent: the plugin creates the run itself, from the reservation, and drives it.
      try {
        const run = await this.startPlaybook({ id: "", workspaceId: created.id, cwd: workspaceDir }, playbook.id, inputs, { playbook, ...(priority !== undefined ? { priority } : {}), ...(quotaExempt ? { quotaExempt: true } : {}) });
        return { status: "started" as const, workspaceId: created.id, managerAgentId: "", runId: run.id };
      } catch (error) {
        this.reservations.delete(created.id);
        throw error;
      }
    }
    const startForCaller = async (id: string) => {
      const run = await this.startPlaybook({ id, workspaceId: created.id, cwd: workspaceDir }, playbook.id, inputs, {
        playbook, kickoffAfterSave: true, hold: !autoStart,
      });
      if (run.managerRecoveryPrompt) await this.deliver(run.id);
      return { status: "started" as const, workspaceId: created.id, managerAgentId: id, runId: run.id };
    };
    const workspace = this.api().workspaces.ref(created.id);
    const setStartup = async (state: string | null) => {
      await workspace.setMetadata?.({ "playbooks.manager-startup": state }).catch((error: unknown) =>
        console.warn("[playbooks] could not update manager startup status:", errorText(error)));
    };
    if (child?.attemptId) {
      const { runId: parentId, stepId, key } = child.parent;
      const currentItem = (parent: Run | undefined) => {
        const step = parent?.steps[stepId];
        if (step?.status !== "running" || step.attempts.at(-1)?.agentId !== child.attemptId) return undefined;
        return step.fanout?.children.find((item) => item.key === key && item.runId === runId && item.status === "starting");
      };
      const assertCurrent = () => {
        if (!currentItem(this.store.get(parentId))) throw new UserError("the fan-out child launch is no longer current");
        if (child.checkedAttempt) this.assertClaimedChild(child.parent, runId, child.checkedAttempt, inputs, playbook);
      };
      await this.store.mutate(parentId, (parent) => {
        const item = currentItem(parent);
        if (item) item.workspaceId = created.id;
      });
      const prepare = async () => {
        let dispatching = false;
        try {
          assertCurrent();
          await setStartup("preparing");
          await this.awaitVerifiedWorkspace(created.id, undefined, assertCurrent, FANOUT_READINESS_TIMEOUT_MS);
          await setStartup("starting");
          if (callerId) {
            assertCurrent();
            await startForCaller(callerId);
            await setStartup(null);
            return;
          }
          const config = this.managerConfig(playbook, await this.managerSkips(playbook));
          this.launchShutdown.signal.throwIfAborted();
          assertCurrent();
          dispatching = true;
          await created.agents.create({
            config,
            title: `Playbook Manager · ${playbook.title}`,
            labels: { [MANAGER_LABEL]: "true" },
            prompt: managerKickoff(playbook, inputs),
          });
          await setStartup(null);
        } catch (error) {
          if (this.launchShutdown.signal.aborted) return;
          const failed = await this.store.mutate(parentId, (parent) => {
            const item = currentItem(parent);
            if (!item || this.store.get(runId)) return false;
            Object.assign(item, { status: "not_started", error: errorText(error), endedAt: nowIso() });
            return true;
          });
          // An ambiguous dispatch may still deliver its kickoff. Keep its original reservation.
          if (!dispatching) this.dropReservation(created.id, reservation);
          await setStartup(failed ? (dispatching ? "manager-failed" : workspaceReadinessFailure(error)) : null);
        }
      };
      void prepare().catch((error: unknown) => console.error(`[playbooks] fan-out launch ${runId} failed:`, errorText(error)));
      return { status: "started" as const, workspaceId: created.id, managerAgentId: "", runId };
    }
    if (reportWorkspace) {
      await setStartup("preparing");
      reportWorkspace({ status: "preparing", workspaceId: created.id, runId });
    }
    try {
      await this.awaitVerifiedWorkspace(created.id);
    } catch (error) {
      this.launchShutdown.signal.throwIfAborted();
      if (reportWorkspace || durableKickoff) await setStartup(workspaceReadinessFailure(error));
      console.warn(`[playbooks] workspace readiness failed for ${runId} in ${created.id}:`, errorText(error));
      throw new UserError(`Launch ${runId} kept workspace ${created.id}. Workspace readiness check failed: ${errorText(error)}`);
    }
    if (reportWorkspace) await setStartup("starting");
    this.launchShutdown.signal.throwIfAborted();
    try {
      if (callerId) return await startForCaller(callerId);
      const config = this.managerConfig(playbook, await this.managerSkips(playbook));
      if (durableKickoff) await this.reserveKickoff(fingerprint, { runId, workspaceId: created.id, branch, priority, quotaExempt });
      const manager = await created.agents.create({
        config,
        title: `Playbook Manager · ${playbook.title}`,
        labels: {
          [MANAGER_LABEL]: "true",
          ...(durableKickoff && { [LAUNCH_RECOVERY_LABEL]: runId, [LAUNCH_RECOVERY_INPUTS_LABEL]: fingerprint }),
        },
        prompt: managerKickoff(playbook, inputs),
      });
      reservation.managerAgentId = manager.id;
      if (reportWorkspace) await setStartup(null);
      return { status: "started" as const, workspaceId: created.id, managerAgentId: manager.id, runId };
    } catch (error) {
      if (reportWorkspace) await setStartup("manager-failed");
      if (!durableKickoff) throw error;
      throw new UserError(`Launch ${runId} kept workspace ${created.id}. Manager kickoff could not be confirmed. Inspect that workspace and run before recovering the launch.`);
    }
  }

  /**
   * start_playbook with `newWorkspace`: the run gets its own workspace and its own Playbook
   * Manager, so any manager can start one, a batch's included (rework for an ejected job).
   */
  async startPlaybookElsewhere(manager: { cwd: string; workspaceId: string | null }, playbookId: string, inputs: Record<string, unknown>, workspaceName?: string, priority?: number, quotaExempt?: boolean, allowDuplicate = true, background?: BackgroundLaunch, autoStart = true) {
    if (background) await this.loadLaunchJobs();
    let workspaceDir = manager.cwd;
    let checkoutRoot = manager.cwd;
    let projectId: string | null = null;
    if (manager.workspaceId) {
      const workspace = await this.lookupWorkspace(manager.workspaceId);
      if (workspace) {
        workspaceDir = workspace.workspaceDirectory ?? manager.cwd;
        checkoutRoot = workspace.projectRootPath;
        projectId = workspace.projectId;
      }
    }
    const loaded = await loadPlaybooks(workspaceDir, projectId ? { projectId } : {});
    const found = findEntry(loaded.entries, playbookId);
    if ("error" in found) throw new UserError(found.error);
    const entry = found.entry;
    if (!entry) throw new UserError(`no playbook "${playbookId}" in this workspace (have: ${loaded.entries.map((e) => e.id).join(", ") || "none"})`);
    if (!entry.playbook) throw new UserError(`playbook "${playbookId}" is invalid:\n${entry.errors.join("\n")}`);
    const playbook = entry.playbook;
    if (playbook.singleton) {
      if (!background?.callerId) throw new UserError(`"${playbookId}" is a singleton: start it through its pipeline.`);
      if (!projectId || background?.after?.length) throw new UserError("A singleton requires a project and cannot have launch prerequisites.");
      const run = await this.startPipeline(workspaceDir, projectId, playbook, background);
      return { status: "started" as const, workspaceId: run.workspaceId, managerAgentId: run.managerAgentId, runId: run.id };
    }
    if (background?.takeOver || background?.expectedManagerId) throw new UserError("Use adopt_run to take over an ordinary run.");
    const resolved = engine.resolveRunInputs(playbook, inputs);
    if (!resolved.ok) throw new UserError(resolved.errors.join("; "));
    const after = [...(playbook.startAfter ?? []), ...(background?.after ?? [])];
    if (after.length > 0) {
      if (background?.forbidDeferred) throw new UserError("A fan-out replacement cannot have start prerequisites.");
      await this.loadLaunchJobs();
    }
    if (!allowDuplicate || after.length > 0) {
      const duplicate = this.duplicateOf(projectId, playbook.id, resolved.inputs);
      if (duplicate) return duplicate;
    }
    if (projectId && after.length === 0) this.checkConcurrency(playbook, projectId);
    return this.trackNewStart(projectId, playbook, resolved.inputs, (runId) => this.startInNewWorkspace(projectId, workspaceDir, playbook, resolved.inputs, workspaceName, undefined, priority, quotaExempt, runId, undefined, allowDuplicate, undefined, background, autoStart, undefined, after, checkoutRoot), allowDuplicate);
  }

  /** Whether the playbook, as the workspace has it, declares `isolation: { mode: worktree }` (false when the workspace or playbook is missing or invalid). */
  async isIsolatedPlaybook(workspaceId: string, playbookId: string): Promise<boolean> {
    const workspace = await this.lookupWorkspace(workspaceId);
    if (!workspace) return false;
    const loaded = await loadPlaybooks(workspace.workspaceDirectory ?? workspace.projectRootPath, { projectId: workspace.projectId });
    return lookup(loaded.entries, playbookId)?.playbook?.isolation.mode === "worktree";
  }

  /** Whether the workspace holds a reservation for exactly this playbook and inputs: what the Playbook Manager the plugin created for it calls start_playbook with (another agent of the workspace starting its own run is not that). */
  hasReservationFor(workspaceId: string | null, playbookId: string, inputs: Record<string, unknown>): boolean {
    if (workspaceId === null) return false;
    return (this.reservations.get(workspaceId) ?? []).some((r) => {
      if (r.playbook.id !== playbookId) return false;
      const resolved = engine.resolveRunInputs(r.playbook, inputs);
      return resolved.ok && JSON.stringify(resolved.inputs) === JSON.stringify(r.inputs);
    });
  }

  hasReservation(workspaceId: string | null): boolean {
    return workspaceId !== null && (this.reservations.get(workspaceId)?.length ?? 0) > 0;
  }
}
