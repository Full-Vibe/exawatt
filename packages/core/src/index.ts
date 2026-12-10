export * from './session-attention';
export * from './types/index';
export * from './agent-sources';
export * from './agent-projection';
// ENG-010 C1: configured remote sources, their transport candidates, and the
// adapter that turns observed Gateway payloads into projection input.
export * from './sources/connected-source';
// ENG-010 C3: the Demo connected source the lifecycle contract runs against.
export * from './sources/demo-connected-source';
export * from './oc/ssh-config';
export * from './oc/topology-adapter';
export { TypedEmitter } from './events/emitter';
export type { CoreEventMap, CoreEmitter } from './events/emitter';
export {
  generateDeviceKeypair,
  parseDeviceKeypair,
  signChallenge,
  buildDeviceAuthPayload,
  signDevicePayload,
  deriveDeviceId,
} from './oc/auth';
export type { OCDeviceKeypair, OCGatewayConfig } from './oc/auth';
export { OCClient, OCGatewayError, gatewayAnswered } from './oc/client';
export { OCMethods } from './oc/methods';
export type {
  OCClientConfig,
  OCConnectionStatus,
  OCGatewayClient,
  OCGatewayOperatorScope,
} from './oc/client';
export { ChatAdapter } from './adapters/chat-adapter';
export { FleetAdapter } from './adapters/fleet-adapter';
export { FleetManager } from './state/fleet-manager';
export { resolveContextGroups } from './state/context-groups';
// EVAL-ONLY since ENG-027 W2: the simulation engine must not run on product
// surfaces — the Demo Workspace transport below is the only demo source there.
export { MockFleetTransport } from './transports/mock-fleet';
export type { SimulationSpeed, FleetScale } from './transports/mock-fleet';
export {
  DemoWorkspaceTransport,
  demoWorkspaceAgent,
  demoAgentAttention,
  demoWorkspaceProjectCatalog,
} from './transports/demo-workspace';
export type { DemoWorkspaceTransportOptions } from './transports/demo-workspace';
export {
  LocalSessionsTransport,
  sessionToAgent,
  sessionStatus,
} from './transports/local-sessions';
export type {
  LocalSessionSnapshot,
  LocalSessionsSource,
  LocalSessionsOptions,
} from './transports/local-sessions';
export { parseRoadmap, resolveRoadmapSectionStatus } from './roadmap/parse';
export { isWhitespaceChar, trimTrailingRun } from './text/runs';
export type { ParseRoadmapOptions } from './roadmap/parse';
export * from './roadmap/attention';
export { inferSessionLinks } from './roadmap/link';
export type { SessionLinkCandidate } from './roadmap/link';
export type {
  RoadmapItemStatus,
  RoadmapBacklogMetadata,
  RoadmapSourceRef,
  RoadmapMilestone,
  RoadmapItem,
  RoadmapDiagnostic,
  RoadmapConformance,
  RoadmapConvention,
  RoadmapDoc,
  SessionLinkMethod,
  SessionLinkConfidence,
  SessionLinkEvidence,
  SessionLink,
} from './roadmap/types';
export * from './consumption/index';
// Decision 0039: the one anchor every age-bounded persisted collection uses.
export * from './retention-anchor';
export * from './operator-stats/index';
export * from './feedback/delivery-record';
export * from './demo/index';
export * from './launch-configurations';
export * from './model-availability';
export * from './launch-recommendation';
export * from './release-provenance';
export * from './surface-names';
export * from './session-lifecycle-words';
export * from './session-background-work';
export * from './safety-controls';
export * from './permissions';
export * from './shortcuts/command-verbs';
export * from './shortcuts/accelerator';
export * from './shortcuts/keyboard-overrides';
export * from './distribution/index';
export * from './service-protocol';
export * from './agents/agent-name';
// D71: pure reading projection only; adapters retain IO and execution ownership.
export {
  normalizeCodexRetainedHistory,
  normalizeClaudeRetainedHistory,
  RETAINED_HISTORY_LIMITS,
} from './conversation/retained-history';
export type {
  RetainedConversationIdentity,
  RetainedHistoryBlock,
  RetainedHistoryRecord,
  RetainedHistoryOptions,
  RetainedHistoryPage,
} from './conversation/retained-history';
// ENG-029 C4: the agent-to-agent bus contract (decision 0052).
export * from './bus/index';
