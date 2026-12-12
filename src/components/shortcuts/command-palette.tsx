'use client';

import { isPtyHarness } from '@exawatt/core';

import {
  Fragment,
  useState,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useCallback,
  useRef,
  type ReactNode,
} from 'react';
import { useLatestRequest } from '@/hooks/use-latest-request';
import { readBridge, readRetry, reportFailure } from '@/lib/bridge';
import { useCommandRunner } from './use-command-runner';
import { useRouter } from 'next/navigation';
import {
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandShortcut,
  CommandSeparator,
} from '@/components/ui/command';
import { shortcutRegistry, formatShortcutKeys } from '@/lib/shortcuts';
import {
  commandVerbCapabilities,
  commandVerbOffered,
  getCommandVerb,
} from '@exawatt/core';
import {
  resumableAgentsNoun,
  SESSION_RESUME_SCOPE_LABEL,
} from '@exawatt/ui-model';
import { resolvedDistribution } from '@/lib/distribution/resolved';
import {
  SquareTerminal,
  Settings,
  HelpCircle,
  LayoutPanelTop,
  Milestone,
  Palette,
  BellRing,
  Map as MapIcon,
  FolderOpen,
  LogIn,
  History,
  RotateCw,
  RotateCcw,
  MessageSquarePlus,
  Bug,
  Lightbulb,
  Gauge,
  Building2,
  Check,
  Cloud,
  Laptop,
  MonitorPlay,
  Waypoints,
  Shapes,
  Trophy,
  ListRestart,
  type LucideIcon,
} from 'lucide-react';
import {
  requestSessionJump,
  requestOpenProject,
  requestProjectPicker,
  requestAgentComposer,
  JUMP_ATTENTION_EVENT,
  RESUME_PARKED_SCOPE_EVENT,
  REOPEN_CLOSED_EVENT,
  OPEN_ROADMAP_EVENT,
} from '@/components/workspace/session-jump';
import { useCommandSubjects } from '@/components/workspace/command-subjects';
import {
  describeCommandTarget,
  PALETTE_TARGET_COMMAND_IDS,
  paletteTargetCommands,
  resolveTargetCommands,
  type CommandTarget,
  type ResolvedTargetCommand,
} from '@/components/workspace/target-commands';
import {
  useWorkspaceCommandAvailability,
  type CommandAvailability,
} from '@/components/workspace/workspace-command-availability';
import {
  buildSessionRows,
  extractRecentProjects,
} from '@/components/workspace/switcher-rows';
import type {
  SessionRow,
  SessionRowStatus,
  RecentProject,
} from '@/components/workspace/switcher-rows';
import {
  commandPaletteSurfaces,
  resolveSurfaceHref,
  type NavigationSurface,
} from '@/components/nav/surfaces';
import { AgentSourceMark } from '@/components/workspace/agent-source-mark';
import { agentSourceIdentity } from '@/components/workspace/agent-source-identity';
import { SessionSwitcherIdentity } from '@/components/workspace/session-switcher-identity';
import {
  AttentionMarker,
  SESSION_GLYPH_LABEL,
  SessionStatusGlyph,
} from '@/components/workspace/status-glyphs';
import { STATUS_LIGHT_META, StatusLight } from '@/components/status-light';
import { useOptionalProductFeedback } from '@/components/feedback/product-feedback-provider';
import {
  requestQuickFeedback,
  type QuickFeedbackKind,
} from '@/components/feedback/quick-feedback-events';
import { listProjects } from '@/lib/projects/registry';
import type { Project } from '@/lib/projects/registry';
import { projectFolderOnThisMachine } from '@/lib/projects/project-folder';
import { useOptionalWorkspaceTenancy } from '@/lib/tenancy/tenancy-provider';
import { DEMO_WORKSPACE_ID } from '@/lib/tenancy/workspace-scope';
import { demoSessionRows } from '@/lib/demo-workspace/model';
import { HUD } from '@/components/hud';
import type { ShortcutKeys } from '@/types/shortcuts';
import type { CommandAltitude } from '@/components/nav/command-altitude';
import { useShortcutRegistryVersion } from './use-effective-shortcut';
import { useCommandNavigation } from '@/components/nav/command-navigation-provider';
import { useAppearance } from '@/components/appearance/appearance-provider';
import {
  BUILT_IN_THEME_IDS,
  ThemePickerCommand,
} from '@/components/appearance/theme-picker-command';
import { selectManualTheme } from '@/lib/appearance/selection';
import {
  buildWorkspacePaletteRows,
  type WorkspacePaletteRow,
} from './workspace-palette-rows';
import {
  rankRecents,
  readPaletteUses,
  recordPaletteUse,
} from './palette-recents';
import { paletteFilter, paletteValue } from './palette-filter';
import {
  PALETTE_GROUPS,
  paletteGroup,
  paletteGroupMayLand,
  type PaletteGroupId,
} from './palette-groups';
import {
  commandPaletteConfigurationKey,
  commandPaletteConfigurationRequest,
  commandPaletteLaunchConfigurations,
  type CommandPaletteLaunchConfiguration,
} from './command-palette-launch-configurations';
import type { ClosedSessionEntry } from '@exawatt/core/desktop-bridge';

/** Shared live-status language with palette-specific HUD colors. */
const STATUS_META: Record<SessionRowStatus, { label: string; color: string }> =
  {
    fault: { label: 'error', color: STATUS_LIGHT_META.fault.color },
    'needs-you': {
      label: 'needs you',
      color: STATUS_LIGHT_META['needs-you'].color,
    },
    working: {
      label: SESSION_GLYPH_LABEL.working,
      color: STATUS_LIGHT_META.active.color,
    },
    done: {
      label: SESSION_GLYPH_LABEL.done,
      color: STATUS_LIGHT_META.result.color,
    },
    fresh: {
      label: SESSION_GLYPH_LABEL.fresh,
      color: STATUS_LIGHT_META.off.color,
    },
    quiet: {
      label: SESSION_GLYPH_LABEL.quiet,
      color: STATUS_LIGHT_META.off.color,
    },
    exited: { label: 'exited', color: HUD.textDim },
  };

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onActionPendingChange?: (pending: boolean) => void;
  onOpenHelpModal: () => void;
  /** Ranked Project selector output. Persistence remains outside the palette. */
  launchConfigurations?: readonly CommandPaletteLaunchConfiguration[];
}

interface CommandItem {
  id: string;
  label: string;
  /** cmdk value: primary display name + unique suffix (`paletteValue`) */
  value: string;
  /** auxiliary search terms — cmdk's `keywords`, scored below name bands */
  keywords?: string[];
  shortcut?: ShortcutKeys;
  icon: React.ComponentType<{ className?: string }>;
  onSelect: () => void;
  availability?: CommandAvailability;
  /** Muted trailing note (e.g. `Coming soon` on a preview surface). Rendered
   *  only when there is no shortcut to show. */
  note?: string;
}

/** Row ids for the verbs whose palette coverage the manifest declares: the
 *  row id is read from the declaration, so renaming one here cannot silently
 *  break the join the contract test makes. */
