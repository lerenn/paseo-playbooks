import { z } from "zod";
import { StartAfterSchema } from "./start-conditions";
import { stepTiming } from "./slow";
import { stepWaitedMs } from "./wait";

/** Plain values that inputs and outputs carry. */
export const VarValueSchema = z.union([z.string(), z.number(), z.boolean()]);
export type VarValue = z.infer<typeof VarValueSchema>;

/**
 * `list`: a JSON array of scalars or flat objects, kept as its JSON text (so values stay plain strings in run
 * state). See `parseList` in vars.ts for the bounds.
 */
export const VarTypeSchema = z.enum(["string", "number", "boolean", "enum", "list"]);
export type VarType = z.infer<typeof VarTypeSchema>;

export const VarDefSchema = z.object({
  type: VarTypeSchema,
  values: z.array(z.string()).optional(),
  required: z.boolean().optional(),
  default: VarValueSchema.optional(),
  description: z.string().optional(),
});
export type VarDef = z.infer<typeof VarDefSchema>;

export const PermissionRuleSchema = z.object({
  /** Provider with verified ACP request and response semantics. */
  provider: z.literal("copilot"),
  /** Only shell execution has a verified full command. */
  tool: z.literal("execute"),
  /** Literal simple command with single spaces between words. */
  command: z.string().regex(/^[A-Za-z0-9_./-]+(?: [A-Za-z0-9_./-]+)*$/, "Expected a simple literal command"),
}).strict();
export type PermissionRule = z.infer<typeof PermissionRuleSchema>;

/** `authorize`: the plugin allows a run agent's permission request for the human; `escalate`: it becomes a gate; `deny`: refused. */
export const PermissionPolicySchema = z.enum(["authorize", "escalate", "deny"]);
export type PermissionPolicy = z.infer<typeof PermissionPolicySchema>;
export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = "authorize";

/** `permissions` as loaded. `remote` is for the agents of a step with a `host`, and holds only what is written: `appliedPolicy` works out the rest. */
export const PlaybookPermissionsSchema = z.object({
  onRequest: PermissionPolicySchema,
  allow: z.array(PermissionRuleSchema).optional(),
  remote: z.object({ onRequest: PermissionPolicySchema.optional(), allow: z.array(PermissionRuleSchema).optional() }).optional(),
});
export type PlaybookPermissions = z.infer<typeof PlaybookPermissionsSchema>;

const NO_TEMPLATE = "must be a literal value: a template is not accepted here";

/** Another connected Paseo host an agent runs on (ADR 2026-12-28-step-host). */
export const StepHostSchema = z.object({
  /** The host's id, as `list_hosts` gives it. */
  serverId: z.string().regex(/^\S+$/, "must be a host id from list_hosts, without spaces").refine((value) => !value.includes("{{"), NO_TEMPLATE),
  /** The checkout the agent works in: an absolute path on that host (POSIX or Windows). */
  cwd: z.string().regex(/^(\/|[A-Za-z]:[\\/]|\\\\)/, "must be an absolute path on that host").refine((value) => !value.includes("{{"), NO_TEMPLATE),
}).strict();
export type StepHost = z.infer<typeof StepHostSchema>;

/** One provider/model an agent may run on. */
export const AgentTargetSchema = z.object({
  provider: z.string().optional(),
  model: z.string().optional(),
  mode: z.string().optional(),
  thinking: z.string().optional(),
  /** Where the agent runs; unset = the plugin's own daemon. */
  host: StepHostSchema.optional(),
});
export type AgentTarget = z.infer<typeof AgentTargetSchema>;

/** Project fallback shorthand or an explicit provider target with its own settings. */
export const ProviderFallbackSchema = z.union([z.string(), AgentTargetSchema.omit({ host: true }).extend({
  provider: z.string().regex(/^[^/\s]+$/),
  model: z.string().regex(/^\S+$/),
  mode: z.string().trim().min(1).optional(),
  thinking: z.string().trim().min(1).optional(),
}).strict()]);
export type ProviderFallback = z.infer<typeof ProviderFallbackSchema>;

export const AgentSettingsSchema = AgentTargetSchema.extend({
  /** Targets tried, in order, after this one when its provider is out of tokens (the rest of a multi-entry tier). */
  fallback: z.array(AgentTargetSchema).optional(),
  /** The `tiers` entry these settings were resolved from (run state only, for the usage log; never read from YAML here). */
  tier: z.string().optional(),
});
export type AgentSettings = z.infer<typeof AgentSettingsSchema>;

/**
 * When the plugin sends `/compact` to a run's manager, once it is idle with an empty inbox:
 * never; after it handled a wake-up (`on_step`: a step ended, a gate was decided, ...); after a
 * gate was decided; or after either, when its context holds more than `above_tokens`.
 */
export const ManagerCompactSchema = z.union([
  z.enum(["never", "on_step", "on_gate_decided"]),
  z.object({ above_tokens: z.number().int().positive() }).strict(),
]);
export type ManagerCompact = z.infer<typeof ManagerCompactSchema>;
/**
 * Whether a run has a Playbook Manager: `caller` (default) reuses the caller, `dedicated` (legacy `always_on`) is one agent that drives the run from start to end;
 * `none` has no manager agent: the plugin starts steps, applies reports, opens gates and stops the run on failure.
 */
export const ManagerModeSchema = z.enum(["caller", "dedicated", "always_on", "none"]);
export type ManagerMode = z.infer<typeof ManagerModeSchema>;
/** Used when neither the playbook nor `defaults/main.yaml` sets `manager.mode`. */
export const DEFAULT_MANAGER_MODE: ManagerMode = "caller";

/**
 * The watchdog for a reported step the manager has not acted on (`manager.nudge`): after `afterMs` of waiting, with the
 * manager idle, the plugin prompts it; again after twice as long, and so on, up to `maxIntervalMs` between prompts.
 */
export const ManagerNudgeSchema = z.object({ enabled: z.boolean(), afterMs: z.number().int().positive(), maxIntervalMs: z.number().int().positive() });
export type ManagerNudge = z.infer<typeof ManagerNudgeSchema>;
export const DEFAULT_MANAGER_NUDGE: ManagerNudge = { enabled: true, afterMs: 3 * 60_000, maxIntervalMs: 30 * 60_000 };

/** What the manager watchdog remembers about a run (see `server/manager-watch.ts`); survives a restart. */
export const ManagerWatchSchema = z.object({
  /** Per reported step: the report it counts from (the attempt's `endedAt`), the prompts sent since, when the last went out, and whether `step.waiting_manager_stuck` was emitted. */
  steps: z.record(z.string(), z.object({ reportedAt: z.string(), count: z.number().int().min(0), lastAt: z.string().nullable(), stuckEmitted: z.boolean() })).default({}),
  /** While the manager has a question or permission request open: since when, and whether `manager.question_pending` was emitted. */
  question: z.object({ since: z.string(), emitted: z.boolean() }).nullable().default(null),
  /** When the manager's successful session reload completed. Only newer tool failures can trigger a handoff. */
  sessionReloadAt: z.string().nullable().default(null),
});
export type ManagerWatch = z.infer<typeof ManagerWatchSchema>;

/**
 * The warden (`warden`; ADR 2026-11-18-warden): one periodic, deterministic pass over the active runs. OFF unless
 * `enabled: true`: with no block it does nothing at all (no timer, scan, event, notice or ProjectPlaybooksManager message).
 */
export const WARDEN_ACTIONS = ["report", "refresh_scripts", "none"] as const;
export const WardenActionSchema = z.enum(WARDEN_ACTIONS);
export type WardenAction = z.infer<typeof WardenActionSchema>;
export const WardenConfigSchema = z.object({
  enabled: z.boolean(),
  intervalMs: z.number().int().positive(),
  cooldownMs: z.number().int().positive(),
  checks: z.object({
    /** A run pinned to an older definition than origin/<base> (or read from the workspace checkout), for longer than `afterMs` (default 12h; the checkout case is not aged). `refresh_scripts`: only isolated runs. */
    staleDefinition: z.object({ action: WardenActionSchema, afterMs: z.number().int().positive().default(12 * 3_600_000) }).default({ action: "report", afterMs: 12 * 3_600_000 }),
    /** A manager that is gone or idle while its run has an open gate nobody else can decide. */
    managerBlocked: z.object({ action: WardenActionSchema }),
    /** A goto edge fired more than `above` times. */
    loops: z.object({ above: z.number().int().min(1), action: WardenActionSchema }),
    /** A running step slower than its baseline (the slow-step warning). */
    slow: z.object({ action: WardenActionSchema }),
    /** A gate open longer than `afterMs`. */
    gateOpen: z.object({ afterMs: z.number().int().positive(), action: WardenActionSchema }),
    /** An active run with no running, ready or queued step and no open gate for longer than `afterMs` (ADR 2026-11-23-warden-stalled-and-repeat-suppression). */
    stalled: z.object({ afterMs: z.number().int().positive().default(30 * 60_000), action: WardenActionSchema }).default({ afterMs: 30 * 60_000, action: "report" }),
    /** An active run held for quota (not paused by a human) for longer than `afterMs` (ADR 2026-11-23-warden-held-check). */
    held: z.object({ afterMs: z.number().int().positive().default(2 * 3_600_000), action: WardenActionSchema }).default({ afterMs: 2 * 3_600_000, action: "report" }),
  }),
});
export type WardenConfig = z.infer<typeof WardenConfigSchema>;
export const WARDEN_RUN_CHECKS = ["stale_definition", "manager_blocked", "loops", "slow", "gate_open", "stalled", "held"] as const;
/** The PR-level checks (ADR 2026-11-20-warden-pr-checks): over the project's open pull requests, each off unless configured. */
export const WARDEN_PR_CHECKS = ["pr_no_reviewer", "pr_conflicting", "pr_review_stale", "pr_required_checks", "pr_review_findings", "pr_unowned", "pr_draft_idle", "run_failed"] as const;
export const WARDEN_CHECKS = [...WARDEN_RUN_CHECKS, ...WARDEN_PR_CHECKS] as const;
export type WardenCheck = (typeof WARDEN_CHECKS)[number];
export const DEFAULT_WARDEN: WardenConfig = {
  enabled: false,
  intervalMs: 15 * 60_000,
  cooldownMs: 60 * 60_000,
  checks: {
    staleDefinition: { action: "report", afterMs: 12 * 3_600_000 },
    managerBlocked: { action: "report" },
    loops: { above: 5, action: "report" },
    slow: { action: "report" },
    gateOpen: { afterMs: 30 * 60_000, action: "report" },
    stalled: { afterMs: 30 * 60_000, action: "report" },
    held: { afterMs: 2 * 3_600_000, action: "report" },
  },
};

/**
 * `warden.pr_checks` (repo-wide, `defaults/main.yaml` only): the checks over open pull requests. A check is on only when its
 * block is set; everything provider-specific (logins, comment patterns, commands) comes from here, none is built in.
 */
export const WardenPrConfigSchema = z.object({
  /** The step of a run that fixes its PR (conflicts, review findings): named in proposals, and "running" means a fix is under way. */
  fixStep: z.string().nullable(),
  /** The automated reviewer: its login, a regex its receipt comment or review body matches, and what re-triggers it (text, used in proposals). */
  reviewBot: z.object({ author: z.string(), receipt: z.string(), retrigger: z.string().nullable() }).nullable(),
  noReviewer: z.object({ required: z.array(z.string()).min(1) }).nullable(),
  conflicting: z.object({}).nullable(),
  reviewStale: z.object({ afterMs: z.number().int().positive() }).nullable(),
  /**
   * `names`: checks (or workflows) that must have run on the head commit; `fromRuleset`: also the ones the base branch's ruleset
   * requires (`gh api repos/<repo>/rules/branches/<base>`); `workflows`: check name -> workflow, named in the proposal;
   * `dispatch`: a command template ({sha} {branch} {pr} {name} {workflow} {repo}) proposed when one is missing.
   */
  requiredChecks: z.object({ names: z.array(z.string()), fromRuleset: z.boolean(), workflows: z.record(z.string(), z.string()), dispatch: z.string().nullable() }).nullable(),
  /** `marker`: a machine-readable marker in the review bot's latest comment or review: `pattern` (a regex with one capture) and `truthy` (a regex the captured text matches when findings are open). Null: CHANGES_REQUESTED reviews. */
  reviewFindings: z.object({ marker: z.object({ pattern: z.string(), truthy: z.string() }).nullable() }).nullable(),
  unowned: z.object({}).nullable(),
  draftIdle: z.object({ afterMs: z.number().int().positive() }).nullable(),
  /** The repositories to scan (`gh pr list --repo`): listed `names`, plus, with `fromRuns`, the ones the project's runs have PR URLs of. Null: the project root's repository. */
  repos: z.object({ names: z.array(z.string()), fromRuns: z.boolean() }).nullable(),
  /** A run of one of these playbooks (id) that failed, or has a failed step, within `withinMs`. */
  failedRuns: z.object({ playbooks: z.array(z.string()).min(1), withinMs: z.number().int().positive() }).nullable(),
});
export type WardenPrConfig = z.infer<typeof WardenPrConfigSchema>;

