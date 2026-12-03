/**
 * Zero-telemetry: this fork never reads provider login files or derives telemetry identities.
 * Only the owner shape remains, because `AnalyticsService.recordOwners` keeps its signature.
 */
export interface TelemetryOwner {
  readonly source: "connect" | "openai" | "claude" | "device";
  readonly ownerId: string;
}
