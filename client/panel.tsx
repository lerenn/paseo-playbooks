import { canSkipAutomaticRetro } from "../shared/cancellation";
import { messages } from "./i18n";
import { openExternalUrl, useRpc, useTabState, useTranslation, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { z } from "zod";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Animated, Pressable, Text, View } from "react-native";
import { archiveRunRpc, cancelRunRpc, cancelWithoutRetroRpc, createExampleRpc, listPlaybooks, listRuns, overrideQuotaRpc, pauseRunRpc, resumeRunRpc } from "../shared/contracts";
import { isActive, isPaused, isPipeline, isTerminal, workspaceKeptUntil, type Playbook, type PlaybookEntry, type Run } from "../shared/types";
import { slowView } from "../shared/slow";
import { useSlowSteps } from "./slow";
import { NowProvider } from "./now";
import { useAgentEvents } from "./events";
import type { AgentLink } from "./host-activity";
import { Graph, useReduceMotion } from "./graph";
import { PreReleaseFlag } from "./pre-release";
import { ProfilePicker, useSetProjectProfile } from "./profiles";
import { Button, StepSheet } from "./sheet";
import { StartForm, type StartTarget } from "./start-form";
import { dotGroups, isRead, runTone, splitTabs, type DotGroup, type RunTone } from "./run-tabs";
import type { Tr } from "./tr";
import { openJobsLabel, Stages, batchName } from "./stages";
import { splitError } from "../shared/errors";
import { runStatusColor, withAlpha, type Theme } from "./theme";
import { semanticColor, semanticOn } from "./semantic-colors";

interface Card {
  id: string;
  entry: PlaybookEntry | null;
  runs: Run[];
}

export function PlaybooksPanel(props: PluginWorkspacePanelProps) {
  const { theme, layout, workspaceId, navigation } = props;
  const { t } = useTranslation(messages);
  const list = useRpc(listPlaybooks);
  const runsRpc = useRpc(listRuns);
  const playbooks = useQuery({
    queryKey: ["playbooks", "definitions", workspaceId],
    queryFn: () => list({ workspaceId }),
    refetchInterval: 30_000,
  });
  const runs = useQuery({
    queryKey: ["playbooks", "runs", workspaceId],
    queryFn: () => runsRpc({ workspaceId }),
    // Agent events below refresh runs as they change; this slow poll only catches changes with no
    // agent activity (a step timeout firing on the daemon).
    refetchInterval: 30_000,
    refetchOnWindowFocus: "always",
  });
  const queryClient = useQueryClient();
  const setProjectProfile = useSetProjectProfile();
  useAgentEvents(workspaceId, () => void queryClient.invalidateQueries({ queryKey: ["playbooks", "runs", workspaceId] }));
  /** Completed runs whose tab was opened: they turn from green to grey, like read conversations in Paseo. */
  const [readRuns, setReadRuns] = useTabState(props.tab, z.array(z.string()), []);
  const markRead = (runId: string) => {
    if (!readRuns.includes(runId)) setReadRuns([...readRuns, runId].slice(-200));
  };

  const { cards, hiddenCards } = useMemo(() => {
    const entries = playbooks.data?.entries ?? [];
    const allRuns = runs.data?.runs ?? [];
    const toCard = (id: string): Card => ({
      id,
      entry: entries.find((entry) => entry.id === id) ?? null,
      // A singleton's batches are runs of its stages: they go under the singleton.
      runs: allRuns.filter((run) => (run.batch?.playbook ?? run.playbook.id) === id),
    });
    // Hidden playbooks (sub-playbooks or after-tasks only) go in the collapsed section at the
    // bottom, unless they have runs (a run may wait on a gate) or errors (so they are seen).
    const tucked = (entry: PlaybookEntry) =>
      entry.hidden && entry.errors.length === 0 && !allRuns.some((run) => (run.batch?.playbook ?? run.playbook.id) === entry.id);
    const listed = entries.filter((entry) => !tucked(entry));
    const ids = [...new Set([...listed.map((entry) => entry.id), ...allRuns.map((run) => run.batch?.playbook ?? run.playbook.id)])];
    return { cards: ids.map(toCard), hiddenCards: entries.filter(tucked).map((entry) => toCard(entry.id)) };
  }, [playbooks.data, runs.data]);
  const [showHidden, setShowHidden] = useTabState(props.tab, z.boolean(), false);
  const renderCard = (card: Card, zIndex: number) => (
    <PlaybookCard
      key={card.id}
      zIndex={zIndex}
      card={card}
      compact={layout.compact}
      theme={theme}
      workspaceId={workspaceId}
      hostLabel={props.host.label}
      onOpenAgent={(agent) => navigation?.openAgent(agent)}
      readRuns={readRuns}
      onRead={markRead}
    />
  );
  const total = cards.length + hiddenCards.length;

  const pad = layout.compact ? 12 : 16;
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {/* No heading: the tab already says "Playbooks". */}
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingHorizontal: pad, paddingVertical: 8, zIndex: 50 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <PreReleaseFlag theme={theme} />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("panel.refresh")}
          hitSlop={8}
          onPress={() => void queryClient.invalidateQueries({ queryKey: ["playbooks"] })}
        >
          <Icon name="RefreshCw" size={16} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      <ProfileBar theme={theme} projectId={playbooks.data?.projectId ?? ""} profiles={playbooks.data?.profiles ?? []} diagnostics={playbooks.data?.diagnostics ?? []} pad={pad} onToggle={(projectId, profile, active) => void setProjectProfile(projectId, profile, active)} />
      {playbooks.data && total === 0 ? (
        <EmptyState theme={theme} compact={layout.compact} workspaceId={workspaceId} />
      ) : (
        <ScrollView contentContainerStyle={{ paddingHorizontal: pad, paddingBottom: pad, gap: 12 }}>
          {playbooks.isLoading ? <Text style={{ color: theme.colors.foregroundMuted }}>{t("common.loading")}</Text> : null}
          {playbooks.error ? <Text style={{ color: semanticColor(theme, "failed") }}>{(playbooks.error as Error).message}</Text> : null}
          {/* Earlier cards stack above later ones, so a card's dropdown menus are not covered by the cards below it. */}
          {cards.map((card, index) => renderCard(card, total - index))}
          {hiddenCards.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: showHidden }}
              accessibilityLabel={t(showHidden ? "detail.hidden.collapse" : "detail.hidden.expand", { count: hiddenCards.length })}
              accessibilityHint={t("detail.hidden.hint")}
              onPress={() => setShowHidden(!showHidden)}
              style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}
            >
              <View style={{ flex: 1, height: 1, backgroundColor: theme.colors.border }} />
              <Icon name={showHidden ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>{t("detail.hidden.heading", { count: hiddenCards.length })}</Text>
              <View style={{ flex: 1, height: 1, backgroundColor: theme.colors.border }} />
            </Pressable>
          ) : null}
          {showHidden && hiddenCards.length > 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginTop: -6 }}>
              {t("detail.hidden.note")}
            </Text>
          ) : null}
          {showHidden ? hiddenCards.map((card, index) => renderCard(card, hiddenCards.length - index)) : null}
        </ScrollView>
      )}
    </View>
  );
}