/** What the warden remembers about a run (server/warden.ts): the findings it reported and still sees; survives a restart. */
export const WardenFindingSchema = z.object({
  check: z.enum(WARDEN_CHECKS),
  /** The step, gate, edge or PR (`#12`) the finding is about (null: the run). */
  subject: z.string().nullable(),
  /** A change of it makes a new finding (a new origin sha, a new step run). */
  signature: z.string(),
  detail: z.string(),
  since: z.string(),
  /** When it was last reported (event, summary); it is reported again after the cooldown while still true. */
  reportedAt: z.string(),
  /** The action taken when it was first reported (`refresh_scripts` runs once per finding). */
  acted: z.enum(["refresh_scripts"]).nullable().default(null),
  /** PR checks: the run that owns the PR (null: none), the PR, and the action the warden proposes (it never takes it itself). */
  runId: z.string().nullable().default(null),
  pr: z.object({ number: z.number(), url: z.string() }).nullable().default(null),
  proposed: z.string().nullable().default(null),
  /** The count or value (loop count, idle minutes) when it was last reported: it is reported again only once it has doubled. Null: not measured. */
  value: z.number().nullable().default(null),
  /** The run state when it was last reported: it is reported again when this changes (after the cooldown). Null: not tracked. */
  state: z.string().nullable().default(null),
});
export type WardenFinding = z.infer<typeof WardenFindingSchema>;
export const WardenStateSchema = z.object({ findings: z.record(z.string(), WardenFindingSchema).default({}) });
export type WardenState = z.infer<typeof WardenStateSchema>;

/** Used when neither the playbook nor `defaults/main.yaml` sets `manager.compact`. */
export const DEFAULT_MANAGER_COMPACT: ManagerCompact = { above_tokens: 150_000 };

/** How long a `provider/model` that ran out of tokens stays skipped (`providers.exhausted_for`). */
export const DEFAULT_EXHAUSTED_FOR_MS = 60 * 60 * 1000;

/** A `provider/model` that ran out of tokens, and when it was marked. A bare string (older run files) is marked at load time. */
export const ExhaustedEntrySchema = z.preprocess(
  (value) => (typeof value === "string" ? { target: value, at: new Date().toISOString() } : value),
  z.object({ target: z.string(), at: z.string() }),
);
export type ExhaustedEntry = z.infer<typeof ExhaustedEntrySchema>;

/** A button on a human gate. Its id is the outcome; where it leads comes from the step's `on`. */
export const GateChoiceSchema = z.object({
  id: z.string(),
  label: z.string(),
  /** Whether pressing it asks for a comment first (sent to the manager and, on a goto, to the target step). */
  comment: z.enum(["none", "optional", "required"]),
  /** Theme colour of the button; unset = primary for the first choice, neutral for the others. */
  color: z.enum(["primary", "neutral", "success", "warning", "danger"]).optional(),
});
export type GateChoice = z.infer<typeof GateChoiceSchema>;

/**
 * A choice of an `ask` gate: a button that goes to its own `target` with the comment as feedback,
 * or, with `outcome`, ends the asking step with that outcome (its `on` entry) without running it
 * again. `outputs` are templates over `gate.*`, `report.*` and `inputs.*`, merged over the
 * step's last report; `target` is then unused.
 */
/** Who decides a gate: a human (the default), the manager, or an agent with a readonly role. Both may escalate to a human. */
export const GateDeciderSchema = z.object({
  by: z.enum(["human", "manager", "role"]),
  /** With `by: role`: the role's id. */
  role: z.string().optional(),
  /** With `by: role`: its agent settings, merged as a step's (defaults, playbook, role). */
  agent: AgentSettingsSchema.optional(),
});
export type GateDecider = z.infer<typeof GateDeciderSchema>;

export const AskChoiceSchema = GateChoiceSchema.extend({
  target: z.string(),
  maxLoops: z.number().int().positive().optional(),
  outcome: z.string().optional(),
  outputs: z.record(z.string(), z.string()).optional(),
});
export type AskChoice = z.infer<typeof AskChoiceSchema>;

export const TransitionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("complete") }),
  /**
   * Ends the playbook the step is written in. `outcome` (one of the playbook's `outcomes`) is
   * what a sub-playbook block reports to its parent step's `on`; unset = the first outcome.
   */
  z.object({ kind: z.literal("end"), outcome: z.string().optional() }),
  z.object({ kind: z.literal("fail") }),
  /**
   * `decider`: who decides the loop-limit gate `maxLoops` opens (unset = a human).
   * `delayMs`: the target starts only this long after the outcome (unset = at once).
   */
  z.object({ kind: z.literal("goto"), target: z.string(), maxLoops: z.number().int().positive().optional(), decider: GateDeciderSchema.optional(), delayMs: z.number().int().positive().optional() }),
  /**
   * Opens a human gate asking for an answer, then goes back to `target` with the answer as feedback.
   * With `choices`, each button goes to its own target; `target` is then the first choice's.
   */
  z.object({
    kind: z.literal("ask"),
    ask: z.string(),
    target: z.string(),
    maxLoops: z.number().int().positive().optional(),
    choices: z.array(AskChoiceSchema).optional(),
    /** Who answers the ask, and the loop-limit gates of its choices (unset = a human). */
    decider: GateDeciderSchema.optional(),
  }),
]);
export type Transition = z.infer<typeof TransitionSchema>;

/** Where a step input takes its value from, after auto-matching. */
export const InputWiringSchema = z.object({
  /** Template rendered against `playbook.inputs` and `steps.<id>.outputs`. */
  source: z.string(),
  /** True when the source was found by name rather than written in the YAML. */
  auto: z.boolean(),
  /** Human label, e.g. "implement.pr_url" or "playbook.request". */
  label: z.string(),
  type: VarTypeSchema.optional(),
});
export type InputWiring = z.infer<typeof InputWiringSchema>;

export const RoleSchema = z.object({
  /** Profile-local files pinned with the definition. Older runs have no resources. */
  resources: z.array(z.object({
    kind: z.enum(["skill", "command"]),
    name: z.string().regex(/^[a-z][a-z0-9_-]*$/),
    folder: z.string(),
    description: z.string(),
    digest: z.string(),
  })).optional(),
  /** Effective skill names. Undefined leaves provider behavior unchanged. */
  allowedSkills: z.array(z.string()).optional(),
  id: z.string(),
  title: z.string(),
  readonly: z.boolean(),
  instructions: z.string(),
  agent: AgentSettingsSchema,
});
export type Role = z.infer<typeof RoleSchema>;


/**
 * A `when` condition of a step: the step runs only when the value `source` renders to (a run or
 * block input, after sub-playbook expansion) is one of `values`; otherwise it is skipped.
 */
export const WhenSchema = z.object({
  /** The input's name as written in the YAML, for messages. */
  input: z.string(),
  /** Template rendered against the run, e.g. "{{ playbook.inputs.env }}". */
  source: z.string(),
  values: z.array(z.string()),
  /** The step's own loop count (`when: { loop: ">=2" }`): it holds when any of these tests does. Then `source` and `values` are unused. */
  loop: z.array(z.object({ op: z.enum(["==", ">=", "<=", ">", "<"]), value: z.number().int().min(0) })).optional(),
  /** `{ empty: true }` / `{ empty: false }`: holds when the value is unset or "" (true) / set (false). Then `values` is unused. */
  empty: z.boolean().optional(),
});
export type When = z.infer<typeof WhenSchema>;

/** Events that wake a script step or a stage's admission check at once (`wake_on`): a rule matches a type and equal payload fields. */
/** Where a script (a script step, a stage's admit script, and their polls) runs: on the daemon (default) or in the run's workspace (ADR 2026-12-01-script-where). */
export const ScriptWhereSchema = z.enum(["daemon", "workspace"]);
export type ScriptWhere = z.infer<typeof ScriptWhereSchema>;

export const WakeOnSchema = z.array(z.object({ types: z.array(z.string()).min(1), filter: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) }));
export type WakeOn = z.infer<typeof WakeOnSchema>;

/**
 * What a dependency wait waits on (ADR 2026-12-01-dependency-wait): a pull request (`ref`: `67` or `owner/repo#67`) or another run
 * (`ref`: its id). The script reports them on each poll as `blocked_on: pr:<ref>` lines; `label` is not reported by scripts today.
 */
export const DependencyBlockerSchema = z.object({
  kind: z.enum(["pr", "run"]),
  ref: z.string().min(1),
  label: z.string().optional(),
});
export type DependencyBlocker = z.infer<typeof DependencyBlockerSchema>;

/** A script attempt in a dependency wait: since when, the blockers its last poll reported (at least one) and when that poll ended. */
export const DependencyWaitSchema = z.object({
  since: z.string(),
  checkedAt: z.string(),
  blockers: z.array(DependencyBlockerSchema).default([]),
});
export type DependencyWait = z.infer<typeof DependencyWaitSchema>;

export const StepRouteSchema = z.object({
  /** Provider ID or a template over declared step inputs. */
  provider: z.string().min(1),
  /** Model ID or a template over declared step inputs. */
  model: z.string().min(1),
  /** Thinking option ID or a template over declared step inputs. */
  thinking: z.string().min(1).optional(),
  /** Mode ID or a template over declared step inputs. */
  mode: z.string().min(1).optional(),
  /** Refuse to start when the selected target has no explicit mode. */
  require_mode: z.boolean().optional(),
  /** The host the agent runs on, over the one of the step's tier. */
  host: StepHostSchema.optional(),
}).strict();

export const StepSchema = z.object({
  paceOnHold: z.enum(["wait", "fallback"]).optional(),
  id: z.string(),
  /** Full name (details panel, graph). Unset = stepLabel(id). */
  title: z.string().optional(),
  /** Name in the Playbooks screen columns. Unset = the title. */
  shortTitle: z.string().optional(),
  /** For people only (step sheet, graph info, get_run): why and how the step exists. Never in an agent's prompt or brief. */
  description: z.string().optional(),
  kind: z.enum(["agent", "gate", "script", "handoff", "branch", "fanout"]),
  role: z.string().optional(),
  route: StepRouteSchema.optional(),
  gate: z.string().optional(),
  /** Script steps: the executable, relative to the workspace (`<playbooks folder>/scripts/<name>`). */
  script: z.string().optional(),
  /** Hand-off steps: the singleton playbook the step hands a job to. */
  handoff: z.string().optional(),
  /** Detached admission acknowledges only the queued job, never its future result. */
  handoffReceipt: z.boolean().optional(),
  /** Runs the step only when every condition holds; otherwise it is skipped. Unset = always. */
  when: z.array(WhenSchema).optional(),
  /**
   * Branch steps: ordered cases, the first whose conditions hold wins (a case without `when` is the
   * `else`, always last). The step completes at once with the winning case as its outcome.
   */
  branch: z.object({ cases: z.array(z.object({ name: z.string(), when: z.array(WhenSchema).optional(), end: z.object({ outcome: z.string().optional() }).optional() })) }).optional(),
  /** Fan-out steps: the playbook started once per item, and how (templates over `inputs.<name>`, `item`, `index`). */
  fanout: z
    .object({
      /** The playbook (qualified id) each item starts a run of, in its own new workspace. */
      playbook: z.string(),
      /** Renders to the list (JSON array); one run per element. */
      items: z.string(),
      /** The child's inputs, by name. */
      inputs: z.record(z.string(), z.string()),
      /** Per-item stable key: a child run is never started twice for one key. Unset = the item itself (scalars only). */
      key: z.string().optional(),
      /** Per-item title of the child's workspace. Unset = the child's default title. */
      workspaceName: z.string().optional(),
      /** At most this many child runs active at once. */
      maxActive: z.number().int().positive(),
      /** Limit all outstanding work, including pending children, from a declared input. */
      admission: z.object({ limitInput: z.string(), keysInput: z.string().optional(), manual: z.boolean() }).optional(),
      /** Cancel the still-active child runs when the parent run is canceled or fails, or the step is reset. */
      cancelChildren: z.boolean(),
      /** Create background workspaces for items and refill runs. */
      background: z.boolean().optional(),
      /** Work pool: the fan-out stays open and a refill pass adds items as children finish (ADR 2026-11-13-open-fanout-pool). Unset = a batch. */
      pool: z
        .object({
          /** The playbook (qualified id) a refill pass runs; its `itemsOutput` is a list of items like `items`. */
          playbook: z.string(),
          /** The pass playbook's inputs, by name (templates over `pool.*` and `inputs.<name>`). */
          inputs: z.record(z.string(), z.string()),
          /** The pass playbook's output holding the list of items. */
          itemsOutput: z.string(),
          /** Check an empty starting list with a first pass. */
          initial: z.boolean().optional(),
          /** Which child endings trigger a pass: `completed` (successes only) or `ended` (also failed and canceled). */
          after: z.enum(["completed", "ended"]),
          /** At most this many passes. */
          maxRefills: z.number().int().positive(),
          /** A pass starts once the oldest unhandled child ending is this old (0 = at once). */
          debounceMs: z.number().int().min(0),
          /** The pool waits, open, instead of ending when a pass says items remain but are blocked (ADR 2026-11-18-pool-wait-accepts-items). Unset = it ends. */
          idle: z.object({ output: z.string(), pollMs: z.number().int().positive() }).optional(),
        })
        .optional(),
    })
    .optional(),
  /** On a batch of a singleton pipeline: the plugin settles its jobs from this output when the step completes. `effects`: per outcome, what happens to the job (an outcome not listed ends it). */
  settle: z.object({ output: z.string(), effects: z.record(z.string(), z.enum(["continue", "requeue"])).default({}) }).optional(),
  /** Script steps: rerun the script this often while it exits with SCRIPT_NOT_YET. Unset = run it once. */
  pollMs: z.number().int().positive().optional(),
  /** Script steps, Windows only: the program that runs the script (`script.interpreter`). Unset = chosen by extension. */
  interpreter: z.string().min(1).optional(),
  /** Script steps: events that run a check at once instead of waiting for the next poll (`poll` stays the safety net). */
  wakeOn: WakeOnSchema.optional(),
  /** Script steps (`script.wait: { kind: dependency }`): while the script says "not yet" the step is a dependency wait, not running work. */
  dependencyWait: z.boolean().optional(),
  /** Script steps (`script.where`): where the script and its polls run. Unset = `daemon` (ADR 2026-12-01-script-where). */
  where: ScriptWhereSchema.optional(),
  needs: z.array(z.string()),
  prompt: z.string(),
  inputs: z.record(z.string(), InputWiringSchema),
  outputs: z.record(z.string(), VarDefSchema),
  outcomes: z.array(z.string()),
  retries: z.number().int().min(0),
  timeoutMs: z.number().int().positive().optional(),
  /**
   * A templated `timeout` ("{{ inputs.release_timeout }}"), rendered with the step's inputs when
   * an attempt starts. `timeoutMs` is then the fallback (the defaults' timeout) for an empty value.
   */
  timeout: z.string().optional(),
  /** Agent steps: remind the agent after this long without activity. 0 = never; unset = the plugin default. */
  silenceMs: z.number().int().min(0).optional(),
  /** Agent steps: archive the step's agents once it completes, and each attempt's once the next starts. Unset = true. */
  archiveAgents: z.boolean().optional(),
  reuseAgentOnReentry: z.boolean().optional(),
  /** Agent steps: `false` (`manage.auto_start: false`) keeps the step `ready` until the manager starts it with a brief. Unset = the plugin starts it. */
  autoStart: z.boolean().optional(),
  /** `true` (`manage.notify`): the step's normal completion wakes the manager. Unset = only failures, gates and judgment calls do. */
  notify: z.boolean().optional(),
  /** Agent steps: outcomes the plugin applies itself when the agent reports them (`role.completion.auto`). Unset = the manager applies every outcome. */
  autoComplete: z.array(z.string()).optional(),
  /** Resolved agent settings (step > role > playbook > defaults). Provider/model may stay unset. */
  agent: AgentSettingsSchema,
  on: z.record(z.string(), TransitionSchema),
  /** Gate steps: the choices offered, in order (empty = the default Approve / Reject). */
  choices: z.array(GateChoiceSchema).default([]),
  /** Gate steps: who decides the gate (unset = a human). */
  decider: GateDeciderSchema.optional(),
  /** Set on the steps of an after-task: the task's id. Unset = a step of the main graph. */
  afterTask: z.string().optional(),
});
export type Step = z.infer<typeof StepSchema>;