const verbRow = (verbId: string): string => {
  const verb = getCommandVerb(verbId);
  if (verb.palette === null) {
    throw new Error(
      `Command verb ${verbId} declares no palette row: ${verb.paletteDiscoverability}`
    );
  }
  return verb.palette.rowId;
};

/** Workspace-wide verbs. A verb that acts on a tab, a Project or a terminal
 *  is not listed here: it is a target command (`target-commands.ts`), and ⌘K
 *  renders it in the group for its target, exactly as a right-click does. */
const WORKSPACE_PALETTE_ROW_ID = {
  jump: verbRow('workspace-jump-attention'),
  resumeScope: verbRow('workspace-resume-scope'),
  roadmap: verbRow('workspace-roadmap'),
} as const;

const ACTION_PALETTE_ROW_ID = {
  theme: 'action-change-theme',
  feedback: verbRow('quick-feedback'),
  feedbackBug: 'action-feedback-bug',
  feedbackIdea: 'action-feedback-idea',
  help: verbRow('help-modal'),
} as const;

/** Every row id ⌘K can render: its own workspace and action rows, and every
 *  target command it lists for a selected target. The command-verb contract
 *  test joins the manifest's declared rows against it, so a verb that claims a
 *  palette row and never renders one fails the build. */
export const STATIC_PALETTE_ROW_IDS: ReadonlySet<string> = new Set([
  ...Object.values(WORKSPACE_PALETTE_ROW_ID),
  ...Object.values(ACTION_PALETTE_ROW_ID),
  ...PALETTE_TARGET_COMMAND_IDS,
]);

/** The palette group a target's commands render in. */
const SUBJECT_GROUP: Record<
  CommandTarget['kind'],
  'subject-tab' | 'subject-project' | 'subject-terminal'
> = {
  session: 'subject-tab',
  coworker: 'subject-tab',
  project: 'subject-project',
  terminal: 'subject-terminal',
};

/** palette icon per manifest surface — the manifest stays render-free */
const SURFACE_ICONS: Record<NavigationSurface['id'], LucideIcon> = {
  terminal: SquareTerminal,
  sessions: LayoutPanelTop,
  spatial: MapIcon,
  settings: Settings,
  consumption: Gauge,
  organization: Building2,
  cloud: Cloud,
  coordination: Waypoints,
  'agent-types': Shapes,
  leaderboard: Trophy,
};

const WORKSPACE_ICONS = {
  personal: Laptop,
  demo: MonitorPlay,
  organization: Building2,
} as const;

