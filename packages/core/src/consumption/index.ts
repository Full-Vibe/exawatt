/**
 * Consumption (ENG-008) — read-only local parse over harness logs.
 *
 * Pure TypeScript. The Node filesystem implementation lives in `./node-fs` and
 * is exported from `@exawatt/core/server` only.
 */
export * from './types';
export {
  localLogAssurance,
  planWindowAssurance,
  intersectAssurance,
  assuranceLevel,
} from './assurance';
export {
  MODEL_WEIGHTS,
  FALLBACK_WEIGHT,
  TIER_INPUT_WEIGHT,
  DECODE_MULTIPLIER,
  CACHE_READ_MULTIPLIER,
  CACHE_WRITE_MULTIPLIER,
  resolveModelWeight,
  weightUsage,
} from './model-weights';
export type {
  ModelTier,
  ModelWeight,
  ResolvedModelWeight,
} from './model-weights';
export { splitCompleteLines, parseJsonObject, toIso } from './lines';
export type { LineSplit } from './lines';
export {
  mergeSamples,
  maxUsage,
  addUsage,
  subtractUsage,
  totalTokens,
} from './merge';
export type { MergeResult } from './merge';
export { parseClaudeTranscript } from './parse-claude';
export type {
  ClaudeParseContext,
  ClaudeParseResult,
  ClaudeDelegationMeta,
} from './parse-claude';
export {
  parseCodexRollout,
  emptyCodexContext,
  latestPlanWindows,
  CODEX_PLAN_WINDOW_ASSURANCE,
  MAX_SEEN_SNAPSHOTS,
} from './parse-codex';
export type {
  CodexParseContext,
  CodexParseResult,
  CodexSessionContext,
} from './parse-codex';
export {
  rollupBy,
  rollupBySession,
  rollupByProject,
  rollupByDay,
  rollupByModel,
  rollupBySource,
  rollupByRoadmapItem,
  rollupWorkspace,
  directoryProjectResolver,
  ownTotals,
  ownWeightedTokens,
  SUPPORTED_ROLLUP_KINDS,
} from './rollup';
export type { ProjectResolver, RollupOptions, RollupResult } from './rollup';
export { parseGrokUpdates, emptyGrokContext, grokUsage } from './parse-grok';
export type {
  GrokParseContext,
  GrokParseResult,
  GrokSessionContext,
} from './parse-grok';
export {
  GROK_MAX_DIRNAME_BYTES,
  GROK_SESSION_FILES,
  decodeGrokCwdDirname,
  encodeGrokCwdDirname,
  grokUrlEncode,
} from './grok-paths';
export {
  ClaudeConsumptionAdapter,
  CodexConsumptionAdapter,
  GrokConsumptionAdapter,
  sessionIdFromClaudePath,
  sessionIdFromCodexPath,
} from './adapters';
export { DEFAULT_SCAN_CHUNK_BYTES } from './ports';
export type {
  ConsumptionChunk,
  ConsumptionCoverage,
  ConsumptionFileProgress,
  ConsumptionFileRef,
  ConsumptionFileSystem,
  ConsumptionIncompleteSource,
  ConsumptionListing,
  ConsumptionScanAbort,
  ConsumptionScanOptions,
  ConsumptionScanSink,
  ConsumptionSourceAdapter,
  ConsumptionSourceScan,
  ConsumptionWatermark,
  ConsumptionWatermarks,
} from './ports';
export {
  MIN_RATE_SPAN_MS,
  WindowObservationAccumulator,
  derivePlanWindowRates,
  observationKey,
  planWindowKey,
} from './plan-window-history';
export type { WindowObservationOptions } from './plan-window-history';
export {
  CONSUMPTION_SAMPLE_HORIZON_MS,
  CONSUMPTION_SAMPLE_MAX_HORIZON_MS,
  ConsumptionSampleWindow,
  resolveSampleHorizonMs,
} from './sample-window';
export type {
  ConsumptionRetentionAnchor,
  ConsumptionSampleWindowOptions,
} from './sample-window';
export { scanConsumption } from './scan';
export type { ConsumptionScan } from './scan';
export { consumptionPassFailure, runConsumptionPass } from './scan-pass';
export type {
  ConsumptionPassFailure,
  ConsumptionPassMessage,
  ConsumptionPassRequest,
  ConsumptionPassSourceResult,
} from './scan-pass';
export {
  LIVE_CONSUMPTION_SNAPSHOT_VERSION,
  emptyLiveConsumptionSnapshot,
  idleScanState,
} from './live-snapshot';
export type {
  ConsumptionScanPhase,
  ConsumptionScanProgress,
  ConsumptionScanState,
  ConsumptionUpdatedEvent,
  LiveConsumptionSnapshot,
  LiveConsumptionSnapshotRequest,
  LiveSessionIdentityLink,
  PlanWindowObservation,
  ProviderPlanAccountState,
  ProviderPlanAccountStatus,
  PlanAccountFailureCause,
  ProviderPlanSpend,
  PlanCreditBalance,
  PlanResetCredit,
  PlanResets,
  PlanResetOutcome,
} from './live-snapshot';
export {
  CONSUMPTION_ACCOUNT_NAME,
  PLAN_FORECAST_POLICY,
  forecastPlanWindow,
  observedAverageRate,
  planGapPhrase,
  planMeterLabel,
  planResetPhrase,
  planWhenPhrase,
} from './plan-forecast';
export type {
  PlanForecastPolicy,
  PlanOutlook,
  PlanPhraseOptions,
  PlanWindowForecast,
  PlanWindowPosition,
} from './plan-forecast';
export {
  USAGE_ALERT_POLICY,
  dueUsageAlerts,
  liveUsageAlertKeys,
  usageAlertKey,
} from './usage-alerts';
export type {
  UsageAlert,
  UsageAlertInput,
  UsageAlertLeadMinutes,
  UsageAlertSettings,
  UsageAlertStage,
} from './usage-alerts';