export const PlaybookOutputSchema = VarDefSchema.extend({
  source: z.string(),
  auto: z.boolean(),
  label: z.string(),
});

export const AfterTriggerSchema = z.enum(["auto", "manual"]);

/** A task run once the main graph has ended: it never changes the run's status. */
export const AfterTaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** auto: starts when the run completes or fails. manual: a human starts it from the panel, or asks an agent (start_after_task). */
  trigger: AfterTriggerSchema,
  /** auto only: also starts when the run is canceled. Default false (older run files). */
  onCanceled: z.boolean().default(false),
  /** Its steps in `Playbook.steps` (one for an agent or gate task, the expanded steps of a sub-playbook). */
  steps: z.array(z.string()),
});
export type AfterTask = z.infer<typeof AfterTaskSchema>;

/** A top-level step of a singleton: a waiting list of jobs, and one batch at a time. */
export const StageSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** Stages a job must have passed before it waits here. */
  needs: z.array(z.string()),
  /** fifo: one job per batch, oldest first; merge: every waiting job per batch. */
  mode: z.enum(["fifo", "merge"]),
  /** Failed batches a job may be retried here before it fails. */
  retries: z.number().int().min(0),
  /** `queue.max_requeues`: how often an outcome declared `requeue` may put one job back here before it fails. Unset = no cap. */
  maxRequeues: z.number().int().min(0).optional(),
  /** What the outcomes of the stage's `settle` steps do to a job: `continue` (it goes on in the batch) or `requeue` (back to this queue). An outcome not listed ends the job. */
  effects: z.record(z.string(), z.enum(["continue", "requeue"])).default({}),
  /** Its steps in `Playbook.steps` (one, or the expanded steps of its sub-playbook). */
  steps: z.array(z.string()),
  /**
   * `queue.admit`: a script the plugin runs on the waiting list (no batch, no agent) that says which waiting jobs may join.
   * Unset = every waiting job may join (ADR 2026-11-12-queue-admission-impl).
   */
  admit: z
    .object({
      /** The script, relative to the workspace root (`<folder>/scripts/<name>`). */
      script: z.string(),
      /** Safety-net interval between checks. */
      pollMs: z.number().int().positive(),
      /** Events that run a check at once; a job queued at this stage always does (not listed here). */
      wakeOn: WakeOnSchema.default([]),
      /** `queue.admit.where`: where the script runs. Unset = `daemon`. */
      where: ScriptWhereSchema.optional(),
    })
    .optional(),
});
export type Stage = z.infer<typeof StageSchema>;

/** `isolation:` of a playbook: `worktree` gives each run a private git worktree (see ADR 2026-11-09-isolation-worktree). */
export const IsolationSchema = z.object({
  mode: z.enum(["none", "worktree"]),
  /** Submodules to link into the worktree: none (agents init the ones they need), all, or these paths. */
  submodules: z.union([z.enum(["none", "all"]), z.array(z.string())]),
  /** Branch the worktree starts from (fresh origin copy); default: the project's default branch. */
  base: z.string().nullable(),
  /** false (default): a step whose branch deletes a submodule entry (gitlink, mode 160000) present in the base fails. */
  allowGitlinkRemoval: z.boolean().default(false),
});
export type Isolation = z.infer<typeof IsolationSchema>;
export const DEFAULT_ISOLATION: Isolation = { mode: "none", submodules: "none", base: null, allowGitlinkRemoval: false };

/** The private worktree of an isolated run, kept in run state. */
export const RunWorktreeSchema = z.object({
  path: z.string(),
  branch: z.string(),
  /** Git checkout that supplied the worktree when it differs from the agent's workspace. */
  sourceRepo: z.string().optional(),
  /** The ref it was created from (e.g. origin/main) and that ref's commit. */
  base: z.string(),
  baseSha: z.string(),
  /** Submodule paths linked as worktrees of the workspace's own submodule clones. */
  linked: z.array(z.string()).default([]),
  /** HEAD and status of the original workspace checkout at run start: the isolation guard compares to it. */
  workspaceSnapshot: z.string().nullable(),
  /** active: exists; removed: the plugin deleted it; kept: it stays on disk (the history says why). */
  state: z.enum(["active", "removed", "kept"]),
  /** violation: kept because the original checkout changed (ADR 2026-12-01-cleanup-violation-keeps-and-timer): checked again at every sweep. failed: kept only for the failure retention window (ADR 2026-11-17-worktree-auto-cleanup): removed once it passes or the disk is under pressure. */
  keptFor: z.enum(["failed", "violation"]).nullable().optional(),
});
export type RunWorktree = z.infer<typeof RunWorktreeSchema>;

/** The refreshed script copy of a run (ADR 2026-11-13-refresh-run-scripts). */
export const RunScriptsSchema = z.object({
  /** The commit of origin/<branch> the scripts were copied from. */
  sha: z.string(),
  /** The directory holding the copy: script paths (`<relDir>/scripts/<name>`) resolve inside it. */
  dir: z.string(),
  refreshedAt: z.string(),
  /** Where the copy was taken from: `origin` (the fetched origin/<branch>) or `workspace` (the checkout, when origin's playbook is invalid). Runs from before read as origin. */
  source: z.enum(["origin", "workspace"]).default("origin"),
});
export type RunScripts = z.infer<typeof RunScriptsSchema>;

/** Where an isolated run's playbook definition (and roles) came from: see ADR 2026-11-10-playbooks-from-fresh-main. */
export const RunDefinitionSchema = z.object({
  /** The project's origin, its shared checkout, or the daemon's global library. */
  source: z.enum(["origin", "workspace", "global"]),
  /** The ref and commit the definition was read at (origin only). */
  ref: z.string().nullable().default(null),
  sha: z.string().nullable().default(null),
  /** Why the workspace checkout was used instead (workspace only). */
  note: z.string().nullable().default(null),
  /** Set when the workspace checkout was used although origin was the intended source: "definition read from the workspace checkout because origin/<branch> is invalid: <reason>". Null on origin and on runs from before. */
  warning: z.string().nullable().default(null),
});
export type RunDefinition = z.infer<typeof RunDefinitionSchema>;

export const PlaybookSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  file: z.string(),
  inputs: z.record(z.string(), VarDefSchema),
  outputs: z.record(z.string(), PlaybookOutputSchema),
  concurrency: z.number().int().positive().optional(),
  /**
   * Set on a singleton playbook: one long-lived pipeline per project, in one shared workspace.
   * Its top-level steps are stages; its inputs, outputs and outcomes are each job's.
   */
  singleton: z
    .object({
      /** Branch its workspace branches off; unset = the project's default branch. */
      branch: z.string().optional(),
      /** Its stages, in file order (unset on runs from before pipelines). */
      stages: z.array(StageSchema).default([]),
    })
    .optional(),
  /**
   * How the playbook can end, as seen by a parent that uses it as a sub-playbook. The first is
   * a normal finish (all steps done, or a plain `end`); `{ end: <outcome> }` picks another.
   */
  outcomes: z.array(z.string()).default(["success"]),
  steps: z.array(StepSchema),
  roles: z.record(z.string(), RoleSchema),
  manager: AgentSettingsSchema,
  /** When the manager is compacted (`manager.compact`). Unset on runs from before it. */
  managerCompact: ManagerCompactSchema.default(DEFAULT_MANAGER_COMPACT),
  /** `manager.nudge`: the watchdog for reported steps the manager has not acted on. Unset on runs from before it (= the defaults). */
  managerNudge: ManagerNudgeSchema.default(DEFAULT_MANAGER_NUDGE),
  /** `warden`: the periodic checks. Unset on runs from before it (= off). */
  warden: WardenConfigSchema.default(DEFAULT_WARDEN),
  /** `quota_limit` (was `rate_limit`): the queue priority of the playbook's runs when rate limiting holds work (higher first) (costs come only from measured history). Unset on runs from before it (= 0). */
  paceOnHold: z.enum(["wait", "fallback"]).optional(),
  rateLimit: z.object({ priority: z.number() }).default({ priority: 0 }),
  /** `quota_limits` of the playbook's `defaults/main.yaml` (ADR 2026-11-23-quota-limits-in-defaults): the fields it sets; the run's effective limits are these over the user config over the built-in defaults. Unset on runs from before it (= nothing set). */
  quotaLimits: z
    .object({
      steps: z.number().nullable().optional(),
      playbooks: z.number().nullable().optional(),
      quota: z.object({ pacing: z.boolean().optional(), usablePercent: z.number().optional(), closedHours: z.object({ timezone: z.string().nullable(), slots: z.array(z.object({ days: z.array(z.number()), fromMin: z.number(), toMin: z.number() })) }).nullable().optional(), refreshMs: z.number().optional(), maxAgeMs: z.number().optional(), gateReleaseMs: z.number().nullable().optional() }).optional(),
    })
    .default({}),
  /** `manager.mode`: `none` = no manager agent, the plugin drives the run. Unset on runs from before it (= always_on). */
  startAfter: StartAfterSchema.optional(),
  /** Project-scoped claim shared by new-workspace launchers. */
  startClaim: z.object({ group: z.string(), input: z.string() }).optional(),
  managerMode: ManagerModeSchema.default("always_on"),
  /** How long an exhausted `provider/model` is skipped before it is tried again (`providers.exhausted_for`), in ms. */
  exhaustedForMs: z.number().default(DEFAULT_EXHAUSTED_FOR_MS),
  /** What a step does when every provider of its role is out of tokens (`providers.on_exhausted`). */
  onExhausted: z.enum(["fail", "wait"]).default("fail"),
  /** How long a step waits at most for a provider to recover (`providers.max_wait`), in ms; null = no limit. */
  maxWaitMs: z.number().nullable().default(null),
  /** `provider/model` targets every step agent falls back to, after its own chain (`providers.fallback`). */
  fallback: z.array(ProviderFallbackSchema).default([]),
  /** Whether a target whose provider's usage is at the threshold is skipped before it is used (`providers.usage.check`). */
  usageCheck: z.boolean().default(true),
  /** The percentage of a usage window at which a target is skipped (`providers.usage.threshold`). */
  usageThreshold: z.number().default(100),
  /** What the plugin does with a tool permission request of an agent of the run (`permissions.on_request`). */
  permissions: PlaybookPermissionsSchema.default({ onRequest: "authorize" }),
  /** Whether the plugin archives the workspace it created for a run once the run ends; `title` is the template of its title (`workspace.title`), null for the default. */
  workspace: z
    .object({ archive: z.enum(["never", "on_end"]), keepFailed: z.boolean(), archiveWithRun: z.boolean().default(false), archiveAfterMs: z.number().nullable().default(null), title: z.string().nullable().default(null), base: z.string().optional(), metadata: z.record(z.string(), z.json()).default({}) })
    .default({ archive: "never", keepFailed: true, archiveWithRun: false, archiveAfterMs: null, title: null, metadata: {} }),
  /** `auto_archive`: the plugin archives a finished run (and its idle manager) `afterMs` after it ended. Off unless `enabled`. Unset on runs from before it (= off). */
  autoArchive: z
    .object({ enabled: z.boolean(), afterMs: z.number().int().positive(), keepFailedWorkspaceMs: z.number().int().positive().default(24 * 3_600_000) })
    .default({ enabled: false, afterMs: 30 * 60_000, keepFailedWorkspaceMs: 24 * 3_600_000 }),
  /**
   * Where the run's agents work: the workspace checkout (`none`), or a private git worktree the
   * plugin creates for the run (`worktree`). Unset on runs from before isolation.
   */
  isolation: IsolationSchema.default(DEFAULT_ISOLATION),
  /**
   * Instructions added to the manager's protocol: `defaults/manager.md` (playbook null), then
   * this playbook's and each sub-playbook's `manager.prompt`, non-empty ones only, each once.
   * Unset on runs from before manager instructions.
   */
  managerInstructions: z.array(z.object({ playbook: z.string().nullable(), text: z.string() })).default([]),
  /**
   * `agent_rules`: house rules for every agent of the run, from `defaults/main.yaml`, then this
   * playbook's and its sub-playbooks', each once. Rendered into prompts when an agent starts.
   * Unset on runs from before agent rules.
   */
  agentRules: z.array(z.string()).default([]),
  /** `manager_recovery`: null = not set here, so the user config (`manager_recovery` of config.yaml) and then the defaults (retry on, no fallback) apply. */
  managerRecovery: z.object({ retry: z.boolean().nullable().default(null), fallback: z.object({ provider: z.string(), model: z.string() }).nullable().default(null) }).default({ retry: null, fallback: null }),
  /** `slow_warning`: how the slow-step warning is computed (ADR 2026-11-12-slow-step-warning). */
  slowWarning: z.object({ runs: z.number().int().min(3), factor: z.number().gt(1) }).default({ runs: 10, factor: 2 }),
  /**
   * Sub-playbooks expanded into this one, by id prefix ("pr", or "release.deploy" when
   * nested): their steps are named "<prefix>.<step>". Used to draw a frame around them.
   */
  blocks: z
    .record(
      z.string(),
      z.object({
        title: z.string(),
        playbook: z.string(),
        concurrency: z.number().int().positive().optional(),
        /** The sub-playbook's outcomes (first = a normal finish). Unset on runs from before block outcomes. */
        outcomes: z.array(z.string()).optional(),
        /** The playbook step's `on`: where each other outcome of the block leads (complete, end or fail). */
        on: z.record(z.string(), TransitionSchema).optional(),
      }),
    )
    .default({}),
  /**
   * `groups`: presentation only (ADR 2026-12-02-step-groups). Neighbouring main steps the Playbooks screen can fold into one
   * column. `steps` are run step ids in file order (a `playbook:` step stands for all the steps it expanded into).
   * Nothing in scheduling reads them. Unset on runs from before groups.
   */
  groups: z.array(z.object({ id: z.string(), title: z.string(), steps: z.array(z.string()) })).default([]),
  /** After-tasks, in file order. Their steps are in `steps`, marked with `afterTask`. */
  after: z.array(AfterTaskSchema).default([]),
});
export type Playbook = z.infer<typeof PlaybookSchema>;

