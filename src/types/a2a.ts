export type A2aTaskState =
  | "submitted"
  | "working"
  | "input-required"
  | "completed"
  | "canceled"
  | "failed"
  | "rejected"
  | "auth-required"
  | "unknown";

export type A2aRole = "user" | "agent";

export type A2aAuthType = "none" | "bearer" | "api_key" | "custom_header";

export type A2aServerAuthMode = "none" | "bearer" | "api_key";

export interface A2aAgentProvider {
  organization: string;
  url?: string;
}

export interface A2aAgentExtension {
  uri: string;
  description?: string;
  required?: boolean;
  params?: unknown;
}

export interface A2aAgentCapabilities {
  streaming: boolean;
  pushNotifications: boolean;
  stateTransitionHistory: boolean;
  extensions?: A2aAgentExtension[];
}

export interface A2aAgentInterface {
  url: string;
  transport: string;
}

export interface A2aAgentSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  examples?: string[];
  inputModes?: string[];
  outputModes?: string[];
}

export interface A2aAgentCard {
  protocolVersion: string;
  name: string;
  description: string;
  url: string;
  preferredTransport?: string;
  supportedInterfaces?: A2aAgentInterface[];
  provider?: A2aAgentProvider;
  version: string;
  documentationUrl?: string;
  iconUrl?: string;
  capabilities: A2aAgentCapabilities;
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: A2aAgentSkill[];
  securitySchemes?: Record<string, unknown>;
  security?: Array<Record<string, string[]>>;
  supportsAuthenticatedExtendedCard?: boolean;
}

export interface A2aFileContent {
  name?: string;
  mimeType?: string;
  bytes?: string;
  uri?: string;
}

export interface A2aOutboundFileSpec {
  path?: string;
  name?: string;
  mimeType?: string;
  uri?: string;
  bytes?: string;
}

export type A2aPart =
  | { kind: "text"; text: string; metadata?: unknown }
  | { kind: "data"; data: unknown; metadata?: unknown }
  | { kind: "file"; file: A2aFileContent; metadata?: unknown };

export interface A2aMessage {
  kind?: string;
  messageId: string;
  role: A2aRole;
  parts: A2aPart[];
  contextId?: string;
  taskId?: string;
  metadata?: unknown;
}

export interface A2aArtifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: A2aPart[];
  metadata?: unknown;
}

export interface A2aPushNotificationAuthInfo {
  schemes: string[];
  credentials?: string;
}

export interface A2aPushNotificationConfig {
  id?: string;
  url: string;
  token?: string;
  authentication?: A2aPushNotificationAuthInfo;
}

export interface A2aPushNotificationRecord {
  id: string;
  taskId: string;
  url: string;
  token: string;
  authSchemes: string[];
  authCredentials: string;
  lastDeliveryStatus: string | null;
  lastDeliveryError: string | null;
  lastDeliveredAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface A2aAuthConfig {
  authType: A2aAuthType;
  authHeader: string;
  authToken: string;
}

export interface A2aRemoteAgent {
  id: string;
  name: string;
  description: string;
  endpointUrl: string;
  cardUrl: string;
  protocolVersion: string;
  agentCard: A2aAgentCard;
  authType: A2aAuthType;
  authHeader: string;
  authToken: string;
  enabled: boolean;
  lastSyncedAt: number | null;
  lastStatus: "unknown" | "online" | "error" | string;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface A2aPeerAgent {
  id: string;
  source: "local" | "remote" | string;
  localAgentId: string | null;
  name: string;
  description: string;
  scope: "global" | "repository" | "external" | string;
  engineId: string | null;
  endpointUrl: string;
  cardUrl: string;
  protocolVersion: string;
  streaming: boolean;
  exposed: boolean;
  enabled: boolean;
  status: string;
  skills: A2aAgentSkill[];
  agentCard: A2aAgentCard;
}

export interface A2aConsoleTarget {
  id: string;
  name: string;
  endpointUrl: string;
  cardUrl?: string;
  source?: "local" | "remote" | string;
  scope?: string;
  streaming?: boolean;
  agentCard?: A2aAgentCard;
}

export interface SaveA2aRemoteAgentInput {
  id?: string;
  name: string;
  description: string;
  endpointUrl: string;
  cardUrl: string;
  protocolVersion?: string;
  agentCard?: A2aAgentCard;
  authType?: A2aAuthType;
  authHeader?: string;
  authToken?: string;
  enabled?: boolean;
  lastSyncedAt?: number | null;
  lastStatus?: string;
  lastError?: string | null;
}

export interface DiscoveredA2aAgentCard {
  card: A2aAgentCard;
  cardUrl: string;
  endpointUrl: string;
}

export interface A2aTaskRecord {
  id: string;
  direction: "outbound" | "inbound";
  remoteAgentId: string | null;
  remoteAgentName: string | null;
  localAgentId: string | null;
  contextId: string;
  remoteTaskId: string | null;
  requirementId: string | null;
  state: A2aTaskState;
  requestText: string;
  responseText: string;
  messages: A2aMessage[];
  artifacts: A2aArtifact[];
  errorMessage: string | null;
  metadata: Record<string, unknown>;
  durationMs: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface A2aSendMessageInput {
  remoteAgentId: string;
  message: string;
  data?: unknown;
  files?: A2aOutboundFileSpec[];
  contextId?: string;
  taskId?: string;
  stream?: boolean;
  blocking?: boolean;
  localAgentId?: string;
  pushNotificationConfig?: A2aPushNotificationConfig;
  metadata?: Record<string, unknown>;
}

export interface A2aServerConfig {
  enabled: boolean;
  autoStart: boolean;
  host: string;
  port: number;
  authMode: A2aServerAuthMode;
  authToken: string;
  exposeAllEnabled: boolean;
  exposedAgentIds: string[];
  defaultAgentId: string | null;
  publicBaseUrl: string | null;
  updatedAt: number;
}

export interface A2aServerStatus {
  running: boolean;
  host: string;
  port: number;
  baseUrl: string;
  cardUrl: string;
  rpcUrl: string;
  restUrl: string;
  authMode: A2aServerAuthMode | string;
  exposedAgentCount: number;
  startedAt: number | null;
  lastError: string | null;
}

export interface LocalAgentCardPreview {
  agentId: string;
  name: string;
  cardUrl: string;
  rpcUrl: string;
  restUrl: string;
  card: A2aAgentCard;
}

export interface LocalA2aCardsPayload {
  baseUrl: string;
  hubCardUrl: string;
  hubRpcUrl: string;
  hubRestUrl: string;
  authMode: string;
  hubCard: A2aAgentCard;
  agents: LocalAgentCardPreview[];
}

export interface A2aStreamChunk {
  eventType: string;
  taskId: string;
  contextId: string;
  state: A2aTaskState | null;
  textDelta: string | null;
  isFinal: boolean;
  raw: unknown;
}

export interface A2aTaskEventPayload {
  kind:
    | "outbound-started"
    | "stream-chunk"
    | "outbound-finished"
    | "outbound-failed"
    | "inbound-created"
    | "inbound-updated"
    | "inbound-canceled"
    | string;
  localTaskId?: string;
  taskId?: string;
  remoteAgentId?: string;
  contextId?: string;
  state?: A2aTaskState;
  durationMs?: number | null;
  error?: string;
  chunk?: A2aStreamChunk;
}