export function CommandPalette({
  open,
  onOpenChange,
  onActionPendingChange,
  onOpenHelpModal,
  launchConfigurations: suppliedLaunchConfigurations,
}: CommandPaletteProps) {
  const router = useRouter();
  const { navigateCommandSurface, activateCommandAltitude } =
    useCommandNavigation();
  const shortcutVersion = useShortcutRegistryVersion();
  const workspaceAvailability = useWorkspaceCommandAvailability();
  const newProjectShortcut = shortcutRegistry.getEffectiveKeys(
    'workspace-new-project'
  );
  const [search, setSearch] = useState('');
  // The results list must never open a new query mid-scroll: ranking moves
  // the best group to the top, and a scroll position left over from an
  // earlier keystroke can hide the selected first row above the fold.
  const listRef = useRef<HTMLDivElement | null>(null);
  const { runCommand, setFailure, notice } = useCommandRunner();
  const reads = useLatestRequest();
  const [sessionsFailed, setSessionsFailed] = useState(false);
  const [closedFailed, setClosedFailed] = useState(false);
  // A selection can only run after Radix restores focus. The deadline
  // cancels a lost handoff, never guesses when a normal animation ends.
  const [pendingAction, setPendingAction] = useState<{
    run: () => unknown;
  } | null>(null);
  const held = useRef<typeof pendingAction>(null);
  const searchAndRescroll = useCallback((value: string) => {
    setSearch(value);
    listRef.current?.scrollTo?.({ top: 0 });
  }, []);
  // live sessions for the switcher (S2) — desktop app only, fetched fresh
  // each time the palette opens
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  // known Projects from the durable registry (S5) — browse/open one even with
  // no live session; fetched fresh each time the palette opens
  const [projects, setProjects] = useState<Project[]>([]);
  // local recency record (D8): Projects from the persisted layout, so a
  // Project with no open tabs — or an unreachable registry — stays reachable
  const [recents, setRecents] = useState<RecentProject[]>([]);
  // the registry read failed (signed out / offline): say so instead of
  // silently rendering an empty group
  const [registryFailed, setRegistryFailed] = useState(false);
  // workspace verbs only make sense where the workspace is (S3): sampled
  // when the palette opens
  const [onWorkspaceRoute, setOnWorkspaceRoute] = useState(false);
  // surface-contextual verbs (D9): sampled when the palette opens
  const [onSpatialRoute, setOnSpatialRoute] = useState(false);
  // frecency-ranked ids for the Recent group (D9)
  const [recentIds, setRecentIds] = useState<string[]>([]);
  // Recently-closed Sessions (D23): soft-closed tabs stay reopenable here
  const [closedSessions, setClosedSessions] = useState<ClosedSessionEntry[]>(
    []
  );
  const {
    preferences: appearancePreferences,
    resolved: resolvedAppearance,
    previewTheme: previewAppearanceTheme,
    cancelPreview,
    commitPreferences: commitAppearancePreferences,
  } = useAppearance();
  const [paletteMode, setPaletteMode] = useState<'commands' | 'themes'>(
    'commands'
  );
  // The cursor, controlled (cmdk's own contract for a controlled `value`).
  // cmdk selects the first row it registers and then keeps that row as
  // later rows arrive, so on an empty query the palette would open on
  // "Go to Agent" and leave the Sessions that load a few milliseconds later
  // sitting above it. The opening-highlight effect re-targets the cursor as
  // rows arrive, until the operator moves it himself.
  const [rowValue, setRowValue] = useState('');
  const userNavigated = useRef(false);
  const [themeValue, setThemeValue] = useState('');
  const [committedThemeId, setCommittedThemeId] = useState('');
  const [themeSaving, setThemeSaving] = useState(false);
  const [themeError, setThemeError] = useState<string | null>(null);
  const previewOwned = useRef(false);
  const inElectron = typeof window !== 'undefined' && !!window.electron?.pty;
  // Capability-gated verbs (feedback) render only where the distribution
  // contract configures the service; a row that could never do anything is
  // not offered rather than listed and dead.
  const capabilities = useMemo(
    () => commandVerbCapabilities(resolvedDistribution()),
    []
  );
  // Demo tenant (ENG-027 W2): the palette lists the demo Workspace's
  // Sessions and drops every verb that reaches Personal truth or a PTY —
  // launching, shells, Projects, reopen. Demo tabs cannot spawn a process.
  const tenancy = useOptionalWorkspaceTenancy();
  const inDemoTenant =
    (tenancy?.hydrated ?? false) &&
    tenancy?.activeWorkspace.id === DEMO_WORKSPACE_ID;
  const personalVerbs = inElectron && !inDemoTenant;
  const workspaceVerbs = inElectron || inDemoTenant;
  const launchConfigurations = useMemo(
    () => commandPaletteLaunchConfigurations(suppliedLaunchConfigurations),
    [suppliedLaunchConfigurations]
  );

  // Reset search AND session rows when closing — stale rows on reopen can
  // list dead sessions or wrong statuses until the refetch lands, and Enter
  // on one would silently do nothing
  // Each open starts the opening-highlight rule over.
  useEffect(() => {
    if (!open) return;
    userNavigated.current = false;
    setRowValue('');
  }, [open]);

  const releasePreview = useEffectEvent(() => {
    if (previewOwned.current) {
      previewOwned.current = false;
      cancelPreview();
    }
  });
  useEffect(() => {
    if (!open) {
      releasePreview();
      setPaletteMode('commands');
      setThemeValue('');
      setCommittedThemeId('');
      setThemeError(null);
      setSearch('');
      setSessions([]);
      setProjects([]);
      setRecents([]);
      setClosedSessions([]);
      setRegistryFailed(false);
    }
  }, [open]);

  useEffect(() => () => releasePreview(), []);

  useEffect(() => {
    setSessionsFailed(false);
    setClosedFailed(false);
    if (!open) return;
    setOnWorkspaceRoute(window.location.pathname.startsWith('/workspace'));
    setOnSpatialRoute(window.location.pathname.startsWith('/fleet/spatial'));
    setRecentIds(rankRecents(readPaletteUses(), Date.now()));
    if (inDemoTenant) {
      // demo Sessions through the same row shape; no PTY, no registry
      setSessions(demoSessionRows());
      return;
    }
    const pty = window.electron?.pty;
    if (!pty) return;
    const ticket = reads.begin();
    const activeRetry = readRetry();
    const closedRetry = readRetry();
    const loadActive = async () => {
      const workspace = window.electron?.workspace;
      const [list, layout] = await Promise.all([
        readBridge('palette.sessions', () => pty.list()),
        workspace ? readBridge('palette.layout', () => workspace.load()) : null,
      ]);
      if (!ticket.current) return;
      if (
        list.status !== 'answered' ||
        (layout && layout.status !== 'answered')
      ) {
        setSessionsFailed(true);
        activeRetry.schedule(() => void loadActive());
        return;
      }
      setSessionsFailed(false);
      setSessions(buildSessionRows(list.value, layout?.value ?? null));
      setRecents(extractRecentProjects(layout?.value ?? null));
    };
    const loadClosed = async () => {
      if (!pty.closedSessions) return;
      const closed = await readBridge('palette.closedSessions', () =>
        pty.closedSessions()
      );
      if (!ticket.current) return;
      setClosedFailed(closed.status !== 'answered');
      if (closed.status === 'answered')
        setClosedSessions(closed.value.slice(0, 8));
      else closedRetry.schedule(() => void loadClosed());
    };
    void loadActive();
    void loadClosed();
    // Durable Projects may be unavailable independently of the local list.
    void listProjects()
      .then(p => {
        if (ticket.current) setProjects(p);
      })
      .catch(() => {
        if (ticket.current) setRegistryFailed(true);
      });
    return () => {
      reads.invalidate();
      activeRetry.reset();
      closedRetry.reset();
    };
  }, [open, inDemoTenant, reads]);

  const handleSelect = useCallback(
    (callback: () => unknown) => {
      setPendingAction(current => current ?? { run: callback });
      onActionPendingChange?.(true);
      onOpenChange(false);
    },
    [onOpenChange, onActionPendingChange]
  );
  const finishSelection = useCallback(() => {
    if (!pendingAction || held.current !== pendingAction) return;
    held.current = null;
    setPendingAction(null);
    onActionPendingChange?.(false);
    runCommand('palette.execute', pendingAction.run);
  }, [onActionPendingChange, pendingAction, runCommand]);
  const releaseHandoff = useEffectEvent(() => onActionPendingChange?.(false));
  useLayoutEffect(() => {
    held.current = pendingAction;
  }, [pendingAction]);
  useEffect(() => {
    if (!pendingAction) return;
    const deadline = setTimeout(() => {
      if (held.current !== pendingAction) return;
      held.current = null;
      setPendingAction(null);
      releaseHandoff();
      reportFailure('palette.handoff');
      setFailure('handoff');
    }, 5_000);
    return () => clearTimeout(deadline);
  }, [pendingAction, setFailure]);
  useEffect(
    () => () => {
      held.current = null;
      releaseHandoff();
    },
    []
  );
  const workspaceRows = useMemo(
    () =>
      tenancy?.hydrated
        ? buildWorkspacePaletteRows(
            tenancy.workspaces,
            tenancy.activeWorkspace.id
          )
        : [],
    [tenancy]
  );
  const selectWorkspace = useCallback(
    (row: WorkspacePaletteRow) => {
      if (!tenancy) return;
      handleSelect(() => {
        if (row.action === 'switch') {
          tenancy.switchWorkspace(row.workspace.id);
          return;
        }
        if (row.action === 'open-preview' && row.workspace.href) {
          navigateCommandSurface(row.workspace.href);
        }
      });
    },
    [handleSelect, navigateCommandSurface, tenancy]
  );

  const enterThemePicker = useCallback(() => {
    setPaletteMode('themes');
    setSearch('');
    setThemeError(null);
    setThemeValue(resolvedAppearance.themeId);
    setCommittedThemeId(resolvedAppearance.themeId);
  }, [resolvedAppearance.themeId]);

  const previewTheme = useCallback(
    (themeId: string) => {
      if (!BUILT_IN_THEME_IDS.has(themeId) || themeSaving) return;
      setThemeValue(themeId);
      setThemeError(null);
      previewOwned.current = true;
      previewAppearanceTheme(themeId);
    },
    [previewAppearanceTheme, themeSaving]
  );

  const commitTheme = useCallback(
    async (themeId: string) => {
      if (!BUILT_IN_THEME_IDS.has(themeId) || themeSaving) return;
      setThemeSaving(true);
      setThemeError(null);
      try {
        await commitAppearancePreferences(
          selectManualTheme(appearancePreferences, themeId)
        );
        previewOwned.current = false;
        setPaletteMode('commands');
        onOpenChange(false);
      } catch {
        setThemeError('Theme could not be saved. Try again.');
      } finally {
        setThemeSaving(false);
      }
    },
    [
      appearancePreferences,
      commitAppearancePreferences,
      onOpenChange,
      themeSaving,
    ]
  );

  const handlePaletteOpenChange = useCallback(
    (next: boolean) => {
      if (!next && previewOwned.current) {
        previewOwned.current = false;
        cancelPreview();
      }
      onOpenChange(next);
    },
    [cancelPreview, onOpenChange]
  );

  /** switcher/launch requests land in the workspace: instantly when it is
   *  mounted (live event), or on mount after navigation (pending slot) */
  const inWorkspace = () => window.location.pathname.startsWith('/workspace');
  const openSession = useCallback(
    (id: string) =>
      handleSelect(() => {
        requestSessionJump(id);
        if (!inWorkspace()) navigateCommandSurface('/workspace');
      }),
    [handleSelect, navigateCommandSurface]
  );
  const openLaunchConfiguration = useCallback(
    (configuration: CommandPaletteLaunchConfiguration) =>
      handleSelect(() => {
        requestAgentComposer(commandPaletteConfigurationRequest(configuration));
        if (!inWorkspace()) navigateCommandSurface('/workspace');
      }),
    [handleSelect, navigateCommandSurface]
  );
  /** open a known Project (⌘K Projects): if its directory is missing on this
   *  machine (a synced Project from another machine), the chooser's own
   *  Locate finds it; then the workspace activates it without spawning */
  const openProject = useCallback(
    (p: Project) =>
      handleSelect(async () => {
        if (!p.root_path) return;
        const dir = await projectFolderOnThisMachine({
          registryId: p.id,
          name: p.name,
          rootPath: p.root_path,
        });
        if (!dir) return;
        requestOpenProject(dir);
        if (!inWorkspace()) navigateCommandSurface('/workspace');
      }),
    [handleSelect, navigateCommandSurface]
  );
  /** open a Project known only from the local recency record (registry
   *  unreachable or the row predates it) — same open path, no re-bind step */
  const openRecentProject = useCallback(
    (dir: string) =>
      handleSelect(() => {
        requestOpenProject(dir);
        if (!inWorkspace()) navigateCommandSurface('/workspace');
      }),
    [handleSelect, navigateCommandSurface]
  );
  /** open the Project chooser — the palette twin of ⌘N */
  const addProject = useCallback(
    () =>
      handleSelect(() => {
        requestProjectPicker();
        if (!inWorkspace()) navigateCommandSurface('/workspace');
      }),
    [handleSelect, navigateCommandSurface]
  );

  /** surface-contextual verb (D9): flip the spatial projection in place */
  const toggleProjection = useCallback(
    () =>
      handleSelect(() => {
        const params = new URLSearchParams(window.location.search);
        const next =
          params.get('projection') === 'fixed-angle'
            ? 'top-down'
            : 'fixed-angle';
        params.set('projection', next);
        router.push(`${window.location.pathname}?${params.toString()}`);
      }),
    [handleSelect, router]
  );

  /** workspace verbs (S3): the palette is the discoverable face of the
   *  ⌘-chords — each row fires the same event the chord does */
  const dispatch = useCallback(
    (event: string) =>
      handleSelect(() => window.dispatchEvent(new CustomEvent(event))),
    [handleSelect]
  );
  const workspaceItems = useMemo<
    Array<CommandItem & { demoAvailable?: boolean }>
  >(() => {
    void shortcutVersion;
    // Relaunch recovery is CONTEXTUAL (ENG-016 D36/D47): with nothing parked
    // these rows are absent, not greyed. A disabled "Resume" would appear on
    // every ⌘K in a healthy fleet and teach the operator to ignore the one
    // row that matters for the ten seconds after a relaunch. Both names lead
    // with "Resume" so the D48 name-prefix band ranks the verb over a fuzzy
    // Session hit, and the scope row names the exact scope the recovery
    // bar's one-click control would use — never a second recovery model.
    // Its words come from the lifecycle owner (ENG-015 S6.4), so the row
    // says "paused" only when every Agent it counts is Paused on its own tab,
    // and otherwise names the action (BUG-185).
    const resumeScope = workspaceAvailability.resumeScope;
    const resumeScopeLabel =
      resumeScope === null
        ? null
        : resumeScope.kind === 'project'
          ? `Resume ${resumableAgentsNoun(resumeScope.agents)} in ${resumeScope.projectName}`
          : `${SESSION_RESUME_SCOPE_LABEL.all} ${resumableAgentsNoun(resumeScope.agents)}`;
    const resumeKeywords = [
      'resume',
      'restart',
      'relaunch',
      'recover',
      'parked',
      'paused',
      'stopped',
      'wake',
      'agent',
    ];
    return [
      ...(resumeScopeLabel !== null
        ? [
            {
              id: WORKSPACE_PALETTE_ROW_ID.resumeScope,
              label: resumeScopeLabel,
              value: paletteValue(
                resumeScopeLabel,
                WORKSPACE_PALETTE_ROW_ID.resumeScope
              ),
              keywords: [
                ...resumeKeywords,
                'all',
                'project',
                'fleet',
                'everything',
              ],
              shortcut: shortcutRegistry.getEffectiveKeys(
                'workspace-resume-scope'
              ),
              icon: ListRestart,
              onSelect: () => dispatch(RESUME_PARKED_SCOPE_EVENT),
            },
          ]
        : []),
      {
        id: WORKSPACE_PALETTE_ROW_ID.jump,
        label: 'Jump to the Session needing you',
        value: paletteValue(
          'Jump to the Session needing you',
          WORKSPACE_PALETTE_ROW_ID.jump
        ),
        keywords: ['jump', 'attention', 'needs you', 'blocked', 'waiting'],
        shortcut: shortcutRegistry.getEffectiveKeys('workspace-jump-attention'),
        icon: BellRing,
        availability: workspaceAvailability.commands['jump-attention'],
        onSelect: () => dispatch(JUMP_ATTENTION_EVENT),
      },
      {
        id: WORKSPACE_PALETTE_ROW_ID.roadmap,
        label: 'Open the roadmap and agent chatter',
        value: paletteValue(
          'Open the roadmap and agent chatter',
          WORKSPACE_PALETTE_ROW_ID.roadmap
        ),
        keywords: [
          'roadmap',
          'chatter',
          'agent messages',
          'plan',
          'queue',
          'milestones',
          'next up',
          'shipped',
          'blocked',
          'sessions',
        ],
        shortcut: shortcutRegistry.getEffectiveKeys('workspace-roadmap'),
        icon: Milestone,
        availability: workspaceAvailability.commands['open-roadmap'],
        onSelect: () => dispatch(OPEN_ROADMAP_EVENT),
      },
    ];
  }, [dispatch, shortcutVersion, workspaceAvailability]);
  // Target commands (`target-commands.ts`): the same rows a right-click on
  // the selected Agent, its Project or its terminal shows, resolved for the
  // subjects the workspace on screen publishes.
  const commandSubjects = useCommandSubjects();
  const subjectGroups = useMemo(() => {
    void shortcutVersion;
    if (!workspaceVerbs || !onWorkspaceRoute) return [];
    const facts = commandSubjects.scope?.facts ?? null;
    return commandSubjects.subjects.flatMap(target => {
      const rows = paletteTargetCommands(
        resolveTargetCommands(target, commandSubjects.scope)
      );
      if (rows.length === 0) return [];
      const { kind, name } = describeCommandTarget(target, facts);
      return [
        {
          id: SUBJECT_GROUP[target.kind],
          heading: target.kind === 'terminal' ? kind : `${kind} · ${name}`,
          name,
          rows,
        },
      ];
    });
  }, [commandSubjects, onWorkspaceRoute, shortcutVersion, workspaceVerbs]);
  const runTargetCommand = useCallback(
    (row: ResolvedTargetCommand) => {
      const run = row.run;
      if (!run || row.disabledReason !== null) return;
      recordPaletteUse(row.id);
      handleSelect(run);
    },
    [handleSelect]
  );

  const tenantWorkspaceItems = useMemo(
    () =>
      inDemoTenant
        ? workspaceItems.filter(item => item.demoAvailable)
        : workspaceItems,
    [inDemoTenant, workspaceItems]
  );

  // Navigation rows derive from the manifest (ENG-016 D8): route presentation
  // and palette discovery are independent, so public product destinations can
  // remain commandable without becoming app surfaces.
  const surfaceItem = useCallback(
    (s: NavigationSurface): CommandItem => {
      void shortcutVersion;
      const shortcutId =
        s.routeClass === 'app'
          ? (s.gestureShortcutId ?? s.shortcutId)
          : undefined;
      return {
        id: `nav-${s.id}`,
        label: `Go to ${s.name}`,
        // Value is the surface's NAME (plus a unique suffix): the ranking
        // filter's structural bands score exact/prefix/word matches on the
        // name above every fuzzy hit. Aux terms ride in `keywords`; "go" is
        // one of them so typing the verb lists navigation, and the filter
        // separately re-scores "go to X" phrasings with the verb stripped.
        value: paletteValue(s.name, `nav-${s.id}`),
        keywords: ['go', ...s.keywords],
        icon: SURFACE_ICONS[s.id],
        shortcut: shortcutId
          ? shortcutRegistry.getEffectiveKeys(shortcutId)
          : undefined,
        // Preview surfaces navigate for real — the row executes — but say
        // what the reader will find (ENG-026 N0). `announced` never appears
        // here at all: a palette entry that cannot execute is a worse lie
        // than a muted button.
        note: s.readiness === 'preview' ? 'Coming soon' : undefined,
        onSelect: () =>
          handleSelect(() => {
            if (s.routeClass === 'app' && s.tier === 'spine') {
              activateCommandAltitude(s.id as CommandAltitude);
            } else {
              navigateCommandSurface(resolveSurfaceHref(s));
            }
          }),
      };
    },
    [
      activateCommandAltitude,
      handleSelect,
      navigateCommandSurface,
      shortcutVersion,
    ]
  );
  const navigationItems = useMemo<CommandItem[]>(
    () => commandPaletteSurfaces().map(surfaceItem),
    [surfaceItem]
  );
  // Quick feedback (ENG-025 F1): the palette is the discoverable face of
  // ⌘⇧F; each kind-specific verb opens the same capture bar pre-set.
  const feedback = useOptionalProductFeedback();
  const feedbackAuthed = feedback?.isAuthenticated ?? false;
  const actionItems = useMemo<CommandItem[]>(() => {
    void shortcutVersion;
    const feedbackOffered = commandVerbOffered(
      getCommandVerb('quick-feedback'),
      capabilities
    );
    // Offered but signed out: the row stays, disabled, and says why. Not
    // offered at all: no row.
    const feedbackAvailability: CommandAvailability | undefined = feedbackAuthed
      ? undefined
      : { available: false, reason: 'Sign in required' };
    const feedbackVerb = (
      id: string,
      label: string,
      keywords: string[],
      icon: LucideIcon,
      kind: QuickFeedbackKind,
      withShortcut: boolean
    ): CommandItem => ({
      id,
      label,
      value: paletteValue(label, id),
      keywords,
      icon,
      shortcut: withShortcut
        ? shortcutRegistry.getEffectiveKeys('quick-feedback')
        : undefined,
      availability: feedbackAvailability,
      onSelect: () => handleSelect(() => requestQuickFeedback(kind)),
    });
    return [
      {
        id: ACTION_PALETTE_ROW_ID.theme,
        label: 'Change theme…',
        value: paletteValue('Change theme…', ACTION_PALETTE_ROW_ID.theme),
        keywords: [
          'change',
          'theme',
          'appearance',
          'color',
          'scheme',
          'preset',
          'light',
          'dark',
        ],
        icon: Palette,
        onSelect: enterThemePicker,
      },
      ...(feedbackOffered
        ? [
            feedbackVerb(
              ACTION_PALETTE_ROW_ID.feedback,
              'Send feedback',
              ['send', 'feedback', 'comment', 'note', 'tell us'],
              MessageSquarePlus,
              'general',
              true
            ),
            feedbackVerb(
              ACTION_PALETTE_ROW_ID.feedbackBug,
              'Report a bug',
              ['report', 'bug', 'broken', 'issue', 'problem', 'wrong', 'crash'],
              Bug,
              'bug',
              false
            ),
            feedbackVerb(
              ACTION_PALETTE_ROW_ID.feedbackIdea,
              'Suggest an idea',
              [
                'suggest',
                'idea',
                'feature',
                'request',
                'enhancement',
                'improve',
                'wish',
              ],
              Lightbulb,
              'idea',
              false
            ),
          ]
        : []),
      {
        id: ACTION_PALETTE_ROW_ID.help,
        label: 'Keyboard Shortcuts',
        value: paletteValue('Keyboard Shortcuts', ACTION_PALETTE_ROW_ID.help),
        keywords: [
          'keyboard',
          'shortcuts',
          'help',
          'keys',
          'hotkeys',
          'cheat sheet',
        ],
        icon: HelpCircle,
        shortcut: shortcutRegistry.getEffectiveKeys('help-modal'),
        onSelect: () => handleSelect(onOpenHelpModal),
      },
    ];
  }, [
    capabilities,
    enterThemePicker,
    feedbackAuthed,
    handleSelect,
    onOpenHelpModal,
    shortcutVersion,
  ]);

  // Recent group (D9): resolve frecency ids against everything currently
  // offerable. Live sessions are excluded on purpose — the Sessions group
  // already ranks needs-you first.
  interface RecentCandidate {
    label: string;
    icon?: React.ComponentType<{ className?: string }>;
    launchConfiguration?: CommandPaletteLaunchConfiguration;
    color?: string;
    onSelect: () => void;
  }
  const recentRows = useMemo(() => {
    const candidates = new Map<string, RecentCandidate>();
    for (const item of [...navigationItems, ...actionItems]) {
      if (item.availability && !item.availability.available) continue;
      candidates.set(item.id, {
        label: item.label,
        icon: item.icon,
        onSelect: item.onSelect,
      });
    }
    // A tenant switch is never the opening highlight, and Recent renders
    // first, so a Workspaces row is not a Recent candidate (`palette-groups`).
    if (paletteGroupMayLand('workspaces')) {
      for (const row of workspaceRows) {
        if (row.action !== 'switch' && row.action !== 'open-preview') continue;
        candidates.set(row.id, {
          label: row.workspace.name,
          icon: WORKSPACE_ICONS[row.workspace.kind],
          onSelect: () => selectWorkspace(row),
        });
      }
    }
    if (inElectron && !inDemoTenant) {
      for (const configuration of launchConfigurations) {
        if (
          configuration.configuration.kind === 'shell' &&
          !workspaceAvailability.commands['launch-shell'].available
        ) {
          continue;
        }
        const key = commandPaletteConfigurationKey(configuration);
        candidates.set(`launch:${key}`, {
          label: configuration.label,
          launchConfiguration: configuration,
          onSelect: () => openLaunchConfiguration(configuration),
        });
      }
      for (const p of projects) {
        if (!p.root_path) continue;
        candidates.set(`project:${p.root_path}`, {
          label: p.name,
          color: p.color ?? undefined,
          onSelect: () => openProject(p),
        });
      }
      for (const r of recents) {
        if (candidates.has(`project:${r.dir}`)) continue;
        candidates.set(`project:${r.dir}`, {
          label: r.name,
          color: r.color,
          onSelect: () => openRecentProject(r.dir),
        });
      }
      if (onWorkspaceRoute) {
        for (const w of tenantWorkspaceItems) {
          if (w.availability && !w.availability.available) continue;
          candidates.set(w.id, {
            label: w.label,
            icon: w.icon,
            onSelect: w.onSelect,
          });
        }
      }
      for (const group of subjectGroups) {
        for (const row of group.rows) {
          if (row.disabledReason !== null || !row.run) continue;
          candidates.set(row.id, {
            label: `${row.label} · ${group.name}`,
            icon: row.icon,
            onSelect: () => handleSelect(row.run!),
          });
        }
      }
      if (onSpatialRoute) {
        candidates.set('spatial-projection', {
          label: 'Toggle projection (top-down ↔ angled)',
          icon: RotateCw,
          onSelect: toggleProjection,
        });
      }
    }
    return recentIds.flatMap(id => {
      const c = candidates.get(id);
      return c ? [{ id, ...c }] : [];
    });
  }, [
    navigationItems,
    actionItems,
    workspaceRows,
    selectWorkspace,
    inElectron,
    inDemoTenant,
    projects,
    recents,
    onWorkspaceRoute,
    onSpatialRoute,
    tenantWorkspaceItems,
    subjectGroups,
    handleSelect,
    launchConfigurations,
    openLaunchConfiguration,
    openProject,
    openRecentProject,
    toggleProjection,
    recentIds,
    workspaceAvailability,
  ]);

  /**
   * One node per group, keyed by the group model; `PALETTE_GROUPS` decides
   * the order they render in and which of them the opening highlight may
   * land on. A group that has nothing to offer right now is `null` and draws
   * neither heading nor separator.
   */
  const groupProps = (id: PaletteGroupId, heading?: string) => ({
    heading: heading ?? paletteGroup(id).heading,
    'data-palette-group': id,
    // the opening-highlight effect below reads this: only a landing group's
    // first row may be the cursor's opening position
    'data-palette-landing': paletteGroupMayLand(id) ? '' : undefined,
  });
  const subjectGroupNode = (
    id: 'subject-tab' | 'subject-project' | 'subject-terminal'
  ): ReactNode | null => {
    const group = subjectGroups.find(candidate => candidate.id === id);
    return group ? (
      <CommandGroup
        key={id}
        {...groupProps(id, group.heading)}
        data-palette-subject={id}
      >
        {group.rows.map(row => (
          <CommandItem
            key={row.id}
            value={paletteValue(row.label, row.id)}
            // found by what it does, never by why it is disabled (BUG-313)
            keywords={[...row.keywords]}
            disabled={row.disabledReason !== null || undefined}
            title={row.disabledReason ?? undefined}
            aria-label={row.accessibleLabel}
            data-command-id={row.id}
            onSelect={() => runTargetCommand(row)}
          >
            <row.icon className="mr-2 h-4 w-4 shrink-0" />
            <span className="truncate">{row.label}</span>
            {row.detail ? (
              <span className="ml-2 shrink-0 text-muted-foreground">
                {row.detail}
              </span>
            ) : null}
            {row.disabledReason ? (
              <CommandShortcut>{row.disabledReason}</CommandShortcut>
            ) : row.shortcut ? (
              <CommandShortcut>
                {formatShortcutKeys(row.shortcut)}
              </CommandShortcut>
            ) : row.note ? (
              <CommandShortcut>{row.note}</CommandShortcut>
            ) : null}
          </CommandItem>
        ))}
      </CommandGroup>
    ) : null;
  };
  const groupNodes: Record<PaletteGroupId, ReactNode | null> = {
    recent:
      !search && recentRows.length > 0 ? (
        <CommandGroup {...groupProps('recent')}>
          {recentRows.map(row => (
            <CommandItem
              key={`recent-use-${row.id}`}
              value={`recent ${row.id}`}
              data-command-id={row.id}
              onSelect={() => {
                recordPaletteUse(row.id);
                row.onSelect();
              }}
            >
              {row.icon ? (
                <row.icon className="mr-2 h-4 w-4" />
              ) : row.launchConfiguration?.configuration.kind === 'agent' ? (
                <AgentSourceMark
                  plate
                  source={row.launchConfiguration.configuration.source}
                  size={13}
                  className="mr-2"
                />
              ) : row.launchConfiguration?.configuration.kind === 'shell' ? (
                <SquareTerminal className="mr-2 h-4 w-4" />
              ) : row.color ? (
                <span
                  className="mr-2 inline-block h-3.5 w-[3px] shrink-0 rounded-full"
                  style={{ background: row.color }}
                />
              ) : (
                <History className="mr-2 h-4 w-4" />
              )}
              <span className="truncate">{row.label}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null,
    sessions:
      (inElectron || inDemoTenant) && sessions.length > 0 ? (
        <CommandGroup {...groupProps('sessions')}>
          {sessions.map(s => {
            const status = STATUS_META[s.status];
            return (
              <CommandItem
                key={s.id}
                value={paletteValue(s.title, s.id)}
                keywords={[
                  s.searchValue,
                  s.harness,
                  agentSourceIdentity(s.harness).label,
                  s.projectName,
                  ...(s.roadmapItemId ? [s.roadmapItemId] : []),
                  ...(s.subtitle ? [s.subtitle] : []),
                ]}
                onSelect={() => openSession(s.id)}
                data-session-id={s.id}
              >
                <span
                  className="mr-2 inline-block h-3.5 w-[3px] shrink-0 rounded-full"
                  style={{
                    background: s.color,
                    boxShadow: `0 0 5px ${s.color}`,
                  }}
                />
                {s.harness !== 'shell' && (
                  <AgentSourceMark
                    plate
                    source={s.harness}
                    size={12}
                    className="mr-1.5"
                  />
                )}
                <SessionSwitcherIdentity session={s} />
                <span
                  className="ml-3 inline-flex shrink-0 items-center gap-1.5 font-mono text-xs"
                  data-session-status={s.status}
                  style={{ color: status.color }}
                >
                  {s.status === 'needs-you' ? (
                    <AttentionMarker />
                  ) : s.status === 'fault' ? (
                    <StatusLight decorative size="compact" state="fault" />
                  ) : s.status !== 'exited' ? (
                    <SessionStatusGlyph state={s.status} />
                  ) : null}
                  <span>{status.label}</span>
                </span>
              </CommandItem>
            );
          })}
        </CommandGroup>
      ) : null,
    start: personalVerbs ? (
      <CommandGroup {...groupProps('start')}>
        {launchConfigurations.map(configuration => {
          const key = commandPaletteConfigurationKey(configuration);
          const snapshot = configuration.configuration;
          const shellUnavailable =
            snapshot.kind === 'shell' &&
            !workspaceAvailability.commands['launch-shell'].available;
          return (
            <CommandItem
              key={`launch-${key}`}
              value={paletteValue(configuration.label, `launch-${key}`)}
              keywords={[
                'start',
                'launch',
                'configuration',
                'new',
                'session',
                'task',
                ...(configuration.searchValue
                  ? [configuration.searchValue]
                  : []),
              ]}
              onSelect={() => {
                recordPaletteUse(`launch:${key}`);
                openLaunchConfiguration(configuration);
              }}
              disabled={shellUnavailable}
              title={
                shellUnavailable
                  ? (workspaceAvailability.commands['launch-shell'].reason ??
                    undefined)
                  : undefined
              }
              data-launch-configuration={key}
            >
              {snapshot.kind === 'agent' ? (
                <AgentSourceMark
                  plate
                  source={snapshot.source}
                  size={13}
                  className="mr-2"
                />
              ) : (
                <SquareTerminal className="mr-2 h-3.5 w-3.5 shrink-0" />
              )}
              <span>{configuration.label}</span>
              {shellUnavailable && (
                <CommandShortcut>
                  {workspaceAvailability.commands['launch-shell'].reason}
                </CommandShortcut>
              )}
            </CommandItem>
          );
        })}
      </CommandGroup>
    ) : null,
    projects: personalVerbs ? (
      <CommandGroup {...groupProps('projects')}>
        {projects
          .filter(p => p.root_path)
          .map(p => (
            <CommandItem
              key={`project-${p.id}`}
              value={paletteValue(p.name, `project-${p.id}`)}
              keywords={[
                'project',
                'open',
                ...(p.root_path ? [p.root_path] : []),
              ]}
              onSelect={() => {
                recordPaletteUse(`project:${p.root_path}`);
                openProject(p);
              }}
            >
              <span
                className="mr-2 inline-block h-3.5 w-[3px] shrink-0 rounded-full"
                style={{ background: p.color ?? HUD.textDim }}
              />
              <span className="truncate">{p.name}</span>
              <span
                className="ml-auto truncate pl-2 text-chrome-micro"
                style={{ color: HUD.textDim }}
              >
                {p.root_path}
              </span>
            </CommandItem>
          ))}
        {/* local recency fallback (D8): Projects the registry doesn't
        cover right now — closed tabs, signed out, offline */}
        {recents
          .filter(r => !projects.some(p => p.root_path === r.dir))
          .map(r => (
            <CommandItem
              key={`recent-${r.dir}`}
              value={paletteValue(r.name, `recent-${r.dir}`)}
              keywords={['project', 'open', 'recent', r.dir]}
              onSelect={() => {
                recordPaletteUse(`project:${r.dir}`);
                openRecentProject(r.dir);
              }}
            >
              <span
                className="mr-2 inline-block h-3.5 w-[3px] shrink-0 rounded-full"
                style={{ background: r.color ?? HUD.textDim }}
              />
              <span className="truncate">{r.name}</span>
              <span
                className="ml-auto truncate pl-2 text-chrome-micro"
                style={{ color: HUD.textDim }}
              >
                {r.dir}
              </span>
            </CommandItem>
          ))}
        {registryFailed && (
          <CommandItem
            value={paletteValue(
              'Sign in to sync Projects across machines',
              'project-sign-in'
            )}
            keywords={['project', 'sign in', 'sync', 'account']}
            data-command-id="project-sign-in"
            onSelect={() => handleSelect(() => router.push('/sign-in'))}
          >
            <LogIn className="mr-2 h-3.5 w-3.5 shrink-0" />
            <span>Sign in to sync Projects across machines</span>
          </CommandItem>
        )}
        <CommandItem
          value={paletteValue('Add project…', 'project-add')}
          keywords={[
            'project',
            'add',
            'new',
            'open',
            'folder',
            'directory',
            'browse',
          ]}
          data-command-id="project-add"
          onSelect={addProject}
        >
          <FolderOpen className="mr-2 h-3.5 w-3.5 shrink-0" />
          <span>Add project…</span>
          {newProjectShortcut && (
            <CommandShortcut>
              {formatShortcutKeys(newProjectShortcut)}
            </CommandShortcut>
          )}
        </CommandItem>
      </CommandGroup>
    ) : null,
    'subject-tab': subjectGroupNode('subject-tab'),
    'subject-project': subjectGroupNode('subject-project'),
    'subject-terminal': subjectGroupNode('subject-terminal'),
    workspace:
      workspaceVerbs && onWorkspaceRoute && tenantWorkspaceItems.length > 0 ? (
        <CommandGroup {...groupProps('workspace')}>
          {tenantWorkspaceItems.map(item => (
            <CommandItem
              key={item.id}
              value={item.value}
              keywords={item.keywords}
              disabled={
                item.availability ? !item.availability.available : undefined
              }
              title={item.availability?.reason ?? undefined}
              data-command-id={item.id}
              onSelect={() => {
                recordPaletteUse(item.id);
                item.onSelect();
              }}
            >
              <item.icon className="mr-2 h-4 w-4" />
              <span>{item.label}</span>
              {item.availability && !item.availability.available ? (
                <CommandShortcut>{item.availability.reason}</CommandShortcut>
              ) : item.shortcut ? (
                <CommandShortcut>
                  {formatShortcutKeys(item.shortcut)}
                </CommandShortcut>
              ) : null}
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null,
    'recently-closed':
      personalVerbs && onWorkspaceRoute && closedSessions.length > 0 ? (
        <CommandGroup {...groupProps('recently-closed')}>
          {closedSessions.map(entry => (
            <CommandItem
              key={entry.durableSessionId}
              value={paletteValue(
                `Reopen ${entry.projectName} · ${entry.goal ?? entry.title}`,
                `closed-${entry.durableSessionId}`
              )}
              keywords={[
                'reopen',
                'closed',
                entry.projectName,
                entry.title,
                entry.harness,
                ...(entry.goal ? [entry.goal] : []),
              ]}
              onSelect={() => {
                recordPaletteUse('ws-reopen-closed');
                handleSelect(() =>
                  window.dispatchEvent(
                    new CustomEvent(REOPEN_CLOSED_EVENT, {
                      detail: {
                        durableSessionId: entry.durableSessionId,
                      },
                    })
                  )
                );
              }}
            >
              <RotateCcw className="mr-2 h-4 w-4" />
              <span>
                Reopen {entry.projectName} · {entry.goal ?? entry.title}
                {!isPtyHarness(entry.harness) && (
                  <span className="block text-xs text-muted-foreground">
                    Saved work can be reopened. This version does not support{' '}
                    {entry.harness} source actions.
                  </span>
                )}
              </span>
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null,
    fleet:
      inElectron && onSpatialRoute ? (
        <CommandGroup {...groupProps('fleet')}>
          <CommandItem
            value={paletteValue(
              'Toggle projection (top-down ↔ angled)',
              'spatial-projection'
            )}
            keywords={[
              'fleet',
              'spatial',
              'toggle',
              'projection',
              'top-down',
              'angled',
              'fixed',
              'view',
            ]}
            onSelect={() => {
              recordPaletteUse('spatial-projection');
              toggleProjection();
            }}
          >
            <RotateCw className="mr-2 h-4 w-4" />
            <span>Toggle projection (top-down ↔ angled)</span>
            <CommandShortcut>V</CommandShortcut>
          </CommandItem>
        </CommandGroup>
      ) : null,
    navigation: (
      <CommandGroup {...groupProps('navigation')}>
        {navigationItems.map(item => (
          <CommandItem
            key={item.id}
            value={item.value}
            keywords={item.keywords}
            data-command-id={item.id}
            onSelect={() => {
              recordPaletteUse(item.id);
              item.onSelect();
            }}
          >
            <item.icon className="mr-2 h-4 w-4" />
            <span>{item.label}</span>
            {item.shortcut ? (
              <CommandShortcut>
                {formatShortcutKeys(item.shortcut)}
              </CommandShortcut>
            ) : item.note ? (
              <CommandShortcut>{item.note}</CommandShortcut>
            ) : null}
          </CommandItem>
        ))}
      </CommandGroup>
    ),
    workspaces:
      workspaceRows.length > 0 ? (
        <CommandGroup {...groupProps('workspaces')}>
          {workspaceRows.map(row => {
            const Icon = WORKSPACE_ICONS[row.workspace.kind];
            const disabled =
              row.action === 'current' || row.action === 'unavailable';
            return (
              <CommandItem
                key={row.id}
                value={row.value}
                keywords={row.keywords}
                disabled={disabled}
                data-palette-workspace-current={
                  row.action === 'current' ? row.workspace.id : undefined
                }
                data-palette-workspace-switch={
                  row.action === 'switch' ? row.workspace.id : undefined
                }
                data-palette-workspace-preview={
                  row.action === 'open-preview' ? row.workspace.id : undefined
                }
                onSelect={() => {
                  recordPaletteUse(row.id);
                  selectWorkspace(row);
                }}
              >
                <Icon className="mr-2 h-4 w-4 shrink-0" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{row.workspace.name}</span>
                  {row.workspace.tagline && (
                    <span className="truncate text-chrome-meta text-muted-foreground">
                      {row.workspace.tagline}
                    </span>
                  )}
                </span>
                {row.action === 'current' && (
                  <Check
                    aria-hidden
                    className="ml-2 h-3.5 w-3.5 shrink-0 text-primary"
                  />
                )}
                {row.note && <CommandShortcut>{row.note}</CommandShortcut>}
              </CommandItem>
            );
          })}
        </CommandGroup>
      ) : null,
    actions: (
      <CommandGroup {...groupProps('actions')}>
        {actionItems.map(item => (
          <CommandItem
            key={item.id}
            value={item.value}
            keywords={item.keywords}
            disabled={
              item.availability ? !item.availability.available : undefined
            }
            title={item.availability?.reason ?? undefined}
            data-command-id={item.id}
            onSelect={() => {
              recordPaletteUse(item.id);
              item.onSelect();
            }}
          >
            <item.icon className="mr-2 h-4 w-4" />
            <span>{item.label}</span>
            {item.availability && !item.availability.available ? (
              <CommandShortcut>{item.availability.reason}</CommandShortcut>
            ) : item.shortcut ? (
              <CommandShortcut>
                {formatShortcutKeys(item.shortcut)}
              </CommandShortcut>
            ) : null}
          </CommandItem>
        ))}
      </CommandGroup>
    ),
  };
  const renderedGroups = PALETTE_GROUPS.filter(
    group => groupNodes[group.id] !== null
  );

  // Opening highlight: the first enabled row of the first rendered
  // landing group, read from the rows as they stand so it can never name a
  // row the list does not have. Re-applied as async groups (Sessions,
  // Projects) arrive above the cursor; never once the operator has moved it,
  // and never while a query is ranking rows.
  useEffect(() => {
    if (!open || paletteMode !== 'commands' || search !== '') return;
    if (userNavigated.current) return;
    const first = listRef.current?.querySelector<HTMLElement>(
      '[cmdk-group][data-palette-landing] [cmdk-item]:not([data-disabled="true"])'
    );
    const value = first?.getAttribute('data-value');
    if (value && value !== rowValue) setRowValue(value);
    // `renderedGroups` is the rows on screen this render; a new set of rows
    // (Sessions arriving) is exactly when the target may have moved.
  }, [open, paletteMode, search, rowValue, renderedGroups]);

  const issue = sessionsFailed ? 'sessions' : closedFailed ? 'closed' : null;
  return (
    <>
      {notice}
      <CommandDialog
        open={open}
        onOpenChange={handlePaletteOpenChange}
        onAfterClose={finishSelection}
        commandValue={paletteMode === 'themes' ? themeValue : rowValue}
        onCommandValueChange={
          paletteMode === 'themes' ? previewTheme : setRowValue
        }
        // structural ranking bands (ENG-016) — commands mode only; the theme
        // picker keeps cmdk's default scoring over its plain values
        commandFilter={paletteMode === 'themes' ? undefined : paletteFilter}
        commandTitle={paletteMode === 'themes' ? 'Change theme' : undefined}
        commandDescription={
          paletteMode === 'themes'
            ? 'Preview and apply an application theme.'
            : undefined
        }
      >
        {paletteMode === 'themes' ? (
          <ThemePickerCommand
            search={search}
            currentThemeId={committedThemeId}
            busy={themeSaving}
            error={themeError}
            onSearchChange={searchAndRescroll}
            onSelect={themeId => void commitTheme(themeId)}
          />
        ) : (
          <div
            className="contents"
            // The operator moving the cursor, by key or by pointer, ends the
            // opening-highlight rule for this open.
            onKeyDown={event => {
              if (
                event.key === 'ArrowDown' ||
                event.key === 'ArrowUp' ||
                event.key === 'Home' ||
                event.key === 'End' ||
                event.key === 'PageDown' ||
                event.key === 'PageUp' ||
                (event.ctrlKey && ['n', 'p', 'j', 'k'].includes(event.key))
              ) {
                userNavigated.current = true;
              }
            }}
            onPointerMove={event => {
              if ((event.target as Element).closest('[cmdk-item]')) {
                userNavigated.current = true;
              }
            }}
          >
            <CommandInput
              placeholder="Type a command or search..."
              value={search}
              onValueChange={searchAndRescroll}
            />
            {issue && (
              <p
                role="status"
                data-palette-read-error={issue}
                className="px-3 py-2 text-chrome-label text-muted-foreground"
              >
                {sessionsFailed
                  ? 'Retrying Sessions and recent Projects…'
                  : 'Retrying recently closed Sessions…'}
              </p>
            )}
            <CommandList ref={listRef}>
              {!issue && <CommandEmpty>No results found.</CommandEmpty>}
              {renderedGroups.map((group, index) => (
                <Fragment key={group.id}>
                  {groupNodes[group.id]}
                  {index < renderedGroups.length - 1 ? (
                    <CommandSeparator />
                  ) : null}
                </Fragment>
              ))}
            </CommandList>
          </div>
        )}
      </CommandDialog>
    </>
  );
}