/** One playbook file as seen by the panel and `list_playbooks`: valid or with errors. */
export const ProfileInfoSchema = z.object({
  /** The folder name in `profiles/`, or `default` for the main repository (listed first in a project's offer). */
  id: z.string(),
  /** Turned on in the user config: its playbooks are in the catalog. `default` is on unless the project turned it off. */
  active: z.boolean(),
  /** Playbook files in the profile's folder. */
  playbooks: z.number(),
  errors: z.array(z.string()).default([]),
});
export type ProfileInfo = z.infer<typeof ProfileInfoSchema>;

export const PlaybookEntrySchema = z.object({
  /** `deploy` in the default repository, `louis:deploy` in the profile `louis`. */
  id: z.string(),
  /** The repository it comes from: `default` or a profile id. */
  repo: z.string().default("default"),
  file: z.string(),
  title: z.string(),
  /** `hidden: true` in the YAML: listed in the panel's collapsed "Hidden playbooks" section (still startable, still usable as a sub-playbook). */
  hidden: z.boolean().default(false),
  errors: z.array(z.string()),
  playbook: PlaybookSchema.nullable(),
});
export type PlaybookEntry = z.infer<typeof PlaybookEntrySchema>;

// ---------------------------------------------------------------- run state

export const StepStatusSchema = z.enum([
  "pending",
  "ready",
  "running",
  "reported",
  "completed",
  "failed",
  "waiting",
  /** Ready, but its sub-playbook's `concurrency` slots are all held by other runs. */
  "queued",
  /** Not run: an `end` inside its sub-playbook block ended the block first. Counts as done. */
  "skipped",
]);
export type StepStatus = z.infer<typeof StepStatusSchema>;

/** Completed, or skipped by an `end` in its block: either way it no longer blocks what needs it. */
export function isStepDone(status: StepStatus): boolean {
  return status === "completed" || status === "skipped";
}

export const TurnEndSchema = z.enum(["completed", "failed", "canceled", "lost", "timeout"]);

export const ReportSchema = z.object({
  outcome: z.string(),
  summary: z.string(),
  outputs: z.record(z.string(), VarValueSchema),
});
export type Report = z.infer<typeof ReportSchema>;

/**
 * What an agent spent, summed over the turns it ended (the change in `lastUsage` since the previous turn, which is cumulative). `contextPeak`
 * is the largest context window seen at a turn end, not a sum. Absent on runs from before.
 */
export const UsageSchema = z.object({
  turns: z.number().int().min(0).default(0),
  inputTokens: z.number().min(0).default(0),
  cachedInputTokens: z.number().min(0).default(0),
  outputTokens: z.number().min(0).default(0),
  contextPeak: z.number().min(0).default(0),
});
export type Usage = z.infer<typeof UsageSchema>;

/** What the daemon reports as an agent's `lastUsage`: cumulative for the session (the token counts, on some providers). */
export interface UsageReading {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  contextWindowUsedTokens?: number;
}

/**
 * What an agent spent since its previous reading. The readings are cumulative, so each counter is the
 * difference; a counter that went down (the session was restarted or compacted) starts over from its
 * new value. Without a previous reading the whole reading counts. The context size is a gauge, kept as is.
 */
export function usageDelta(previous: UsageReading | null | undefined, reading: UsageReading): UsageReading {
  const step = (now: number | undefined, before: number | undefined): number => {
    const value = now ?? 0;
    const base = before ?? 0;
    return value >= base ? value - base : value;
  };
  return {
    inputTokens: step(reading.inputTokens, previous?.inputTokens),
    cachedInputTokens: step(reading.cachedInputTokens, previous?.cachedInputTokens),
    outputTokens: step(reading.outputTokens, previous?.outputTokens),
    contextWindowUsedTokens: reading.contextWindowUsedTokens ?? 0,
  };
}

/** Adds one turn's usage (a `usageDelta`, not the raw cumulative reading) to a running total. */
export function addUsage(
  total: Usage | null | undefined,
  reading: UsageReading,
): Usage {
  const base = total ?? UsageSchema.parse({});
  return {
    turns: base.turns + 1,
    inputTokens: base.inputTokens + (reading.inputTokens ?? 0),
    cachedInputTokens: base.cachedInputTokens + (reading.cachedInputTokens ?? 0),
    outputTokens: base.outputTokens + (reading.outputTokens ?? 0),
    contextPeak: Math.max(base.contextPeak, reading.contextWindowUsedTokens ?? 0),
  };
}

/** One agent of an attempt: its id, the `provider/model` it ran on, when it started and why it got that target. */
export const AttemptAgentSchema = z.object({
  agentId: z.string(),
  target: z.string(),
  at: z.string(),
  why: z.enum(["chain", "model", "failover", "resumed", "pace_fallback", "reentry"]),
});

/** Structured script progress, separate from the step's completion report. */
export const ScriptProgressSchema = z.object({
  done: z.number().min(0),
  total: z.number().positive(),
  label: z.string().optional(),
});
export type ScriptProgress = z.infer<typeof ScriptProgressSchema>;