/** The project's profiles, as in the Profiles tab: a multi-select bound to the project-wide setting. Hidden when the project has none. */
function ProfileBar(props: {
  theme: Theme;
  projectId: string;
  profiles: Array<{ id: string; active: boolean; playbooks: number; errors: string[] }>;
  diagnostics: string[];
  pad: number;
  onToggle: (projectId: string, profile: string, active: boolean) => void;
}) {
  const { theme, profiles } = props;
  const { t } = useTranslation(messages);
  // Nothing to choose while the project has no profile besides `default` (turning it off is done in the Profiles tab).
  if (!props.projectId || profiles.every((profile) => profile.id === "default")) return null;
  return (
    <View style={{ paddingHorizontal: props.pad, paddingBottom: 8, gap: 6, zIndex: 40 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("detail.profiles.wholeProject")}</Text>
        <ProfilePicker theme={theme} label={t("detail.profiles.thisProject")} profiles={profiles} onToggle={(profile, active) => props.onToggle(props.projectId, profile, active)} zIndex={40} />
      </View>
      {props.diagnostics.map((note) => (
        <Text key={note} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {note}
        </Text>
      ))}
    </View>
  );
}

/** Where "Get started" sends people when a workspace has no playbooks. */
export const GETTING_STARTED_URL = "https://playbooks.paseo.lerenn.dev/getting-started.html";

/** Where the example playbook is written; shown to the user before they confirm. */
const EXAMPLE_DIR = ".paseo/plugins/playbooks/";

function EmptyState(props: { theme: Theme; compact: boolean; workspaceId: string }) {
  const { theme } = props;
  const { t } = useTranslation(messages);
  const toast = useToast();
  const queryClient = useQueryClient();
  const createExample = useRpc(createExampleRpc);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const open = () =>
    void openExternalUrl(GETTING_STARTED_URL).catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
  const create = async () => {
    setBusy(true);
    try {
      await createExample({ workspaceId: props.workspaceId });
      await queryClient.invalidateQueries({ queryKey: ["playbooks"] });
      toast.show(t("empty.created"), { variant: "success" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: props.compact ? 16 : 24, gap: 12 }}>
      <Icon name="Workflow" size={32} color={theme.colors.foregroundMuted} />
      <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600", textAlign: "center" }}>{t("empty.heading")}</Text>
      {confirming ? (
        <>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center", maxWidth: 320 }}>
            {t("empty.confirm", { dir: EXAMPLE_DIR })}
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Button theme={theme} kind="primary" label={busy ? t("empty.creating") : t("empty.createFiles")} disabled={busy} onPress={() => void create()} />
            <Button theme={theme} label={t("common.cancel")} disabled={busy} onPress={() => setConfirming(false)} />
          </View>
        </>
      ) : (
        <>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center", maxWidth: 320 }}>
            {t("empty.intro", { dir: EXAMPLE_DIR })}
          </Text>
          <Button theme={theme} kind="primary" label={t("empty.createExample")} onPress={() => setConfirming(true)} />
          <Button theme={theme} label={t("empty.readGuide")} onPress={open} accessibilityLabel={t("empty.readGuideLabel")} />
        </>
      )}
    </View>
  );
}

/** Inner padding of a playbook card. */
const CARD_PAD = 10;

function PlaybookCard(props: {
  zIndex: number;
  compact: boolean;
  card: Card;
  theme: Theme;
  workspaceId: string;
  hostLabel: string;
  onOpenAgent(agent: AgentLink): void;
  readRuns: string[];
  onRead(runId: string): void;
}) {
  const { card, theme } = props;
  const { t } = useTranslation(messages);
  const queryClient = useQueryClient();
  const active = card.runs.find((run) => isActive(run));
  // Untouched (null), a card is open while it has an active run: opening a conversation in the
  // middle of a run shows it. Once the run ends the card stays open, and a press decides from then on.
  const [toggled, setExpanded] = useState<boolean | null>(null);
  const expanded = toggled ?? Boolean(active);
  useEffect(() => {
    if (active && toggled === null) setExpanded(true);
  }, [active, toggled]);
  const [selected, setSelected] = useState<string | "definition" | null>(null);
  const [sheet, setSheet] = useState<string | null>(null);
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const [starting, setStarting] = useState<StartTarget | null>(null);
  // A singleton's pipeline is not a tab: its stages stay on top, and its batches are the tabs.
  const pipeline = card.runs.find((candidate) => isPipeline(candidate) && !isTerminal(candidate.status)) ?? card.runs.find(isPipeline);
  const tabs = card.runs.filter((candidate) => !isPipeline(candidate));
  // A live pipeline stays running while it exists, idle or not: its batches say what it does.
  const dotted = card.runs.filter((candidate) => !isPipeline(candidate) || isTerminal(candidate.status));
  // A selected run that disappeared (archived) falls back to the default tab.
  const current = selected === "definition" || tabs.some((candidate) => candidate.id === selected) ? selected : null;
  // Active and unopened runs get tabs; finished ones already opened, or over a day old, go in History.
  const { tabs: shown, more } = splitTabs(tabs, props.readRuns, current, Date.now());
  const runId = current ?? shown.find((candidate) => isActive(candidate))?.id ?? shown[0]?.id ?? "definition";
  const run = runId === "definition" ? null : tabs.find((candidate) => candidate.id === runId) ?? null;
  const playbook: Playbook | null = run?.playbook ?? card.entry?.playbook ?? null;
  const slowViews = useMemo(() => card.runs.map(slowView), [card.runs]);
  const slow = useSlowSteps(run ? slowView(run) : null, slowViews);
  const title = pipeline?.playbook.title ?? playbook?.title ?? card.entry?.title ?? card.id;
  const errors = card.entry?.errors ?? [];

  const anyRunning = !!run && Object.values(run.steps).some((step) => step.status === "running");
  return (
    <NowProvider active={anyRunning}>
    <View style={{ zIndex: props.zIndex, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1, padding: CARD_PAD, gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, zIndex: 20 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(expanded ? "detail.card.collapse" : "detail.card.expand", { title })}
          onPress={() => setExpanded(!expanded)}
          style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
          <View style={{ flex: 1 }}>
            <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
              {title}
            </Text>
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {card.entry && card.entry.repo !== "default" ? `${card.entry.repo} · ` : ""}
              {card.entry?.file ?? t("detail.card.fileRemoved")}
              {playbook?.concurrency ? ` · ${t("detail.card.concurrency", { value: playbook.concurrency })}` : ""}
            </Text>
          </View>
        </Pressable>
        {dotted.length > 0 ? (
          <RunDots
            theme={theme}
            runs={dotted}
            readRuns={props.readRuns}
            onOpen={(run) => {
              setExpanded(true);
              setSelected(run.id);
              if (isTerminal(run.status)) props.onRead(run.id);
            }}
          />
        ) : null}
        {card.entry?.playbook ? <StartButton theme={theme} title={title} onStart={setStarting} /> : null}
      </View>
      {errors.length > 0 ? <ErrorCallout theme={theme} file={card.entry?.file ?? ""} errors={errors} /> : null}
      {expanded && card.runs.length > 0 ? (
        // Full-width rule between the title row and the run tabs (the card has CARD_PAD padding).
        <View style={{ height: 1, marginTop: 4, marginHorizontal: -CARD_PAD, backgroundColor: theme.colors.border }} />
      ) : null}
      {expanded && pipeline ? (
        <View style={{ gap: 6, zIndex: 16 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, zIndex: 16 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.4 }}>{t("detail.card.stages")}</Text>
            <RunChip
              hostLabel={props.hostLabel}
              theme={theme}
              run={pipeline}
              label={t("detail.card.pipeline", { jobs: openJobsLabel(pipeline, t) })}
              selected={false}
              read
              onSelect={() => undefined}
              onCanceled={() => void queryClient.invalidateQueries({ queryKey: ["playbooks"] })}
              onOpenManager={() => undefined}
            />
          </View>
          <Stages theme={theme} pipeline={pipeline} runs={card.runs} onOpenBatch={(batch) => setSelected(batch.id)} />
        </View>
      ) : null}
      {expanded && (tabs.length > 0 || pipeline) ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, zIndex: 15 }}>
          {card.entry?.playbook ? (
            <Pressable
              accessibilityRole="tab"
              accessibilityState={{ selected: runId === "definition" }}
              onPress={() => setSelected("definition")}
              style={{
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.colors.foregroundMuted,
                backgroundColor: runId === "definition" ? theme.colors.foregroundMuted : "transparent",
                paddingHorizontal: 8,
                paddingVertical: 2,
              }}
            >
              <Text style={{ color: runId === "definition" ? theme.colors.surface1 : theme.colors.foregroundMuted, fontSize: 11 }}>{t("detail.card.definition")}</Text>
            </Pressable>
          ) : null}
          {shown.map((candidate) => (
            <RunChip
              hostLabel={props.hostLabel}
              key={candidate.id}
              theme={theme}
              run={candidate}
              label={runLabel(candidate, t)}
              selected={candidate.id === runId}
              read={isRead(candidate, props.readRuns)}
              onSelect={() => {
                setSelected(candidate.id);
                if (isTerminal(candidate.status)) props.onRead(candidate.id);
              }}
              onCanceled={() => void queryClient.invalidateQueries({ queryKey: ["playbooks"] })}
              onOpenManager={() => candidate.managerAgentId && props.onOpenAgent({ agentId: candidate.managerAgentId })}
            />
          ))}
          {more.length > 0 ? (
            <HistoryMenu
              theme={theme}
              runs={more}
              readRuns={props.readRuns}
              onSelect={(candidate) => {
                setSelected(candidate.id);
                if (isTerminal(candidate.status)) props.onRead(candidate.id);
              }}
            />
          ) : null}
        </View>
      ) : null}
      {expanded && run ? <RunBar theme={theme} run={run} hostLabel={props.hostLabel} /> : null}
      {expanded && playbook ? (
        <Graph
          playbook={playbook}
          run={run}
          theme={theme}
          highlighted={highlighted}
          onHighlight={setHighlighted}
          onOpenAgent={props.onOpenAgent}
          onOpenSheet={setSheet}
          hostLabel={props.hostLabel}
          slow={slow}
        />
      ) : null}
      {sheet && playbook ? (
        <StepSheet
          theme={theme}
          playbook={playbook}
          run={run}
          stepId={sheet}
          hostLabel={props.hostLabel}
          onClose={() => setSheet(null)}
          onOpenAgent={(agent) => {
            setSheet(null);
            props.onOpenAgent(agent);
          }}
        />
      ) : null}
      {starting && card.entry?.playbook ? (
        <StartForm
          theme={theme}
          playbook={card.entry.playbook}
          workspaceId={props.workspaceId}
          target={starting}
          compact={props.compact}
          onClose={() => setStarting(null)}
          onStarted={() => {
            setStarting(null);
            void queryClient.invalidateQueries({ queryKey: ["playbooks"] });
          }}
        />
      ) : null}
    </View>
    </NowProvider>
  );
}

