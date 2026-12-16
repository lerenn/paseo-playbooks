import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import { listWorkspaceAgents, quotaLimitationRpc, startRun, workspaceExecutionsRpc } from "../shared/contracts";
import type { Playbook, VarValue } from "../shared/types";
import { sanitizeWorkspaceName, WORKSPACE_NAME_MAX } from "../shared/workspace-name";
import { PriorityStepper } from "./priority-stepper";
import { projectTarget, chosenPriority, inputErrors, playbookPriority, showsPriority, type RunProject } from "./run-form";
import { draftOf } from "./run-priority";
import { useTranslation } from "@getpaseo/plugin/client";
import { messages } from "./i18n";
import { Button } from "./sheet";
import type { Theme } from "./theme";
import { semanticColor } from "./semantic-colors";

export type StartTarget = "current" | "agent" | "workspace";

function initialValues(playbook: Playbook): Record<string, string | boolean> {
  return Object.fromEntries(
    Object.entries(playbook.inputs).map(([name, def]) => [
      name,
      def.type === "boolean" ? def.default === true : def.default !== undefined ? String(def.default) : def.type === "enum" ? def.values?.[0] ?? "" : "",
    ]),
  );
}

/** A playbook's description: a closed disclosure row (chevron and "Description") that expands to the full text. */
export function DescriptionToggle(props: { theme: Theme; description: string }) {
  const { theme } = props;
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  return (
    <View style={{ gap: 6 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={open ? t("form.hideDescription") : t("form.showDescription")}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={16} color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{t("form.description")}</Text>
      </Pressable>
      {open ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{props.description}</Text> : null}
    </View>
  );
}

export function StartForm(props: {
  theme: Theme;
  playbook: Playbook;
  workspaceId: string;
  /** A project with no workspace: the registry's id and root checkout (`workspaceId` is empty); the run starts in a new workspace. */
  project?: { id: string; root: string };
  /** "current": the workspace's agent manages the run here; "agent": a new manager in this workspace; "workspace": a new worktree and manager. */
  target: StartTarget;
  onClose(): void;
  /** sameWorkspace: the manager is in this workspace (open the agent rather than a new workspace). */
  onStarted(result: { workspaceId: string; managerAgentId: string; sameWorkspace: boolean }): void;
  compact: boolean;
  /** The Run Playbook form: its title and the playbook dropdown shown above the inputs. */
  title?: string;
  picker?: ReactNode;
  /** The Run Playbook form: the project the run starts in; with it, the form shows a "Priority" setting while burn rate limiting is on for the project. */
  projectId?: string;
}) {
  const { theme, playbook } = props;
  const { t } = useTranslation(messages);
  const start = useRpc(startRun);
  const toast = useToast();
  const [values, setValues] = useState(() => initialValues(playbook));
  const [busy, setBusy] = useState(false);
  const [duplicate, setDuplicate] = useState<string | null>(null);
  const [workspaceName, setWorkspaceName] = useState("");
  const [execution, setExecution] = useState<{ id: string; label: string } | null>(null);
  const [executionOpen, setExecutionOpen] = useState(false);
  const listExecutions = useRpc(workspaceExecutionsRpc);
  const canOverrideExecution = props.target === "workspace" && !playbook.singleton;
  const executions = useQuery({
    queryKey: ["playbooks", "workspace-executions"],
    queryFn: () => listExecutions({}),
    enabled: canOverrideExecution,
  });
  const executionChoices = executions.data?.choices ?? [];
  /** Shown inline in the form: a failed start, or the inputs that are missing. */
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const listAgents = useRpc(listWorkspaceAgents);
  const agents = useQuery({ queryKey: ["playbooks", "agents", props.workspaceId], queryFn: () => listAgents({ workspaceId: props.workspaceId }), enabled: props.workspaceId !== "" });
  const fetchQuota = useRpc(quotaLimitationRpc);
  const quota = useQuery({
    queryKey: ["playbooks", "quota-pacing", props.projectId, props.workspaceId],
    queryFn: () => fetchQuota({ workspaces: [{ projectId: props.projectId!, workspaceId: props.workspaceId }] }),
    enabled: props.projectId !== undefined && props.workspaceId !== "",
  });
  const showPriority = showsPriority(quota.data?.projects.find((project) => project.projectId === props.projectId));
  /** The run's priority as chosen in the form (starts at the playbook's own); sent only when it differs from it. */
  const defaultPriority = playbookPriority(playbook);
  const [priority, setPriority] = useState(() => draftOf(defaultPriority));
  const [priorityHint, setPriorityHint] = useState(false);
  const deferred = Boolean(playbook.startAfter?.length);
  const current = props.target === "current" && !deferred;
  /** A manager.mode: none playbook has no agent to choose: the plugin drives it, in this workspace for the "current" target. */
  const managerless = playbook.managerMode === "none";
  /** The current agent: the most recent eligible conversation can manage multiple runs. */
  const manager = current && !managerless ? agents.data?.agents[0] ?? null : null;
  const blocked = current && !managerless && (agents.isLoading || manager === null);
  /** Descriptions the user opened with the (i) icon: shown inline under the row, until toggled again. */
  const [info, setInfo] = useState<Set<string>>(() => new Set());
  const toggleInfo = (name: string) =>
    setInfo((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  const compact = props.compact;
  const set = (name: string, value: string | boolean) => setValues((current) => ({ ...current, [name]: value }));

  const submit = async (force: boolean) => {
    const problems = inputErrors(playbook, values);
    setFieldErrors(problems);
    setError(null);
    if (Object.keys(problems).length > 0) {
      setError(t("form.fillInputs"));
      return;
    }
    setBusy(true);
    try {
      const inputs: Record<string, VarValue> = {};
      for (const [name, def] of Object.entries(playbook.inputs)) {
        const value = values[name];
        if (value === undefined || (typeof value === "string" && value.trim() === "")) continue;
        inputs[name] = def.type === "number" ? Number(value) : value;
      }
      const agentId = manager?.id;
      const result = await start({
        workspaceId: props.workspaceId,
        ...(props.project ? { project: props.project } : {}),
        playbook: playbook.id,
        inputs,
        force,
        sameWorkspace: !deferred && (props.target === "agent" || (current && managerless)),
        ...(props.target === "workspace" && sanitizeWorkspaceName(workspaceName) ? { workspaceName: sanitizeWorkspaceName(workspaceName)! } : {}),
        ...(canOverrideExecution && execution ? { executionId: execution.id } : {}),
        ...(agentId ? { agentId } : {}),
        ...(showPriority && chosenPriority(priority.value, playbook) !== undefined ? { priority: chosenPriority(priority.value, playbook)! } : {}),
      });
      if (result.status === "duplicate") {
        setDuplicate(result.message);
        return;
      }
      if (result.status === "deferred") {
        toast.show(t("form.waitingForPrerequisites"));
        props.onClose();
        return;
      }
      if (result.status === "preparing") {
        toast.show(t("form.waitingForWorkspace"));
        props.onStarted({ workspaceId: result.workspaceId, managerAgentId: "", sameWorkspace: false });
        return;
      }
      const where = props.target === "workspace" ? sanitizeWorkspaceName(workspaceName) || playbook.title : t("form.thisWorkspace");
      toast.show(result.queued ? t("form.queued", { title: playbook.title, where }) : t("form.started", { title: playbook.title, where }), { variant: "success" });
      props.onStarted({ workspaceId: result.workspaceId, managerAgentId: result.managerAgentId, sameWorkspace: props.target !== "workspace" });
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      if (canOverrideExecution) void executions.refetch();
    } finally {
      setBusy(false);
    }
  };

  const fieldStyle = {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.colors.border,
    padding: 8,
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface2,
  } as const;

  return (
    <Modal title={props.title ?? t("form.startTitle", { title: playbook.title })} open onOpenChange={(open) => !open && props.onClose()}>
      <Modal.Content>
        {props.picker}
        {props.target === "workspace" ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{t("form.workspaceName")}</Text>
            <TextInput
              accessibilityLabel={t("form.workspaceName")}
              value={workspaceName}
              onChangeText={setWorkspaceName}
              maxLength={WORKSPACE_NAME_MAX}
              placeholder={playbook.workspace.title ? t("form.workspaceNamePlaceholderTitle", { title: playbook.workspace.title }) : t("form.workspaceNamePlaceholder", { title: playbook.title })}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={fieldStyle}
            />
          </View>
        ) : null}
        <Text style={{ color: current && !managerless && !agents.isLoading && !manager ? semanticColor(theme, "waiting") : theme.colors.foregroundMuted, fontSize: 12 }}>
          {props.target === "workspace"
            ? t("form.newWorkspaceNote")
            : props.target === "agent"
              ? t("form.newAgentNote")
              : managerless
              ? t("form.managerlessNote")
              : agents.isLoading
              ? t("form.findingAgent")
              : manager
                ? t(manager.status === "running" ? "form.currentAgentBusyNote" : "form.currentAgentNote", { agent: manager.title ?? manager.id.slice(0, 8) })
                : t("form.noAgent")}
        </Text>
        {!current && !managerless && (!playbook.manager.mode || ["default", "acceptEdits", "plan"].includes(playbook.manager.mode)) ? (
          <Text style={{ color: semanticColor(theme, "waiting"), fontSize: 12 }}>{t("cards.launch.modeWarning")}</Text>
        ) : null}
        {canOverrideExecution && (executionChoices.length > 0 || execution) ? (
          <View style={{ gap: 4 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{t("form.executionIsolation")}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t("form.executionIsolation")}, ${execution?.label ?? t("form.executionDefault")}`}
              accessibilityState={{ expanded: executionOpen }}
              disabled={busy}
              onPress={() => {
                if (!executionOpen) void executions.refetch();
                setExecutionOpen(!executionOpen);
              }}
              style={{ ...fieldStyle, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 13, flexShrink: 1 }}>{execution?.label ?? t("form.executionDefault")}</Text>
              <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
            {executionOpen ? (
              <View accessibilityRole="menu" style={{ ...fieldStyle, padding: 4 }}>
                {[null, ...executionChoices].map((choice) => {
                  const selected = choice?.id === execution?.id;
                  return (
                    <Pressable
                      key={choice?.id ?? ""}
                      accessibilityRole="menuitem"
                      accessibilityState={{ selected }}
                      disabled={busy}
                      onPress={() => {
                        setExecution(choice);
                        setExecutionOpen(false);
                      }}
                      style={{ paddingHorizontal: 10, paddingVertical: 8, borderRadius: 6, backgroundColor: selected ? theme.colors.surface1 : "transparent" }}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{choice?.label ?? t("form.executionDefault")}</Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("form.executionHint")}</Text>
          </View>
        ) : null}
        {playbook.description ? <DescriptionToggle theme={theme} description={playbook.description} /> : null}
        {Object.keys(playbook.inputs).length > 0 ? (
          <View style={{ borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border }}>
            {Object.entries(playbook.inputs).map(([name, def], index) => (
              <View key={name} style={{ borderTopWidth: index === 0 ? 0 : 1, borderTopColor: theme.colors.border }}>
              <View
                style={{
                  flexDirection: compact ? "column" : "row",
                  alignItems: compact ? "stretch" : "center",
                  gap: compact ? 6 : 12,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                }}
              >
                <View style={{ width: compact ? undefined : 140, gap: 4 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }}>
                      {name}
                      {def.required ? <Text style={{ color: semanticColor(theme, "failed") }}> *</Text> : null}
                    </Text>
                    {def.description ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={info.has(name) ? t("form.hideInputDescription", { name }) : t("form.showInputDescription", { name })}
                        hitSlop={8}
                        onPress={() => toggleInfo(name)}
                      >
                        <Icon name="Info" size={13} color={info.has(name) ? theme.colors.accent : theme.colors.foregroundMuted} />
                      </Pressable>
                    ) : null}
                  </View>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{def.type === "string" ? t("form.inputType.string") : def.type === "number" ? t("form.inputType.number") : def.type === "boolean" ? t("form.inputType.boolean") : t("form.inputType.enum")}</Text>
                </View>
                <View style={{ flex: compact ? undefined : 1, gap: 6 }}>
                {def.type === "boolean" ? (
                  <Switch accessibilityLabel={name} value={values[name] === true} onValueChange={(value) => set(name, value)} />
                ) : def.type === "enum" ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {(def.values ?? []).map((option) => {
                      const selected = values[name] === option;
                      return (
                        <Pressable
                          key={option}
                          accessibilityRole="radio"
                          accessibilityState={{ selected }}
                          onPress={() => set(name, option)}
                          style={{ borderRadius: 12, paddingHorizontal: 10, paddingVertical: 4, backgroundColor: selected ? theme.colors.accent : theme.colors.surface2 }}
                        >
                          <Text style={{ color: selected ? theme.colors.accentForeground : theme.colors.foreground, fontSize: 13 }}>{option}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : (
                  <TextInput
                    accessibilityLabel={name}
                    value={String(values[name] ?? "")}
                    onChangeText={(text) => set(name, text)}
                    keyboardType={def.type === "number" ? "numeric" : "default"}
                    multiline={def.type === "string" && name === "request"}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    style={[fieldStyle, def.type === "string" && name === "request" ? { minHeight: 72 } : {}, fieldErrors[name] ? { borderColor: semanticColor(theme, "failed") } : {}]}
                  />
                )}
                {fieldErrors[name] ? <Text style={{ color: semanticColor(theme, "failed"), fontSize: 11 }}>{fieldErrors[name]}</Text> : null}
                </View>
              </View>
              {def.description && info.has(name) ? (
                <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.foreground, fontSize: 12, paddingHorizontal: 10, paddingBottom: 8 }}>
                  {def.description}
                </Text>
              ) : null}
              </View>
            ))}
          </View>
        ) : null}
        {showPriority ? (
          <View style={{ gap: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{t("form.priority")}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={priorityHint ? t("form.priorityHintHide") : t("form.priorityHintShow")} hitSlop={8} onPress={() => setPriorityHint((value) => !value)}>
                <Icon name="Info" size={13} color={priorityHint ? theme.colors.accent : theme.colors.foregroundMuted} />
              </Pressable>
            </View>
            {priorityHint ? <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.foreground, fontSize: 12 }}>{t("form.priorityHint")}</Text> : null}
            <PriorityStepper theme={theme} draft={priority} onChange={setPriority} busy={busy} />
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("form.priorityDefault", { value: defaultPriority })}</Text>
              {priority.value !== defaultPriority ? (
                <Pressable accessibilityRole="button" accessibilityLabel={t("runs.priorityResetHint", { value: defaultPriority })} hitSlop={8} onPress={() => setPriority(draftOf(defaultPriority))}>
                  <Text style={{ color: theme.colors.accent, fontSize: 11 }}>{t("runs.priorityReset")}</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}
        {error ? (
          <Text accessibilityRole="alert" selectable style={{ color: semanticColor(theme, "failed"), fontSize: 13 }}>
            {error}
          </Text>
        ) : null}
        {duplicate ? (
          <View style={{ gap: 6 }}>
            <Text style={{ color: semanticColor(theme, "waiting"), fontSize: 13 }}>{duplicate}</Text>
            <Button theme={theme} kind="primary" label={t("common.startAnyway")} disabled={busy} onPress={() => void submit(true)} />
          </View>
        ) : (
          <Button theme={theme} kind="primary" label={busy ? t("common.starting") : t("common.start")} disabled={busy || blocked} onPress={() => void submit(false)} />
        )}
        {/* Room below the last row, so nothing ends up behind the sticky Start button. */}
        <View style={{ height: 48 }} />
      </Modal.Content>
    </Modal>
  );
}

/**
 * The panel's "Run Playbook" form: pick a playbook of this workspace's project, name the new workspace, fill in the
 * inputs and start the run in a new workspace. It is the start form with a playbook dropdown above the inputs.
 */
export function RunPlaybookForm(props: {
  theme: Theme;
  playbooks: Playbook[];
  workspaceId: string;
  /** A project with no workspace: its id and root checkout (`workspaceId` is empty). */
  project?: { id: string; root: string };
  onClose(): void;
  onStarted(result: { workspaceId: string; managerAgentId: string; sameWorkspace: boolean }): void;
  compact: boolean;
  /** Shown above the playbook dropdown (the overview's project selector). */
  lead?: ReactNode;
  /** The project the form starts in (its burn rate limiting decides whether "Priority" shows). */
  projectId?: string;
}) {
  const { theme, playbooks } = props;
  const { t } = useTranslation(messages);
  const [selected, setSelected] = useState(playbooks[0]?.id ?? "");
  const [open, setOpen] = useState(false);
  const playbook = playbooks.find((candidate) => candidate.id === selected);
  if (!playbook) return null;
  const picker = (
    <>
    {props.lead}
    <View style={{ gap: 4, zIndex: 20 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{t("form.playbook")}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("form.playbookLabel", { title: playbook.title })}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, padding: 8, backgroundColor: theme.colors.surface2 }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 13, flexShrink: 1 }}>{playbook.title}</Text>
        <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
      </Pressable>
      {open ? (
        <View accessibilityRole="menu" style={{ borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface2, padding: 4 }}>
          {playbooks.map((candidate) => (
            <Pressable
              key={candidate.id}
              accessibilityRole="menuitem"
              accessibilityState={{ selected: candidate.id === selected }}
              onPress={() => {
                setSelected(candidate.id);
                setOpen(false);
              }}
              style={{ paddingHorizontal: 10, paddingVertical: 8, borderRadius: 6, backgroundColor: candidate.id === selected ? theme.colors.surface1 : "transparent" }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{candidate.title}</Text>
              {candidate.id !== candidate.title ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{candidate.id}</Text> : null}
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
    </>
  );
  return (
    <StartForm
      key={playbook.id}
      theme={theme}
      playbook={playbook}
      workspaceId={props.workspaceId}
      {...(props.project ? { project: props.project } : {})}
      target="workspace"
      title={t("form.runPlaybook")}
      picker={picker}
      {...(props.projectId ? { projectId: props.projectId } : {})}
      compact={props.compact}
      onClose={props.onClose}
      onStarted={props.onStarted}
    />
  );
}

/** The Run Playbook button, in the panel and the overview. Disabled while the playbook lists load. */
export function RunPlaybookButton(props: { theme: Theme; loading?: boolean; emptyReason?: string; compact?: boolean; onPress(): void }) {
  const { theme } = props;
  const { t } = useTranslation(messages);
  const reason = props.loading ? t("form.loadingPlaybooks") : props.emptyReason;
  const disabled = reason !== undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={reason !== undefined ? t("form.runPlaybookUnavailable", { reason }) : t("form.runPlaybookHint")}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={props.onPress}
      style={{ flexDirection: "row", flexShrink: 1, maxWidth: "100%", alignItems: "center", gap: 6, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderColor: theme.colors.accent, backgroundColor: theme.colors.accent, opacity: disabled ? 0.5 : 1 }}
    >
      <Icon name="Play" size={13} color={theme.colors.accentForeground} />
      <Text style={{ flexShrink: 1, color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" }}>{reason !== undefined ? `${t("form.runPlaybook")}${props.compact ? "\n" : " · "}${reason}` : t("form.runPlaybook")}</Text>
    </Pressable>
  );
}

/** The overview's project selector: a dropdown of the projects that have a runnable playbook. */
export function ProjectPicker(props: { theme: Theme; projects: RunProject[]; selected: string | null; onSelect(projectId: string): void }) {
  const { theme } = props;
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  const current = props.projects.find((project) => project.projectId === props.selected);
  return (
    <View style={{ gap: 4, zIndex: 30 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{t("form.project")}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("form.projectLabel", { name: current?.label ?? t("form.chooseOne") })}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, padding: 8, backgroundColor: theme.colors.surface2 }}
      >
        <Text style={{ color: current ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 13, flexShrink: 1 }}>{current?.label ?? t("form.chooseProject")}</Text>
        <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
      </Pressable>
      {open ? (
        <View accessibilityRole="menu" style={{ borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface2, padding: 4 }}>
          {props.projects.map((project) => (
            <Pressable
              key={project.projectId}
              accessibilityRole="menuitem"
              accessibilityState={{ selected: project.projectId === props.selected }}
              onPress={() => {
                props.onSelect(project.projectId);
                setOpen(false);
              }}
              style={{ paddingHorizontal: 10, paddingVertical: 8, borderRadius: 6, backgroundColor: project.projectId === props.selected ? theme.colors.surface1 : "transparent" }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{project.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

/** The overview's Run Playbook form: choose a project, then the usual form for that project's playbooks. */
export function OverviewRunForm(props: {
  theme: Theme;
  projects: RunProject[];
  /** Playbooks to offer per project (already filtered to the runnable ones). */
  playbooksOf: Map<string, Playbook[]>;
  initial: string | null;
  compact: boolean;
  onClose(): void;
  onStarted(result: { workspaceId: string; managerAgentId: string; sameWorkspace: boolean }): void;
}) {
  const { t } = useTranslation(messages);
  const [selected, setSelected] = useState<string | null>(props.initial);
  const project = props.projects.find((candidate) => candidate.projectId === selected);
  const playbooks = (project && props.playbooksOf.get(project.projectId)) || [];
  const picker = <ProjectPicker theme={props.theme} projects={props.projects} selected={selected} onSelect={setSelected} />;
  if (project && playbooks.length > 0) {
    return <RunPlaybookForm key={project.projectId} theme={props.theme} playbooks={playbooks} {...projectTarget(project)} compact={props.compact} lead={picker} projectId={project.projectId} onClose={props.onClose} onStarted={props.onStarted} />;
  }
  // No project chosen yet: only the selector, no Start.
  return (
    <Modal title={t("form.runPlaybook")} open onOpenChange={(open) => !open && props.onClose()}>
      <Modal.Content>
        {picker}
        <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 12 }}>{t("form.chooseProjectHint")}</Text>
      </Modal.Content>
    </Modal>
  );
}