export const ReviewReceiptSchema = z.strictObject({
  decision: z.string().regex(/^\S+$/),
  revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  reviewer: z.string().regex(/^\S+$/),
  attempt: z.number().int().positive(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});
export const RejectionSchema = z.strictObject({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  at: z.iso.datetime({ precision: 3 }),
  reason: z.string(),
});

/** Whether the branch a remote step says it pushed is on the `origin` of the run's checkout; `unverified`: it could not be checked, for the reason in `detail`. */
export const BranchCheckSchema = z.object({
  result: z.enum(["found", "missing", "unverified"]),
  detail: z.string().optional(),
  /** `found`: the commit the branch was at. */
  commit: z.string().optional(),
  at: z.string(),
});
export type BranchCheck = z.infer<typeof BranchCheckSchema>;

/** A prompt for an agent on another host that this host may not have yet, with the mark that ends it. */
const OwedPromptSchema = z.object({ mark: z.string(), text: z.string() });

export const AttemptSchema = z.object({
  /** Bound at review start, consumed at implementation start. Neither is authority on its own. */
  reviewReceipt: ReviewReceiptSchema.optional(),
  /** Survives report replacement, goto, re-entry and restart with the original attempt. */
  rejection: RejectionSchema.optional(),
  n: z.number().int().positive(),
  /** The step's loop counter when the attempt started. Older attempts have no recorded pass. */
  loop: z.number().int().nonnegative().optional(),
  agentId: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  brief: z.string(),
  inputs: z.record(z.string(), z.object({ value: z.string(), source: z.string() })),
  report: ReportSchema.nullable(),
  /** Accepted outputs, including overrides supplied by the manager or a gate. */
  savedOutputs: z.record(z.string(), VarValueSchema).optional(),
  /** Reports from a reused session must identify the attempt that requested them. */
  reportToken: z.string().optional(),
  /** Workspace and launch configuration of the session eligible for re-entry. */
  reentryContext: z.string().optional(),
  /** The connected host the attempt's agents run on; unset on the plugin's own daemon. */
  host: StepHostSchema.optional(),
  /** On another host: the branch the agent says it pushed, null when it changed nothing. Its own word: see `branchCheck`. */
  branch: z.string().nullable().optional(),
  branchCheck: BranchCheckSchema.optional(),
  /** On another host: how many prompts the plugin saved for this attempt, and the last one until that host has it (ADR 2026-12-29-owed-prompts). */
  prompts: z.number().int().optional(),
  owed: OwedPromptSchema.optional(),
  /** Last assistant text when the agent ended without reporting. */
  lastMessage: z.string().nullable(),
  outcome: z.string().nullable(),
  turnEnd: TurnEndSchema.nullable(),
  /** Git state captured before a readonly step, compared at the end. */
  readonlySnapshot: z.string().nullable(),
  /** Set when the attempt failed because the guard could not read the checkout (`infra_unreadable_checkout`): an infrastructure error, not a violation. It does not use one of the step's retries (at most 3 per step do not). */
  infraFailure: z.enum(["infra_unreadable_checkout"]).nullable().default(null),
  /** A readonly role whose starting snapshot could not be read even after the retries: the readonly guard is not armed for this attempt. */
  guardUnarmed: z.boolean().default(false),
  /** True once the plugin asked the agent to report after a turn ended without a report. */
  reminded: z.boolean().default(false),
  /** True once the plugin asked a silent (or nearly timed-out) running agent to report or say what it waits for. */
  silenceReminded: z.boolean().default(false),
  /** When nudge_step reopened the attempt after it ended; its timeout and silence count from here. */
  reopenedAt: z.string().nullable().default(null),
  /** The timeout of this attempt (a templated `timeout` resolved at its start); null = the step's `timeoutMs`. */
  timeoutMs: z.number().int().positive().nullable().default(null),
  /** Script steps: how many times the script has run in this attempt. */
  checks: z.number().int().min(0).default(0),
  /** Script steps: when the next check runs, while the script says "not yet". */
  nextCheckAt: z.string().nullable().default(null),
  /** Script steps: the last valid progress report in this attempt, retained after completion. */
  progress: ScriptProgressSchema.nullable().default(null),
  /** Script steps with `script.wait`: set while the last check said "not yet" (the blockers it reported); null otherwise. */
  dependencyWait: DependencyWaitSchema.nullable().default(null),
  /** Script steps with `script.wait`: ms this attempt spent in dependency waits that are over (the open one is `dependencyWait.since` to now). Timers and durations leave it out. */
  waitedMs: z.number().min(0).default(0),
  /** Hand-off steps: the job this attempt handed off, and the singleton run that holds it. */
  job: z.object({ runId: z.string(), jobId: z.string() }).nullable().default(null),
  /** Hand-off steps: the job passed every stage, so a failure here is never retried (its work shipped). */
  noRetry: z.boolean().default(false),
  /** Agent steps: the tier the attempt's agent was resolved from (of the origin when it moved to a fallback or the manager's model); null without a tier and on attempts from before it. */
  tier: z.string().nullable().default(null),
  /** Why this attempt exists, when it follows another: `recheck` (a goto with a delay), `feedback` (a goto), `interrupted` (a retry after the previous attempt failed, timed out or was lost); null for a first attempt. */
  retry: z.enum(["recheck", "feedback", "interrupted"]).nullable().default(null),
  /** Agent steps: the `provider/model` the attempt's agent runs on, and the prompt it was started with (to restart it on the next target). */
  target: z.string().default(""),
  prompt: z.string().default(""),
  /** Agent steps with `providers.on_exhausted: wait`: set while every provider of the role is out of tokens; the attempt restarts at `until`. */
  waiting: z.object({ since: z.string(), until: z.string() }).nullable().default(null),
  /**
   * Agent steps: every agent the attempt ran on, oldest first, and why it got that target: `chain` (the
   * role's first available target), `model` (the manager's `model` on start_step, nudge_step or
   * restart_run), `failover` (the previous one ran out of tokens) or `resumed` (after waiting for tokens).
   * Empty on attempts from before it.
   */
  agents: z.array(AttemptAgentSchema).default([]),
  /** What the attempt's agent spent; null before its first turn ended, and on script and hand-off attempts. */
  usage: UsageSchema.nullable().optional(),
});
export type Attempt = z.infer<typeof AttemptSchema>;
export type AttemptAgent = z.infer<typeof AttemptAgentSchema>;

/** How a fan-out child ended, as the join reports it. */
export const FanoutOutcomeSchema = z.enum(["completed", "failed", "canceled", "not_started"]);
export type FanoutOutcome = z.infer<typeof FanoutOutcomeSchema>;

/** An earlier run of a fan-out item that a later one replaced (or that was reopened): how it ended and why. */
export const FanoutPreviousSchema = z.object({
  runId: z.string(),
  /** How that run stood when it was replaced. */
  status: z.enum(["completed", "failed", "canceled", "not_started"]),
  reason: z.string().nullable().default(null),
  endedAt: z.string().nullable().default(null),
  /** When the replacement was linked. */
  replacedAt: z.string(),
  /** Who linked it: an agent id, or null (the plugin: a restart of the same run). */
  by: z.string().nullable().default(null),
});
export type FanoutPrevious = z.infer<typeof FanoutPreviousSchema>;

/** One item of a fan-out: its stable key, the child run started for it and where that stands. */
export const FanoutChildSchema = z.object({
  key: z.string(),
  index: z.number().int().min(0),
  /** The item as JSON text. */
  item: z.string(),
  /** Rendered inputs of the child run (set once the child is about to start). */
  inputs: z.record(z.string(), VarValueSchema).default({}),
  workspaceName: z.string().default(""),
  /**
   * pending: not started (waits for a free slot); starting: its workspace and manager are being created, the run does not exist yet;
   * running: its run is active; completed, failed, canceled: its run ended so; not_started: it could not be started (see `error`).
   */
  status: z.enum(["pending", "starting", "running", "completed", "failed", "canceled", "not_started"]),
  runId: z.string().nullable().default(null),
  workspaceId: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  startedAt: z.string().nullable().default(null),
  endedAt: z.string().nullable().default(null),
  /** The child run's outputs, once it completed. */
  outputs: z.record(z.string(), VarValueSchema).default({}),
  /** Earlier runs of this item that were replaced (oldest first); `runId` is the current one. The item ends when the last of the chain ends. */
  previous: z.array(FanoutPreviousSchema).default([]),
});
export type FanoutChild = z.infer<typeof FanoutChildSchema>;

/** One refill pass of a work pool: a run of the pool's playbook that lists items, given the keys of the items finished so far. */
export const PoolPassSchema = z.object({
  n: z.number().int().positive(),
  /** The pass run's id (chosen before it is created). */
  runId: z.string().nullable().default(null),
  workspaceId: z.string().nullable().default(null),
  /** starting: its run is being created; running; completed: its items were applied; failed / canceled: it gave no usable list; lost: its start was cut by a daemon restart (it is run again). */
  status: z.enum(["starting", "running", "completed", "failed", "canceled", "lost"]),
  startedAt: z.string(),
  endedAt: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  /** Keys of the items done when the pass started: what it was given as `pool.done` and `pool.failed`. */
  keys: z.array(z.string()).default([]),
  /** Keys of the children this pass added. */
  added: z.array(z.string()).default([]),
  /** Items of the pass's list that were already in the fan-out (ignored). */
  skipped: z.number().int().default(0),
  /** What the pass decided: its items output as it gave it (cut short). */
  output: z.string().nullable().default(null),
  /** Pools with `idle`: the pass said items remain but are blocked, so the pool waits instead of ending. */
  waiting: z.boolean().default(false),
  /** Whether the pass counts against `max_refills`: false for a re-plan of a waiting pool (poll or added item), which would starve the pool. */
  counted: z.boolean().default(true),
});
export type PoolPass = z.infer<typeof PoolPassSchema>;

export const MAX_POOL_PASSES = 50;

export const PoolStateSchema = z.object({
  /** Passes started (not counting lost ones): what `max_refills` bounds. */
  refills: z.number().int().min(0).default(0),
  lastRefillAt: z.string().nullable().default(null),
  /** Children added by passes. */
  added: z.number().int().min(0).default(0),
  /** Keys of ending children already accounted for by a completed pass. */
  handled: z.array(z.string()).default([]),
  /** A waiting pool: when an item was added (the oldest one not yet re-planned), asking for a re-plan. Cleared when a pass begins. */
  wakeAt: z.string().nullable().default(null),
  /** open: refilling as children end; stopped: a pass failed or `max_refills` was reached, no more passes (running children go on). */
  status: z.enum(["open", "stopped"]).default("open"),
  stopReason: z.string().nullable().default(null),
  /** The latest passes (oldest first, the last MAX_POOL_PASSES kept). */
  passes: z.array(PoolPassSchema).default([]),
});
export type PoolState = z.infer<typeof PoolStateSchema>;

export const FanoutStateSchema = z.object({
  /** The attempt these children belong to. */
  attempt: z.number().int().positive(),
  /** The step's loop count (the pass of the parent's loop) when it started. */
  loop: z.number().int().min(0).default(0),
  startedAt: z.string().default(""),
  children: z.array(FanoutChildSchema),
  /** Resolved once for this attempt. Older fan-outs only cap active children. */
  admissionLimit: z.number().int().positive().max(50).optional(),
  /** Fixed scope for a bounded batch. No more passes when every key has a child. */
  admissionKeys: z.array(z.string()).optional(),
  /** Work pool steps: the refill passes' state. Null for a batch. */
  pool: PoolStateSchema.nullable().default(null),
});
export type FanoutState = z.infer<typeof FanoutStateSchema>;

export const MAX_FANOUT_PAST = 20;

export const RunStepSchema = z.object({
  status: StepStatusSchema,
  attempts: z.array(AttemptSchema),
  /** Resolved outputs of the latest completed attempt. */
  outputs: z.record(z.string(), VarValueSchema),
  summary: z.string().nullable(),
  /** Feedback injected into the next attempt after a goto. */
  feedback: z.string().nullable(),
  /** How many times a goto has sent the run back through this step (0 on its first pass). Runs from before it start at 0. */
  loop: z.number().int().min(0).default(0),
  completedSeq: z.number().int().nullable(),
  /** Branch steps: the case that won (also the step's outcome); null before it ran. */
  branch: z.string().nullable().default(null),
  /** Fan-out steps: the child runs of the current attempt (null before it started). */
  fanout: FanoutStateSchema.nullable().default(null),
  /** Fan-out steps: the children of earlier passes and attempts, oldest first (the last MAX_FANOUT_PAST kept). */
  fanoutPast: z.array(FanoutStateSchema).default([]),
  /** A goto with `delay` sent the run back to this step: it becomes ready only at this time (ISO); null when it is not waiting for a delay. */
  waitUntil: z.string().nullable().default(null),
  /** Set by a goto that sends the run back to this step; the next attempt takes it as its `retry` and clears it. */
  nextRetry: z.enum(["recheck", "feedback"]).nullable().default(null),
  /** When the step started waiting for a free `concurrency` slot of its block (orders the queue). */
  queuedAt: z.string().nullable().default(null),
  /** The `model` restart_run gave for this step: its next attempt runs on it unless start_step passes its own. Null when none. */
  nextModel: z.object({ target: z.string(), thinking: z.string().optional(), mode: z.string().optional() }).nullable().default(null),
});
export type RunStep = z.infer<typeof RunStepSchema>;

/**
 * What a deferred gate waits for. `manual`: nothing is tracked, a human or the ProjectPlaybooksManager brings it back (an optional `remindAt` only
 * reminds). `date`: back at `at`. `run_ended`: back when another run `runId` is completed, failed or canceled.
 * `gate_decided`: back when gate `gateId` of run `runId` is decided. Only these are tracked by the plugin, from run state, never from chat.
 */
export const GateWaitConditionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("manual"), note: z.string().default("") }),
  z.object({ kind: z.literal("date"), at: z.string() }),
  z.object({ kind: z.literal("run_ended"), runId: z.string() }),
  z.object({ kind: z.literal("gate_decided"), runId: z.string(), gateId: z.string() }),
]);
export type GateWaitCondition = z.infer<typeof GateWaitConditionSchema>;

/** A gate a human reviewed and set aside. It stays open (decisions work unchanged); it only leaves the "needs review" count. */
export const GateDeferralSchema = z.object({
  /** Why it is not decided now: required. */
  reason: z.string(),
  condition: GateWaitConditionSchema,
  /** A reminder date (any condition): back to review at that time. Null: none. */
  remindAt: z.string().nullable().default(null),
  deferredAt: z.string(),
  deferredBy: z.string(),
  /** Set when it came back to review; null while deferred. */
  returnedAt: z.string().nullable().default(null),
  /** "human" (brought back by hand), "agent" (the ProjectPlaybooksManager), or what tracked it: "date", "reminder", "run_ended", "gate_decided". */
  returnedBy: z.string().nullable().default(null),
  returnNote: z.string().nullable().default(null),
});
export type GateDeferral = z.infer<typeof GateDeferralSchema>;

export const GateSchema = z.object({
  id: z.string(),
  kind: z.enum(["gate", "loop_limit", "ask", "admission", "permission", "manager_question"]),
  /** An `admission` gate: the stage it is about (its `stepId`) and the held job it asks about. Null on the other kinds. */
  jobId: z.string().nullable().default(null),
  stepId: z.string(),
  /** For loop_limit and ask gates: the step the goto leads to (an ask gate's first choice's). */
  gotoTarget: z.string().nullable(),
  /** For ask gates: the step outcome that opened it (null on gates opened before it existed). */
  outcome: z.string().nullable().default(null),
  /** "pending", or the chosen outcome (a choice id; "approved" / "rejected" for loop-limit gates). */
  status: z.string(),
  /** Full text (summary then details), as sent by chat. */
  message: z.string(),
  /** One sentence shown on the gate; empty on gates opened before it existed. */
  summary: z.string().default(""),
  /** Longer text, collapsed under the summary: the playbook's gate text, then the manager's details. */
  details: z.string().default(""),
  requestedAt: z.string(),
  comment: z.string().nullable(),
  decidedBy: z.string().nullable(),
  /** panel and chat: a human (chat = relayed by the manager); manager and role: a decider of the gate. */
  decidedVia: z.enum(["panel", "chat", "manager", "role"]).nullable(),
  /** Who may decide it besides a human in the panel; a human on gates opened before deciders. */
  decider: GateDeciderSchema.default({ by: "human" }),
  /** With a role decider: the agent deciding it, once started. */
  deciderAgentId: z.string().nullable().default(null),
  /** That agent runs on another host, since then. Absent on the plugin's own daemon. */
  remoteDecider: z.object({ host: StepHostSchema, since: z.string(), owed: OwedPromptSchema.optional() }).optional(),
  /** What the role decider's agent spent. */
  usage: UsageSchema.nullable().optional(),
  /** Set when the manager or role decider left the gate to a human: its reason. */
  escalated: z.string().nullable().default(null),
  /** When it was escalated. */
  escalatedAt: z.string().nullable().default(null),
  /** A `permission` gate: the agent whose tool permission request it holds, and that request. Null on the other kinds. */
  permission: z.object({ agentId: z.string(), requestId: z.string(), tool: z.string(), /** On another host: what the request asks for, since its host may use an id again. */ fingerprint: z.string().optional(), /** On another host: that host, which chose the ids. */ serverId: z.string().optional(), /** On another host: the step agent, which `agentId` is or works for. */ root: z.string().optional(),
    /** The gate shows only the start and the end of the request: it can be refused, not allowed. */ partial: z.boolean().optional(),
    /** The agent runs here, although the step agent it works for runs on another host. */ here: z.boolean().optional() }).nullable().optional(),
  /**
   * A `manager_question` gate (the Playbook Manager's open AskUserQuestion-style request; `permission` holds its agent and request):
   * the question, its options, and whether the panel can answer it (one single-choice question; several questions or a multi-select are answered in the manager's conversation).
   */
  question: z.object({ text: z.string(), options: z.array(z.object({ label: z.string(), description: z.string().default("") })).default([]), answerable: z.boolean().default(true) }).nullable().optional(),
  /** A run with no manager: the step agent the plugin asked to put this gate's question to the human in its own conversation. */
  chatAgentId: z.string().nullable().optional(),
  /** A `gate` step whose choice labels are templates: the labels rendered when the gate opened, by choice id. */
  choiceLabels: z.record(z.string(), z.string()).optional(),
  /** Set once the gate is closed and that conversation was told (its open question dismissed when the panel decided). */
  chatClosed: z.boolean().optional(),
  /** Deferred to Waiting (or back from it: `returnedAt`); null on a gate never deferred. */
  deferral: GateDeferralSchema.nullable().optional(),
  decidedAt: z.string().nullable(),
});
export type Gate = z.infer<typeof GateSchema>;