function RunBar(props: { theme: Theme; run: Run; hostLabel: string }) {
  const { theme, run } = props;
  const { t } = useTranslation(messages);
  return (
    <View style={{ gap: 6 }}>
      {run.failure ? <Text style={{ color: run.status === "canceled" ? runStatusColor(theme, run.status) : semanticColor(theme, "failed"), fontSize: 12 }}>{run.failure}</Text> : null}
      {workspaceKeptUntil(run) ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("panel.workspaceKept", { when: new Date(workspaceKeptUntil(run)!).toLocaleString() })}</Text> : null}
      {run.definition?.warning ? (
        <View accessibilityRole="alert" style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
          <Icon name="TriangleAlert" size={13} color={semanticColor(theme, "waiting")} />
          <Text selectable style={{ flex: 1, color: semanticColor(theme, "waiting"), fontSize: 12 }}>{run.definition.warning}</Text>
        </View>
      ) : null}
      {Object.values(run.warden.findings).map((finding) => (
        <View key={`${finding.check}:${finding.subject ?? ""}`} accessibilityRole="alert" style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
          <Icon name="TriangleAlert" size={13} color={semanticColor(theme, "waiting")} />
          <Text selectable style={{ flex: 1, flexShrink: 1, color: semanticColor(theme, "waiting"), fontSize: 12 }}>{t("detail.warden", { check: finding.check.replace("_", " "), detail: finding.detail })}</Text>
        </View>
      ))}
    </View>
  );
}

/** Split button: Start runs with the workspace's agent; the chevron menu offers a new agent here, or a new workspace. */
/** The Start button's menu: other ways to start than the workspace's current agent. */
const START_OPTIONS = [
  { target: "agent", label: "panel.startOnNewAgent", icon: "Bot" },
  { target: "workspace", label: "panel.startInNewWorkspace", icon: "GitBranchPlus" },
] as const;

function StartButton(props: { theme: Theme; title: string; onStart(target: StartTarget): void }) {
  const { theme } = props;
  const { t } = useTranslation(messages);
  const [menu, setMenu] = useState(false);
  const [hover, setHover] = useState<StartTarget | null>(null);
  const segment = { flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 7, backgroundColor: theme.colors.accent } as const;
  return (
    <View style={{ zIndex: 20 }}>
      <View style={{ flexDirection: "row", borderRadius: 8, overflow: "hidden" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("panel.startWithAgent", { title: props.title })}
          onPress={() => props.onStart("current")}
          style={{ ...segment, paddingLeft: 12, paddingRight: 10 }}
        >
          <Icon name="Play" size={13} color={theme.colors.accentForeground} />
          <Text style={{ color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" }}>{t("common.start")}</Text>
        </Pressable>
        <View style={{ width: 1, backgroundColor: theme.colors.accentForeground, opacity: 0.25 }} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("panel.moreStartWays", { title: props.title })}
          accessibilityState={{ expanded: menu }}
          onPress={() => setMenu((value) => !value)}
          style={{ ...segment, paddingHorizontal: 8 }}
        >
          <Icon name="ChevronDown" size={14} color={theme.colors.accentForeground} />
        </Pressable>
      </View>
      {menu ? (
        <View
          accessibilityRole="menu"
          style={{
            position: "absolute",
            top: 38,
            right: 0,
            minWidth: 200,
            padding: 4,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            elevation: 6,
          }}
        >
          {START_OPTIONS.map((option) => (
            <Pressable
              key={option.target}
              accessibilityRole="menuitem"
              onPress={() => {
                setMenu(false);
                props.onStart(option.target);
              }}
              onHoverIn={() => setHover(option.target)}
              onHoverOut={() => setHover((current) => (current === option.target ? null : current))}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 6,
                backgroundColor: hover === option.target ? theme.colors.surface1 : "transparent",
              }}
            >
              <Icon name={option.icon} size={15} color={theme.colors.foreground} />
              <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{t(option.label)}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

/** A run tab with a chevron menu: the run's details (branch, start, inputs, manager), then Pause/Resume and Cancel for active runs. */
function RunChip(props: { hostLabel: string; theme: Theme; run: Run; label?: string | undefined; selected: boolean; read: boolean; onSelect(): void; onCanceled(): void; onOpenManager(): void }) {
  const { theme, run, selected } = props;
  const { t, locale } = useTranslation(messages);
  const cancel = useRpc(cancelRunRpc);
  const cancelWithoutRetro = useRpc(cancelWithoutRetroRpc);
  const archive = useRpc(archiveRunRpc);
  const pause = useRpc(pauseRunRpc);
  const resume = useRpc(resumeRunRpc);
  const overrideQuota = useRpc(overrideQuotaRpc);
  const toast = useToast();
  // Freeze the revision while confirming so a refresh cannot retarget cancellation.
  const [menu, setMenu] = useState<"closed" | "open" | number>("closed");
  const confirming = useRef(false);
  const confirm = async (skip: boolean) => {
    if (confirming.current || typeof menu !== "number" || menu !== run.seq) return;
    confirming.current = true;
    try {
      if (skip) await cancelWithoutRetro({ runId: run.id, expectedSeq: menu, hostLabel: props.hostLabel });
      else await cancel({ runId: run.id, expectedSeq: menu });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      confirming.current = false;
      setMenu("closed");
      props.onCanceled();
    }
  };
  const paused = isPaused(run);
  // Blue running, orange waiting for a decision, violet paused or on hold, green done, grey done and opened, red failed.
  const tone = runTone(run, props.read);
  const color = toneColor(theme, tone);
  const active = isActive(run);
  /** The run has ended and after-tasks are running. */
  const wrapping = active && isTerminal(run.status);
  // Selected: filled with the colour. Not selected: outlined in it.
  const border = color;
  const text = selected ? (color === theme.colors.foregroundMuted ? theme.colors.surface1 : semanticOn(theme, tone === "seen" ? "done" : tone)) : color;
  return (
    <View style={{ zIndex: menu === "closed" ? 0 : 30 }}>
      <View style={{ flexDirection: "row", borderRadius: 10, borderWidth: 1, borderColor: border, backgroundColor: selected ? color : "transparent", overflow: "hidden" }}>
        <Pressable
          accessibilityRole="tab"
          accessibilityLabel={`${props.label ?? runLabel(run, t)}, ${t(`detail.status.${run.status}`)}${wrapping ? `, ${t("detail.chip.wrappingUp")}` : ""}${paused ? `, ${t("detail.chip.paused")}` : ""}${run.rateHold ? `, ${t("detail.chip.onHold")}` : ""}`}
          accessibilityState={{ selected }}
          onPress={props.onSelect}
          style={{ paddingLeft: 8, paddingRight: 6, paddingVertical: 2 }}
        >
          {/* The colour says the status; only what it cannot say is written. */}
          <Text style={{ color: text, fontSize: 11 }}>
            {props.label ?? runLabel(run, t)}
            {wrapping ? ` · ${t("detail.chip.wrappingUp")}` : ""}
            {paused ? ` · ${t("detail.chip.paused")}` : ""}
            {run.rateHold ? ` · ${t("detail.chip.onHold")}` : ""}
          </Text>
        </Pressable>
        {(
          <>
            <View style={{ width: 1, backgroundColor: selected ? text : border, opacity: selected ? 0.35 : 1 }} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("detail.chip.details", { id: run.id })}
              accessibilityState={{ expanded: menu !== "closed" }}
              onPress={() => setMenu((value) => (value === "closed" ? "open" : "closed"))}
              style={{ paddingHorizontal: 5, justifyContent: "center" }}
            >
              <Icon name="ChevronDown" size={12} color={text} />
            </Pressable>
          </>
        )}
      </View>
      {menu !== "closed" ? (
        <View
          accessibilityRole="menu"
          style={{
            position: "absolute",
            top: 26,
            left: 0,
            minWidth: 240,
            maxWidth: 360,
            padding: 4,
            gap: 4,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            elevation: 6,
          }}
        >
          {menu === "open" ? (
            <>
            <View style={{ paddingHorizontal: 10, paddingTop: 6, gap: 4 }}>
              {[
                [t("detail.chip.run"), run.id],
                [t("detail.chip.branch"), run.branch ?? t("detail.chip.unknown")],
                [t("detail.chip.started"), new Date(run.createdAt).toLocaleString(locale)],
              ].map(([label, value]) => (
                <View key={label} style={{ flexDirection: "row", gap: 10 }}>
                  <Text style={{ width: 56, color: theme.colors.foregroundMuted, fontSize: 12 }}>{label}</Text>
                  <Text selectable style={{ flex: 1, color: theme.colors.foreground, fontSize: 12 }}>{value}</Text>
                </View>
              ))}
              {paused && run.providerSafetyStop ? (
                <Text selectable style={{ color: semanticColor(theme, "paused"), fontSize: 12 }}>
                  {t("detail.safetyStop.text", { agent: run.providerSafetyStop.stepId ?? t("detail.safetyStop.manager") })}
                </Text>
              ) : null}
              {run.rateHold ? (
                <View style={{ gap: 4 }}>
                  <Text selectable style={{ color: semanticColor(theme, "paused"), fontSize: 12 }}>
                    {t("detail.hold.text", { kind: t(`detail.hold.kind.${run.rateHold.kind}`), reason: run.rateHold.reason })}
                    {run.rateHold.retryAt ? t("detail.hold.retry", { when: new Date(run.rateHold.retryAt).toLocaleTimeString(locale) }) : t("detail.hold.resumes")}
                  </Text>
                  {(run.rateHold.kind === "quota" || run.rateHold.kind === "headroom" || run.rateHold.kind === "pace") && run.rateHold.provider ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("detail.hold.continueLabel", { provider: run.rateHold.provider })}
                      onPress={() => void overrideQuota({ provider: run.rateHold!.provider!, minutes: 60 })}
                      style={{ paddingVertical: 4 }}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 12 }}>{t("detail.hold.continueText", { provider: run.rateHold.provider })}</Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
              {run.rateNote ? (
                <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("detail.chip.note", { note: run.rateNote })}</Text>
              ) : null}
              {Object.keys(run.inputs).length > 0 ? (
                <>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("detail.chip.inputs")}</Text>
                  <View style={{ borderRadius: 6, borderWidth: 1, borderColor: theme.colors.border }}>
                    {Object.entries(run.inputs).map(([name, value], index) => (
                      <View
                        key={name}
                        style={{ flexDirection: "row", gap: 10, paddingHorizontal: 8, paddingVertical: 4, borderTopWidth: index === 0 ? 0 : 1, borderTopColor: theme.colors.border }}
                      >
                        <Text style={{ width: 80, color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>{name}</Text>
                        <Text selectable style={{ flex: 1, color: theme.colors.foreground, fontSize: 12 }}>{String(value)}</Text>
                      </View>
                    ))}
                  </View>
                </>
              ) : null}
            </View>
            {props.run.managerAgentId ? (
            <Pressable
              accessibilityRole="menuitem"
              onPress={() => {
                setMenu("closed");
                props.onOpenManager();
              }}
              style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 6 }}
            >
              <Icon name="ExternalLink" size={15} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.accent, fontSize: 13 }}>{t("detail.chip.openManager")}</Text>
            </Pressable>
            ) : null}
            {active ? (
            <>
            <View style={{ height: 1, backgroundColor: theme.colors.border }} />
            <Pressable
              accessibilityRole="menuitem"
              accessibilityHint={
                paused
                  ? t("detail.actions.resumeHint")
                  : t("detail.actions.pauseHint")
              }
              onPress={() =>
                void (paused ? resume : pause)({ runId: run.id })
                  .then(() => {
                    setMenu("closed");
                    props.onCanceled();
                  })
                  .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)))
              }
              style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 6 }}
            >
              <Icon name={paused ? "Play" : "Pause"} size={15} color={theme.colors.foreground} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{paused ? t("detail.actions.resume") : t("detail.actions.pause")}</Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {paused ? t("detail.actions.resumeSub") : t("detail.actions.pauseSub")}
                </Text>
              </View>
            </Pressable>
            <Pressable
              accessibilityRole="menuitem"
              onPress={() => setMenu(run.seq)}
              style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 6 }}
            >
              <Icon name="CircleStop" size={15} color={theme.colors.statusDanger} />
              <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{wrapping ? t("detail.actions.cancelAfterTasks") : t("detail.actions.cancelRun")}</Text>
            </Pressable>
            </>
            ) : (
            <>
            <View style={{ height: 1, backgroundColor: theme.colors.border }} />
            <Pressable
              accessibilityRole="menuitem"
              accessibilityHint={t("detail.actions.archiveHint")}
              onPress={() =>
                void archive({ runId: run.id })
                  .then(() => {
                    setMenu("closed");
                    props.onCanceled();
                  })
                  .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)))
              }
              style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 6 }}
            >
              <Icon name="Archive" size={15} color={theme.colors.foreground} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{t("detail.actions.archive")}</Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("detail.actions.archiveSub")}</Text>
              </View>
            </Pressable>
            </>
            )}
            </>
          ) : (
            <View style={{ padding: 6, gap: 8 }}>
              {menu !== run.seq ? (
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{t("detail.actions.cancelChanged")}</Text>
              ) : (
                <>
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>
                    {wrapping
                      ? t("detail.actions.confirmAfterTasks", { id: run.id, status: t(`detail.status.${run.status}`) })
                      : t("detail.actions.confirmRun", { id: run.id })}
                  </Text>
                  <Button
                    theme={theme}
                    kind="danger"
                    label={wrapping ? t("detail.actions.confirmAfterTasksButton") : t("detail.actions.confirmRunButton")}
                    onPress={() => void confirm(false)}
                  />
                  {canSkipAutomaticRetro(run) ? (
                    <Button theme={theme} kind="danger" label={t("detail.actions.cancelWithoutRetro")} onPress={() => void confirm(true)} />
                  ) : null}
                </>
              )}
              <Button theme={theme} label={t("detail.actions.keep")} onPress={() => setMenu("closed")} />
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}