/** "boarding": runs from v0.30.0 only (removed); they are failed on load. */
export const RunStatusSchema = z.enum(["boarding", "running", "waiting_gate", "completed", "failed", "canceled"]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const AfterTaskStatusSchema = z.enum(["pending", "running", "completed", "failed", "canceled"]);
export type AfterTaskStatus = z.infer<typeof AfterTaskStatusSchema>;

export const RunAfterTaskSchema = z.object({
  status: AfterTaskStatusSchema,
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  /** Why it failed or was canceled. */
  detail: z.string().nullable(),
});
export type RunAfterTask = z.infer<typeof RunAfterTaskSchema>;

/** Work a hand-off step gave a singleton pipeline: its inputs, where it is, and once ended its outcome and outputs. */
export const JobSchema = z.object({
  id: z.string(),
  /** The handing-off run and step, and the attempt that handed it off. */
  fromRunId: z.string(),
  /** Snapshot at handoff. Absent for jobs written before provenance was recorded. */
  fromPlaybook: z.string().optional(),
  fromManagerAgentId: z.string().nullable().optional(),
  fromStepId: z.string(),
  attempt: z.number().int().positive(),
  /** A short label for the panel, e.g. the handing-off run's playbook title. */
  label: z.string(),
  inputs: z.record(z.string(), VarValueSchema),
  /** open: waiting or being handled; settled: has an outcome; failed: its run failed or was canceled; withdrawn: its hand-off was canceled. */
  status: z.enum(["open", "settled", "failed", "withdrawn"]),
  outcome: z.string().nullable(),
  summary: z.string().nullable(),
  outputs: z.record(z.string(), VarValueSchema),
  createdAt: z.string(),
  endedAt: z.string().nullable(),
  /** Pipelines: the stages it has passed. */
  passed: z.array(z.string()).default([]),
  /** Pipelines: the stages it waits at, and since when (orders the waiting list). */
  waiting: z
    .array(
      z.object({
        stage: z.string(),
        since: z.string(),
        /**
         * Admission (`queue.admit`): why the job may not join now, and when that was decided; `checkedAt` null = the
         * first check has not run yet. Null = it may join. Never set at a stage without `admit`.
         */
        held: z.object({ reason: z.string(), checkedAt: z.string().nullable() }).nullable().default(null),
        /** A human admitted it anyway: the script no longer holds it, and it leaves this list when it joins. */
        forced: z.boolean().default(false),
      }),
    )
    .default([]),
  /** Pipelines: the batches (runs) carrying it now, by stage. */
  batches: z.array(z.object({ stage: z.string(), runId: z.string(), since: z.string() })).default([]),
  /** Pipelines: failed batches it rode, by stage (capped by the stage's `retries`). */
  failedRides: z.record(z.string(), z.number().int()).default({}),
  /** The pipeline owns it: its run is never told of it and never withdraws it. Always true for a hand-off; false only on jobs of run files from before ADR 2026-11-12-handoff-gives-the-task-away. */
  detached: z.boolean().default(false),
  /**
   * Put back at its stage's queue by an outcome the playbook declares `requeue` (ADR 2026-11-12-requeue-outcome-effects): the outcome, the
   * reason and the blocker are the batch's own opaque strings. Cleared when a batch takes the job again.
   */
  requeued: z.object({ stage: z.string(), outcome: z.string(), reason: z.string(), blocker: z.string().nullable(), at: z.string() }).nullable().default(null),
  /** Pipelines: how many times an outcome requeued it, by stage (capped by the stage's `queue.max_requeues`). */
  requeues: z.record(z.string(), z.number().int()).default({}),
  /**
   * What the batch's manager did after the job ended with a non-first outcome while detached (nobody was told): a follow-up run
   * it started (`runId`) or an explicit "none needed" (`runId` null, with a `note`). Empty = the hand-off is still pending
   * (ADR 2026-11-12-pending-follow-ups).
   */
  followUps: z.array(z.object({ runId: z.string().nullable(), note: z.string().nullable(), by: z.string().nullable(), at: z.string() })).default([]),
  /**
   * Pipelines: every time `requeue_job` put the job back (ADR 2026-11-13-requeue-settled-jobs), with how it had ended, the caller's
   * reason and the follow-ups recorded before. Append-only; its length is the manual requeue count (not charged to `queue.max_requeues`).
   */
  reopens: z
    .array(z.object({ status: z.enum(["failed", "settled"]), outcome: z.string().nullable(), summary: z.string().nullable(), reason: z.string(), followUps: z.array(z.object({ runId: z.string().nullable(), note: z.string().nullable(), by: z.string().nullable(), at: z.string() })).default([]), at: z.string() }))
    .default([]),
});
export type Job = z.infer<typeof JobSchema>;

export const HistoryEventSchema = z.object({
  seq: z.number().int(),
  at: z.string(),
  type: z.string(),
  stepId: z.string().nullable(),
  detail: z.string(),
});

/** What a script step's checks print: the running check's live tail and the last ended checks (memory only; empty after a daemon restart). */
export const ScriptOutputSchema = z.object({
  /** A check is running now. */
  running: z.boolean(),
  /** When the running check started. */
  since: z.string().nullable(),
  /** The running check's latest output, bounded. */
  tail: z.string(),
  /** What started the running check (see `checks[].trigger`); null between checks. */
  trigger: z.string().nullable().optional(),
  /** Ended checks, oldest first, each with its own bounded tail. */
  checks: z.array(
    z.object({
      n: z.number().int(),
      startedAt: z.string(),
      endedAt: z.string(),
      /** "not_yet" (the script asked to be run again), or the reported outcome. */
      outcome: z.string(),
      exitCode: z.number().int().nullable(),
      tail: z.string(),
      /** What started the check: "first" run, the "poll" timer, or an event ("woken by job.settled"). Default "poll" for older readers. */
      trigger: z.string().default("poll"),
    }),
  ),
});
export type ScriptOutput = z.infer<typeof ScriptOutputSchema>;

/**
 * Why the plugin holds a run's new steps (rate limiting, ADR 2026-11-20-rate-limiting). Running steps are never
 * interrupted: the hold applies between steps and at admission, and the plugin lifts it by itself.
 */
export const RateHoldSchema = z.object({
  /**
   * `steps`: the step cap is full; `playbooks`: the run cap does not admit this run; `quota`: a provider's usage is at its usable
   * share, or unreadable; `headroom`: the quota headroom does not cover the estimated cost yet (ADR 2026-11-20-dynamic-rate-limits).
   */
  kind: z.enum(["steps", "playbooks", "quota", "headroom", "pace"]),
  /** One line for humans and agents ("waiting for quota data", "claude weekly at 41% above its allowance so far 36%"). */
  reason: z.string(),
  /** The provider whose quota holds the run (quota holds), else null. */
  provider: z.string().nullable().default(null),
  /** The usage window that holds it (`weekly`, `five_hour`), else null. */
  window: z.string().nullable().default(null),
  since: z.string(),
  /** When the plugin looks again or expects room (ISO); null when it waits for another run to end or a limit to rise. */
  retryAt: z.string().nullable().default(null),
  /** Headroom holds: the estimated cost of what waits to start (quota points of the window), the headroom now, and the run's place in the queue (1 = next). */
  estimatedCost: z.number().nullable().default(null),
  headroom: z.number().nullable().default(null),
  position: z.number().int().nullable().default(null),
  /** The run's priority when it was held (higher goes first). */
  priority: z.number().nullable().default(null),
});
export type RateHold = z.infer<typeof RateHoldSchema>;

/**
 * Whether a hold only waits for a provider's usage reading (ADR 2026-11-23-provider-usage-unavailable): a `quota` hold on a
 * provider with no window. That is a condition of the provider's reading, not of the run: its manager is never told of it, and a
 * switch between it and another quota hold of the same run does not start a new hold.
 */
export const isUnavailableHold = (hold: Pick<RateHold, "kind" | "provider" | "window">): boolean => hold.kind === "quota" && hold.provider !== null && hold.window === null;

/** A stage's admission check (`queue.admit`), live in memory: running or waiting, the last outcome and the last failure. */
export const AdmissionStatusSchema = z.object({
  /** A check is running now. */
  running: z.boolean(),
  /** When the running check started. */
  since: z.string().nullable(),
  /** What started the running check: "first", "poll", "event:<type>", "retry". */
  trigger: z.string().nullable(),
  /** The running check's latest output, bounded. */
  tail: z.string(),
  /** When the next check is due (poll timer or a wake-up waiting out the gap); null while one runs or nothing waits. */
  nextCheckAt: z.string().nullable(),
  /** Checks that ended since the plugin started tracking this stage. */
  checks: z.number().int(),
  lastCheckAt: z.string().nullable(),
  lastOutcome: z.enum(["ok", "not_yet", "failed"]).nullable(),
  /** The last check failed (exit, timeout, no result line): when, why and the end of its output. Cleared by the next check that ends well. */
  error: z.object({ at: z.string(), message: z.string(), tail: z.string() }).nullable(),
  /** The last good check's remarks (unknown job ids in its result). */
  warnings: z.array(z.string()),
});
export type AdmissionStatus = z.infer<typeof AdmissionStatusSchema>;

/** A review finding dismissed with a rationale: keyed by `pr` (normalised `owner/repo#N`) and `signature` (server/findings.ts). */
export const DismissedFindingSchema = z.object({
  pr: z.string(),
  signature: z.string(),
  file: z.string(),
  text: z.string(),
  severity: z.string(),
  category: z.string(),
  rationale: z.string(),
  by: z.string(),
  at: z.string(),
});
export type DismissedFinding = z.infer<typeof DismissedFindingSchema>;

/** One-way authority reduction on an existing, pinned run. Never a playbook default. */
export const PlanningOnlySchema = z.strictObject({
  runId: z.string().min(1),
  actor: z.string().min(1),
  at: z.string().datetime(),
  reason: z.string().trim().min(1).max(500),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  binding: z.string().regex(/^[0-9a-f]{64}$/),
  investigation: z.string().min(1),
  review: z.string().min(1),
  seq: z.number().int().positive(),
  held: z.string().min(1).nullable(),
});
export type PlanningOnly = z.infer<typeof PlanningOnlySchema>;

export const RunSchema = z.object({
  planningOnly: PlanningOnlySchema.optional(),
  /** `HOSTED_RUN_VERSION` as soon as the run has an agent on another host (ADR 2026-12-29-hosted-run-version). */
  version: z.union([z.literal(1), z.literal(2)]),
  id: z.string(),
  playbook: PlaybookSchema,
  workspaceId: z.string(),
  workspaceDir: z.string(),
  projectId: z.string(),
  branch: z.string().nullable(),
  managerAgentId: z.string(),
  /** Original caller binding. A replaced manager is a separate agent. */
  callerManagerId: z.string().optional(),
  /** Durable manager-only handoffs; no step or gate is restarted. */
  managerRecoveries: z.array(z.object({
    from: z.string(), to: z.string(), target: z.string(), thinking: z.string().nullable(),
    reason: z.string(), at: z.string(),
  })).default([]),
  /** Suppresses wake-ups while this manager is quota-blocked, including across daemon restarts. */
  managerQuotaBlockedId: z.string().nullable().default(null),
  /** Takeover brief persisted before sending, separately from the existing inbox. */
  managerRecoveryPrompt: z.string().nullable().default(null),
  /** What the manager's agent spent while this run was its active one. */
  managerUsage: UsageSchema.nullable().optional(),
  /** The tier the manager's agent was resolved from (null without one, and on runs from before it). */
  managerTier: z.string().nullable().default(null),
  /** Usage is recorded as per-turn deltas (v0.66.1+). Runs without it hold a cumulative-summed, inflated `managerUsage`, which analytics ignores. */
  usageDeltas: z.boolean().default(false),
  /** The plugin created this run's workspace (`newWorkspace`), so it may archive it. Never set for a pipeline's or a moved run's. */
  workspaceCreated: z.boolean().default(false),
  /** Once the run ended: `done` (workspace archived) or `skipped` (kept; the history says why). */
  workspaceArchive: z.enum(["done", "skipped"]).nullable().default(null),
  /** `provider/model` targets that ran out of tokens in this run: later agents skip them for the next target of their chain. */
  exhausted: z.array(ExhaustedEntrySchema).default([]),
  /** The same for the agents of other hosts, whose accounts are not this daemon's. Absent when there is none. */
  hostExhausted: z.array(z.object({ serverId: z.string(), target: z.string(), at: z.string() })).optional(),
  /** The run's private git worktree (`isolation: worktree`); null when it works in the workspace checkout. */
  worktree: RunWorktreeSchema.nullable().default(null),
  /** A copy of the run's `<relDir>/scripts/` tree from origin/<branch>, taken by `refresh_scripts`; script steps run it before the worktree's. Null until refreshed. */
  scripts: RunScriptsSchema.nullable().default(null),
  /** Where the playbook definition came from (isolated runs); null on other runs and runs from before. */
  definition: RunDefinitionSchema.nullable().default(null),
  /** A short name the Playbook Manager gave the run (e.g. "login-redirect-fix"): its tab label. */
  name: z.string().nullable().default(null),
  inputs: z.record(z.string(), VarValueSchema),
  outputs: z.record(z.string(), VarValueSchema).nullable(),
  status: RunStatusSchema,
  failure: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Set when the run is archived from the panel: hidden there, its state and agents kept. */
  archivedAt: z.string().nullable().default(null),
  /** Set when a human first opens the finished run from the Playbooks screen: done runs turn from green to grey. */
  seenAt: z.string().nullable().default(null),
  /** Set while the run is paused: no step starts and the manager is not woken until resume. */
  pausedAt: z.string().nullable().default(null),
  /** The agent whose provider stopped work, retained while an operator reviews the pause. */
  providerSafetyStop: z.object({ agentId: z.string(), stepId: z.string().nullable() }).nullable().default(null),
  /** Set while rate limiting holds the run's new steps (limits or quota pacing); null otherwise. */
  rateHold: RateHoldSchema.nullable().default(null),
  /** Ms the run spent in dependency waits that are over (see `runDependencyWait`); its duration leaves them out. Kept by the store (shared/wait.ts). */
  waitedMs: z.number().min(0).default(0),
  /** When the run's current dependency wait began; null while it is not waiting. */
  waitingSince: z.string().nullable().default(null),
  /** A warning about pacing, set while a provider the run uses reports no usage (so its work is not paced); null otherwise. */
  rateNote: z.string().nullable().default(null),
  /** The priority `start_playbook` gave this run, overriding the playbook's `quota_limit.priority`; null = the playbook's. */
  priority: z.number().nullable().default(null),
  /** A manual quota priority set from the Burn rate limiting tab or `set_run_priority`: wins over `priority` and the playbook's; null = none. */
  priorityOverride: z.number().nullable().default(null),
  /** Set (sticky) by `set_run_priority` with applyToChildren: the children this run starts later start with its `priorityOverride`. */
  inheritChildPriority: z.boolean().default(false),
  /** Set at start (`start_playbook` `quota: { exempt: true }`, inherited by child runs): the run is not subject to burn rate limiting (ADR 2026-11-23-quota-exempt-runs). */
  quotaExempt: z.boolean().default(false),
  /** Set (sticky) by `set_run_quota_exempt` with applyToChildren: later changes of `quotaExempt` and the children this run starts later follow it (ADR 2026-11-23-run-quota-exempt-toggle). */
  inheritChildExempt: z.boolean().default(false),
  /** Review findings an agent dismissed with a written reason (`dismiss_finding`, ADR 2026-11-23-dismiss-finding), per PR and finding signature. */
  dismissedFindings: z.array(DismissedFindingSchema).default([]),
  /** The manager watchdog's memory (nudges sent per reported step, the manager's open question). */
  managerWatch: ManagerWatchSchema.default({ steps: {}, question: null, sessionReloadAt: null }),
  /** The warden's findings for this run (empty unless `warden.enabled`). */
  warden: WardenStateSchema.default({ findings: {} }),
  steps: z.record(z.string(), RunStepSchema),
  /** Explicit exits of expanded playbooks in the current pass. */
  blockOutcomes: z.record(z.string(), z.string()).optional(),
  /** Times each goto edge fired, keyed "source->target", and extra loops granted at a loop-limit gate. */
  loops: z.record(z.string(), z.number().int()),
  loopAllowance: z.record(z.string(), z.number().int()),
  /** Cumulative times each goto edge fired; `loops` is reset when an outer goto re-enters the block holding the edge. */
  loopTotals: z.record(z.string(), z.number().int()).default({}),
  gates: z.array(GateSchema),
  /** A guarded cancellation committed before cleanup. Reconcile this even on inactive runs. */
  cancellationCleanup: z.strictObject({
    cancelAgents: z.array(z.string()),
    archiveAgents: z.array(z.string()),
    /** History positions at cancellation. A later restart supersedes that child's stop. */
    childSeq: z.record(z.string(), z.number().int()),
  }).optional(),
  /** Agents on other hosts that must stop working and have not confirmed it yet: asked again when the plugin starts. Absent when there is none. */
  remoteStops: z.array(z.object({ agentId: z.string(), host: StepHostSchema, archive: z.boolean(),
    /** When the stop was first asked for. */ since: z.string().optional(),
    /** The history says that the agent may still be running. */ left: z.boolean().optional() })).optional(),
  /** State of each after-task, by id. Runs created before after-tasks have none. */
  after: z.record(z.string(), RunAfterTaskSchema).default({}),
  inbox: z.array(z.string()),
  /** Ready agent steps the plugin must not start by itself (`start_playbook` with `autoStart: false`): the manager starts them. Dropped once started. */
  held: z.array(z.string()).default([]),
  /** Set on a run a fan-out step started: the parent run, its step and the item's key. */
  parent: z.object({ runId: z.string(), stepId: z.string(), key: z.string() }).nullable().default(null),
  /** A pipeline: every job handed to it. A batch: copies of the jobs it carries (its work). */
  jobs: z.array(JobSchema).default([]),
  /** Set on a batch: the pipeline run and the stage it runs for. */
  batch: z.object({ pipelineId: z.string(), playbook: z.string(), stage: z.string() }).nullable().default(null),
  history: z.array(HistoryEventSchema),
  seq: z.number().int(),
  /** The last event-log entry (`<run>.events.jsonl`) this snapshot includes; 0 before the run has a log (ADR 2026-11-12-event-core). */
  eventSeq: z.number().int().default(0),
});
export type Run = z.infer<typeof RunSchema>;

/** What the Playbooks screen needs of a step: its title, kind, dependencies and transitions, with no prompt, wiring or agent settings. */
export const StepSummarySchema = StepSchema.pick({
  id: true,
  title: true,
  shortTitle: true,
  description: true,
  kind: true,
  when: true,
  branch: true,
  needs: true,
  outcomes: true,
  on: true,
  choices: true,
  afterTask: true,
});
export type StepSummary = z.infer<typeof StepSummarySchema>;

/** The part of a playbook the Playbooks screen needs: its identity, stages, block titles and step summaries. */
export const PlaybookSummarySchema = PlaybookSchema.pick({ id: true, title: true, description: true, singleton: true, blocks: true, groups: true, slowWarning: true }).extend({
  /** A singleton's outcomes (the first is the normal finish): what tells a job whose hand-off is pending. */
  outcomes: z.array(z.string()).default([]),
  steps: z.array(StepSummarySchema),
});
export type PlaybookSummary = z.infer<typeof PlaybookSummarySchema>;

/** A fan-out child as the Playbooks screen draws a lane: its key, its run (null until created) and where it stands. */
export const FanoutChildSummarySchema = z.object({
  key: z.string(),
  runId: z.string().nullable(),
  status: FanoutChildSchema.shape.status,
  error: z.string().nullable().default(null),
  /** Earlier runs of the item, oldest first. */
  previous: z.array(FanoutPreviousSchema.pick({ runId: true, status: true, reason: true })).default([]),
});
/** A work pool's progress as the Playbooks screen draws it: counters, status and the latest refill passes. */
export const PoolSummarySchema = z.object({
  refills: z.number().int(),
  lastRefillAt: z.string().nullable(),
  added: z.number().int(),
  status: PoolStateSchema.shape.status,
  passes: z.array(PoolPassSchema.pick({ n: true, runId: true, status: true, startedAt: true, endedAt: true, error: true, output: true }).extend({ added: z.array(z.string()), keys: z.number().int() })),
});
export const FanoutPassSummarySchema = z.object({ loop: z.number().int(), children: z.array(FanoutChildSummarySchema) });
/** Earlier passes the summary carries per fan-out step. */
export const SUMMARY_FANOUT_PASSES = 5;

/** What the Runs view needs to show and change an active run's quota priority (see ADR 2026-11-23-run-priority-in-runs-view). */
export const RunPriorityViewSchema = z.object({
  /** The priority now, and the one the run would have without a manual override. */
  priority: z.number(),
  defaultPriority: z.number(),
  /** The manual override (null = none). */
  override: z.number().nullable(),
  /** The run has child runs (fan-out or pool), at any depth. */
  hasChildren: z.boolean(),
  /** The run passes its priority to the children it starts (`inheritChildPriority`). */
  inheritChildren: z.boolean(),
  /** The run is exempt from burn rate limiting (`quotaExempt`): the menu shows that state, with the way back. */
  exempt: z.boolean().default(false),
  /** The run passes a change of its exemption to its children (`inheritChildExempt`). */
  inheritChildExempt: z.boolean().default(false),
});
export type RunPriorityView = z.infer<typeof RunPriorityViewSchema>;

/**
 * A run as the Playbooks screen and the sidebar badge see it: the fields they draw rows, badges
 * and gate buttons from. No history, reports, outputs, attempts, inbox, step prompts or job
 * payloads: those make a run weigh megabytes. A whole run is `runs.list`.
 */
/** A run that only waits on other PRs or runs: since when and on what (the union of its waiting steps' blockers). */
export const RunDependencyWaitSchema = z.object({ since: z.string(), blockers: z.array(DependencyBlockerSchema) });
export type RunDependencyWait = z.infer<typeof RunDependencyWaitSchema>;

/**
 * The dependency wait of a run, or null (ADR 2026-12-01-dependency-wait): the run is active, not paused, and every running step is a
 * script step whose last check said "not yet" under `script.wait`, with no ready, queued or reported step, no open gate and no after-task
 * running. It is derived from run state, so a restart sees the same answer. A run that also has an agent working is just running.
 */
export function runDependencyWait(run: Pick<Run, "status" | "pausedAt" | "steps" | "gates"> & { after: Record<string, { status: string }> }): RunDependencyWait | null {
  if (isTerminal(run.status) || !isActive(run) || run.pausedAt !== null || runningAfterTasks(run).length > 0) return null;
  if (run.gates.some((gate) => gate.status === "pending")) return null;
  let since: string | null = null;
  const blockers: DependencyBlocker[] = [];
  for (const state of Object.values(run.steps)) {
    if (["ready", "queued", "reported"].includes(state.status)) return null;
    if (state.status !== "running") continue;
    // A summary's steps carry no attempts (and a run from before the field has none): no wait.
    const wait = state.attempts?.at(-1)?.dependencyWait;
    if (!wait) return null;
    if (since === null || wait.since < since) since = wait.since;
    for (const blocker of wait.blockers) if (!blockers.some((known) => known.kind === blocker.kind && known.ref === blocker.ref)) blockers.push(blocker);
  }
  return since === null ? null : { since, blockers };
}

/** A blocker as a person reads it: `PR #67`, `PR owner/repo#67`, `run run_6b4d20`, or its label. */
export function blockerText(blocker: DependencyBlocker): string {
  return blocker.label ?? (blocker.kind === "run" ? `run ${blocker.ref}` : /^\d+$/.test(blocker.ref) ? `PR #${blocker.ref}` : `PR ${blocker.ref}`);
}

/** The blockers of a wait, as a list a person reads: `PR owner/repo#67, run run_6b4d20`; "" when the last check named none. */
export function blockersText(wait: { blockers: readonly DependencyBlocker[] }): string {
  return wait.blockers.map(blockerText).join(", ");
}

export const RunSummarySchema = z.object({
  id: z.string(),
  playbook: PlaybookSummarySchema,
  workspaceId: z.string(),
  projectId: z.string(),
  managerAgentId: z.string(),
  name: z.string().nullable(),
  /** The first line of the run's first text input (its request), cut short; null = none. */
  title: z.string().nullable(),
  status: RunStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  seenAt: z.string().nullable(),
  pausedAt: z.string().nullable(),
  /** Why rate limiting holds the run's new steps, when it does. */
  rateHold: RateHoldSchema.nullable().default(null),
  /** Pacing warning (a used provider reports no usage), when there is one. */
  rateNote: z.string().nullable().default(null),
  /** Each step's status, and when its work started and ended (for the slow-step warning). */
  steps: z.record(z.string(), z.object({ status: StepStatusSchema, startedAt: z.string().nullable().default(null), endedAt: z.string().nullable().default(null), dependencyWait: z.boolean().default(false), waitedMs: z.number().min(0).default(0), progress: ScriptProgressSchema.nullable().optional() })),
  /** Set while the run only waits on other PRs or runs (see `runDependencyWait`); null otherwise. */
  dependencyWait: RunDependencyWaitSchema.nullable().default(null),
  /** Open gates only (the decided ones are in the full run). */
  gates: z.array(GateSchema),
  /** After-tasks' statuses. */
  after: z.record(z.string(), z.object({ status: AfterTaskStatusSchema })),
  /** Jobs without their inputs and outputs: what the stages and the job counts show. */
  jobs: z.array(JobSchema.pick({ id: true, label: true, status: true, waiting: true, requeued: true, detached: true, outcome: true, followUps: true, reopens: true }).extend({ followUpPending: z.boolean().optional() })),
  batch: RunSchema.shape.batch,
  /** Set on a run a fan-out step started: its parent run, step and the item's key. */
  parent: RunSchema.shape.parent.default(null),
  /** Fan-out steps that started: the current pass's children, and the last passes before it (oldest first), by step id. */
  fanouts: z.record(z.string(), z.object({ loop: z.number().int(), children: z.array(FanoutChildSummarySchema), pool: PoolSummarySchema.nullable().default(null), past: z.array(FanoutPassSummarySchema) })).default({}),
  /** The quota priority, only for an active run of a project that paces; null = no priority control (finished, pacing off, or an older server). */
  quotaPriority: RunPriorityViewSchema.nullable().default(null),
  /** The run is not subject to burn rate limiting (`quotaExempt`): the Runs view shows an "exempt" tag instead of the priority control. */
  quotaExempt: z.boolean().default(false),
});
export type RunSummary = z.infer<typeof RunSummarySchema>;

const TITLE_MAX = 200;

export function summarizeRun(run: Run, quotaPriority: RunPriorityView | null = null): RunSummary {
  const text = Object.values(run.inputs).find((value): value is string => typeof value === "string" && value.trim() !== "");
  const { id, title, description, singleton, blocks, groups, slowWarning, outcomes } = run.playbook;
  return {
    id: run.id,
    playbook: {
      id,
      outcomes,
      title,
      description,
      singleton,
      blocks,
      groups,
      slowWarning,
      steps: run.playbook.steps.map(({ id, title, shortTitle, description, kind, when, branch, needs, outcomes, on, choices, afterTask }) => ({
        id,
        title,
        shortTitle,
        description,
        kind,
        when,
        branch,
        needs,
        outcomes,
        on,
        choices,
        afterTask,
      })),
    },
    workspaceId: run.workspaceId,
    projectId: run.projectId,
    managerAgentId: run.managerAgentId,
    name: run.name,
    title: text ? text.trim().split("\n")[0]!.slice(0, TITLE_MAX) : null,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    seenAt: run.seenAt,
    pausedAt: run.pausedAt,
    rateHold: run.rateHold,
    rateNote: run.rateNote,
    steps: Object.fromEntries(Object.entries(run.steps).map(([stepId, step]) => {
      const progress = step.status === "running" ? step.attempts.at(-1)?.progress : null;
      return [stepId, {
        status: step.status,
        ...stepTiming(step),
        dependencyWait: step.attempts.at(-1)?.dependencyWait != null && step.status === "running",
        waitedMs: stepWaitedMs(step),
        ...(progress ? { progress } : {}),
      }];
    })),
    dependencyWait: runDependencyWait(run),
    gates: run.gates.filter((gate) => gate.status === "pending"),
    after: Object.fromEntries(Object.entries(run.after).map(([taskId, task]) => [taskId, { status: task.status }])),
    jobs: run.jobs.map(({ id, label, status, waiting, requeued, detached, outcome, followUps, reopens }) => ({ id, label, status, waiting, requeued, detached, outcome, followUps, reopens })),
    batch: run.batch,
    parent: run.parent,
    quotaPriority,
    quotaExempt: run.quotaExempt,
    fanouts: Object.fromEntries(
      Object.entries(run.steps).flatMap(([stepId, step]) =>
        step.fanout && step.status !== "pending" && step.status !== "ready"
          ? [[stepId, { loop: step.fanout.loop, children: summarizeChildren(step.fanout), pool: summarizePool(step.fanout), past: step.fanoutPast.slice(-SUMMARY_FANOUT_PASSES).map((pass) => ({ loop: pass.loop, children: summarizeChildren(pass) })) }]]
          : [],
      ),
    ),
  };
}

export function summarizePool(state: FanoutState): z.infer<typeof PoolSummarySchema> | null {
  const pool = state.pool;
  if (!pool) return null;
  return {
    refills: pool.refills,
    lastRefillAt: pool.lastRefillAt,
    added: pool.added,
    status: pool.status,
    passes: pool.passes.slice(-SUMMARY_FANOUT_PASSES).map((pass) => ({ n: pass.n, runId: pass.runId, status: pass.status, startedAt: pass.startedAt, endedAt: pass.endedAt, error: pass.error, output: pass.output, added: pass.added, keys: pass.keys.length })),
  };
}

function summarizeChildren(state: FanoutState): Array<z.infer<typeof FanoutChildSummarySchema>> {
  return state.children.map((child) => ({ key: child.key, runId: child.runId, status: child.status, error: child.error, previous: child.previous.map((entry) => ({ runId: entry.runId, status: entry.status, reason: entry.reason })) }));
}

/** Exit code a script step uses to say "not done yet, run me again after `poll`" (EX_TEMPFAIL). */
export const SCRIPT_NOT_YET = 75;

/** Script steps have no agent: their attempts carry this id instead, unique across runs. */
export function scriptAttemptId(runId: string, stepId: string, attempt: number): string {
  return `script:${runId}:${stepId}:${attempt}`;
}

export function isScriptAttempt(agentId: string): boolean {
  return agentId.startsWith("script:");
}

/** Hand-off steps have no agent either: their attempts carry this id. */
export function handoffAttemptId(runId: string, stepId: string, attempt: number): string {
  return `handoff:${runId}:${stepId}:${attempt}`;
}

export function isHandoffAttempt(agentId: string): boolean {
  return agentId.startsWith("handoff:");
}

/** Fan-out steps have no agent either: their attempts carry this id. */
export function fanoutAttemptId(runId: string, stepId: string, attempt: number): string {
  return `fanout:${runId}:${stepId}:${attempt}`;
}

export function isFanoutAttempt(agentId: string): boolean {
  return agentId.startsWith("fanout:");
}

/** An agent step whose agent could not be created on its host: the failed attempt carries this id. */
export function unstartedAttemptId(runId: string, stepId: string, attempt: number): string {
  return `unstarted:${runId}:${stepId}:${attempt}`;
}

export function isUnstartedAttempt(agentId: string): boolean {
  return agentId.startsWith("unstarted:");
}

/** An attempt with no agent behind it: run by the plugin itself (a script check, a hand-off or a fan-out), or never started on its host. */
export function isAgentlessAttempt(agentId: string): boolean {
  return isScriptAttempt(agentId) || isHandoffAttempt(agentId) || isFanoutAttempt(agentId) || isUnstartedAttempt(agentId);
}

/** The connected host a step's agent runs on: its route's, else its tier's; null = the plugin's own daemon. */
export function stepHost(step: { agent?: AgentSettings; route?: { host?: StepHost | undefined } | undefined }): StepHost | null {
  return step.route?.host ?? step.agent?.host ?? null;
}

/** The version of a run with an agent on another host. An older plugin, which would run that agent on its own daemon, accepts version 1 only and leaves the file alone. */
export const HOSTED_RUN_VERSION = 2;

/**
 * Whether the run has, had or can get an agent on another host. Reads what is there: the store writes what it is given, whole or not.
 * A host that only a role names does not count: such a run may have a worktree, which a plugin that skips the run would remove.
 */
export function isHostedRun(run: Pick<Run, "playbook" | "gates" | "steps">): boolean {
  return Object.values(run.steps ?? {}).some((state) => state.attempts?.some((attempt) => attempt.host)) || namesHost([run.playbook?.steps, run.gates]);
}

function namesHost(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.some(namesHost);
  return Object.entries(value).some(([key, entry]) => (key === "host" ? StepHostSchema.safeParse(entry).success : namesHost(entry)));
}

/** A singleton's pipeline run: it keeps the waiting lists and jobs; its batches are other runs. */
/** A run with no Playbook Manager (`manager: { mode: none }`): the plugin drives it. */
export function isManagerless(run: { playbook: { managerMode?: string | undefined; singleton?: unknown }; batch?: unknown }): boolean {
  return run.playbook.managerMode === "none" && !run.playbook.singleton && !run.batch;
}

export function isPipeline(run: { playbook: { singleton?: unknown }; batch: unknown }): boolean {
  return run.playbook.singleton !== undefined && run.batch === null;
}

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ["completed", "failed", "canceled"];

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

/** After-tasks of the run that are running now ("wrapping up"). */
export function runningAfterTasks(run: { after: Record<string, { status: string }> }): string[] {
  return Object.entries(run.after).filter(([, task]) => task.status === "running").map(([id]) => id);
}

/**
 * After-tasks that have really started: running, and one of their steps has begun (an agent or script is
 * going, reported, waiting at a gate, or already ended). A launched task whose steps are all still waiting
 * (queued, ready, held by a pace or quota hold) has no live work and is not in this list.
 */
export function startedAfterTasks(run: Run): string[] {
  return runningAfterTasks(run).filter((id) => {
    const task = run.playbook.after.find((candidate) => candidate.id === id);
    return (task?.steps ?? []).some((stepId) => {
      const status = run.steps[stepId]?.status ?? "pending";
      return status !== "pending" && status !== "ready" && status !== "queued";
    });
  });
}

/**
 * Whether the run still has work going on: its main graph, or an after-task once it ended.
 * Use `isTerminal(run.status)` for the run's result, this for "can it still change".
 */
export function isActive(run: { status: RunStatus; after: Record<string, { status: string }> }): boolean {
  return !isTerminal(run.status) || runningAfterTasks(run).length > 0;
}

/** Paused by a human and still active. A pause left on a run that has since ended means nothing. */
export function isPaused(run: { status: RunStatus; after: Record<string, { status: string }>; pausedAt: string | null }): boolean {
  return run.pausedAt !== null && isActive(run);
}

/**
 * Why a finished run cannot be restarted from this step, or null when it can: the run has
 * ended (canceled or failed, or completed) with no after-task started (one that is queued or held
 * by a quota or pace hold has no live work: a restart cancels it), and the step is a main
 * step whose needs are all done (so its inputs exist). An archived run can be restarted: the
 * restart unarchives it.
 */
export function restartBlocker(run: Run, stepId: string): string | null {
  if (run.planningOnly && stepId !== run.planningOnly.investigation) return "Planning only. Restart from the investigation to prepare a new plan.";
  const step = run.playbook.steps.find((candidate) => candidate.id === stepId);
  if (!step) return `unknown step "${stepId}"`;
  if (!isTerminal(run.status)) return `run ${run.id} is ${run.status}; only a finished run can be restarted`;
  if (run.cancellationCleanup) return `run ${run.id} is finishing cancellation cleanup`;
  if (startedAfterTasks(run).length > 0) return `run ${run.id} is wrapping up (after-tasks running); wait or cancel them first`;
  if (step.afterTask) return `"${stepId}" belongs to the after-task "${step.afterTask}"; restart from a step of the main graph`;
  const missing = step.needs.filter((need) => !isStepDone(run.steps[need]?.status ?? "pending"));
  if (missing.length > 0) return `"${stepId}" needs ${missing.join(", ")}, which did not complete; restart from an earlier step`;
  return null;
}

/** When the run last ended (its end event; the last update for a run with none). */
export function runEndedAt(run: Pick<Run, "history" | "updatedAt">): string {
  return run.history.findLast((event) => event.type === "run_completed" || event.type === "run_failed" || event.type === "run_canceled")?.at ?? run.updatedAt;
}

/** Whether a finished run can be restarted from at least one step. */
export function isRestartable(run: Run): boolean {
  return run.playbook.steps.some((step) => restartBlocker(run, step.id) === null);
}

/**
 * `auto_archive.keep_failed_workspace`: when a failed, restartable run's workspace is kept until (ISO time), or null when the
 * rule does not hold it (auto_archive off, not failed, not restartable, no workspace of the run's own, `archive_with_run` off, or
 * the workspace was already dealt with). Counted from the failure only, so later updates of the run do not move it.
 */
export function workspaceKeptUntil(run: Run): string | null {
  if (!run.playbook.autoArchive.enabled || !run.playbook.workspace.archiveWithRun || run.status !== "failed" || isActive(run)) return null;
  if (!run.workspaceCreated || run.workspaceArchive !== null || !isRestartable(run)) return null;
  return new Date(Date.parse(runEndedAt(run)) + run.playbook.autoArchive.keepFailedWorkspaceMs).toISOString();
}

/** A step attempt's timeout: resolved at its start, else the step's (attempts from before templated timeouts). */
export function attemptTimeoutMs(step: Step, attempt: Attempt): number | undefined {
  return attempt.timeoutMs ?? step.timeoutMs;
}

/** Whether a step can still move: a main step while the run is not finished, an after-step while its task runs. */
export function isStepLive(run: Run, stepId: string): boolean {
  const step = run.playbook.steps.find((candidate) => candidate.id === stepId);
  if (!step) return false;
  return step.afterTask ? run.after[step.afterTask]?.status === "running" : !isTerminal(run.status);
}