/** A playbook's validation errors as one callout: a heading, then each problem with its location in bold. */
function ErrorCallout(props: { theme: Theme; file: string; errors: string[] }) {
  const { theme } = props;
  const { t } = useTranslation(messages);
  const danger = semanticColor(theme, "failed");
  return (
    <View
      accessibilityRole="alert"
      style={{
        borderRadius: 8,
        borderLeftWidth: 3,
        borderLeftColor: danger,
        backgroundColor: withAlpha(danger, 0.1) ?? theme.colors.surface2,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="TriangleAlert" size={15} color={danger} />
        <Text style={{ flex: 1, color: danger, fontSize: 13, fontWeight: "600" }}>
          {t("detail.errors.title", { count: props.errors.length })}
        </Text>
      </View>
      {props.errors.map((error) => {
        const { where, message } = splitError(props.file, error);
        return (
          <View key={error} style={{ gap: 2, paddingLeft: 23 }}>
            {where ? <Text selectable style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>{where}</Text> : null}
            <Text selectable style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 18 }}>
              {message}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

/** Longest tab label made from an input, before it is cut with an ellipsis. */
const INPUT_LABEL_MAX = 24;

/**
 * A run's tab label: the name its manager gave it, else its first text input's first line,
 * else its short id. A batch: its stage's name and short id.
 */
function runLabel(run: Run, t: Tr): string {
  const id = run.id.replace(/^run_/, "");
  if (run.batch) return `${batchName(run, t)} · ${id}`;
  if (run.name) return run.name;
  const text = Object.values(run.inputs).find((value): value is string => typeof value === "string" && value.trim() !== "");
  if (!text) return id;
  const line = text.trim().split("\n")[0]!.trim();
  return line.length > INPUT_LABEL_MAX ? `${line.slice(0, INPUT_LABEL_MAX - 1).trimEnd()}…` : line;
}

function toneColor(theme: Theme, tone: RunTone): string {
  switch (tone) {
    case "waiting":
      return semanticColor(theme, "waiting");
    case "running":
      return semanticColor(theme, "running");
    case "dependency":
      return semanticColor(theme, "dependency");
    case "paused":
      return semanticColor(theme, "paused");
    case "failed":
    case "canceled":
      return semanticColor(theme, tone);
    case "done":
      return semanticColor(theme, "done");
    case "seen":
      return theme.colors.foregroundMuted;
  }
}

/** The run tabs' last item: runs without a tab (finished and opened, over a day old, or past MAX_TABS), newest first. */
function HistoryMenu(props: { theme: Theme; runs: Run[]; readRuns: string[]; onSelect(run: Run): void }) {
  const { theme } = props;
  const { t, locale } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState<string | null>(null);
  return (
    <View style={{ zIndex: open ? 30 : 0 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("detail.history.label", { count: props.runs.length })}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={{ flexDirection: "row", alignItems: "center", gap: 4, borderRadius: 10, borderWidth: 1, borderColor: theme.colors.border, paddingLeft: 8, paddingRight: 5, paddingVertical: 2 }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("detail.history.title", { count: props.runs.length })}</Text>
        <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
      </Pressable>
      {open ? (
        <View
          accessibilityRole="menu"
          style={{
            position: "absolute",
            top: 26,
            left: 0,
            minWidth: 240,
            maxWidth: 360,
            maxHeight: 320,
            padding: 4,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            elevation: 6,
          }}
        >
          <ScrollView>
            {props.runs.map((run) => {
              const tone = runTone(run, isRead(run, props.readRuns));
              return (
                <Pressable
                  key={run.id}
                  accessibilityRole="menuitem"
                  accessibilityLabel={t("detail.history.item", { label: runLabel(run, t), status: t(`detail.status.${run.status}`) })}
                  onPress={() => {
                    setOpen(false);
                    props.onSelect(run);
                  }}
                  onHoverIn={() => setHover(run.id)}
                  onHoverOut={() => setHover((current) => (current === run.id ? null : current))}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 6,
                    backgroundColor: hover === run.id ? theme.colors.surface1 : "transparent",
                  }}
                >
                  <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: toneColor(theme, tone) }} />
                  <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground, fontSize: 12 }}>
                    {runLabel(run, t)}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{new Date(run.createdAt).toLocaleDateString(locale)}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

/**
 * The card's runs as one dot per status, left of Start, most urgent first, with a count when
 * more than one: yellow and pulsing while a gate waits, blue and pulsing while running, red when
 * failed, slate gray when canceled, green when done and not yet opened, grey once opened. The row keeps its
 * width however many runs there are. Pressing a dot opens the card on that status's first run.
 */
function RunDots(props: { theme: Theme; runs: Run[]; readRuns: string[]; onOpen(run: Run): void }) {
  const groups = dotGroups(props.runs, props.readRuns);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginRight: 4 }}>
      {groups.map((group) => (
        <RunDot key={group.tone} theme={props.theme} group={group} onPress={() => props.onOpen(group.runs[0]!)} />
      ))}
    </View>
  );
}

function RunDot(props: { theme: Theme; group: DotGroup; onPress(): void }) {
  const { theme, group } = props;
  const { t } = useTranslation(messages);
  const reduceMotion = useReduceMotion();
  const pulsing = group.pulsing && !reduceMotion;
  const color = toneColor(theme, group.tone);
  const pulse = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (!pulsing) {
      pulse.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.3, duration: 800, useNativeDriver: false }),
        Animated.timing(pulse, { toValue: 1, duration: 800, useNativeDriver: false }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulsing, pulse]);
  const count = group.runs.length;
  const label = t("detail.dot.label", { count, tone: t(`detail.tone.${group.tone}`) });
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} hitSlop={6} onPress={props.onPress} style={{ flexDirection: "row", alignItems: "center", gap: 3, padding: 3 }}>
      <View style={{ width: 10, height: 10, alignItems: "center", justifyContent: "center" }}>
        {pulsing ? (
          <Animated.View
            style={{
              position: "absolute",
              width: 10,
              height: 10,
              borderRadius: 5,
              backgroundColor: color,
              opacity: pulse.interpolate({ inputRange: [0.3, 1], outputRange: [0.15, 0.45] }),
              transform: [{ scale: pulse.interpolate({ inputRange: [0.3, 1], outputRange: [1.6, 1] }) }],
            }}
          />
        ) : null}
        <Animated.View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color, opacity: pulsing ? pulse.interpolate({ inputRange: [0.3, 1], outputRange: [0.6, 1] }) : 1 }} />
      </View>
      {count > 1 ? <Text style={{ color, fontSize: 11, fontVariant: ["tabular-nums"] }}>{count}</Text> : null}
    </Pressable>
  );
}
