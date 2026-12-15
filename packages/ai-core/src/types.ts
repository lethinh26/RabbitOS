import type { z } from 'zod';

export type AiTask = 'chat' | 'moderation' | 'report' | 'summary' | 'admin' | 'embedding' | 'evaluation' | 'probe';
export type DataScope = 'synthetic' | 'public_chat' | 'private_chat' | 'case_evidence' | 'knowledge' | 'preferences';
export type Tier = 'FAST' | 'BALANCED' | 'ADVANCED';
export interface ProviderConfig {
  guildId: string;
  id: string;
  model: string;
  tier: Tier;
  baseUrl: string;
  credential: string;
  enabled: boolean;
  approvalVersion: number;
  configVersion: number;
  priceVersion: number;
  approvedHost: string;
  approvedScopes: readonly DataScope[];
  capabilities: { jsonSchema: boolean; jsonMode: boolean; tools: boolean; vision: boolean; embeddings: boolean; stream?: boolean };
  contextLimit: number;
  outputLimit: number;
  inputPriceMicroUsdPerMillion: number;
  outputPriceMicroUsdPerMillion: number;
  concurrency: number;
  rpm: number;
  tpm: number;
  embeddingDimensions?: number;
  /** Immutable registry model identity; cache is disabled when unavailable. */
  modelId?: string;
  modelVersion?: number;
}
export interface ProviderBinding {
  providerId:string;model:string;modelId:string;modelVersion:number;
  approvalVersion:number;providerVersion:number;priceVersion:number;
}
export interface RequestScope {
  requestId: string;
  guildId: string;
  userId: string;
  task: AiTask;
  scopes: readonly DataScope[];
  tier: Tier;
  deadlineAt: number;
  configVersion: number;
  policyVersion: number;
  promptVersion: string;
  fallbackEnabled: boolean;
  urgent?: boolean;
  /** Must revalidate current source revisions, membership, destination ACL and feature/consent. */
  authorize: () => Promise<boolean>;
  budget: {
    globalDailyMicroUsd: number;
    guildDailyMicroUsd: number;
    userDailyMicroUsd: number;
    guildDailyRequests: number;
    userDailyRequests: number;
  };
}
export interface AiMessage { role: 'system' | 'user' | 'assistant'; content: string }
export interface AiRequest<T> extends RequestScope {
  messages: readonly AiMessage[];
  schema: z.ZodType<T>;
  /** Optional strict JSON Schema, constructed by the server, never by a user or model. */
  jsonSchema?: Record<string, unknown>;
  maxOutputTokens: number;
  requires?: readonly ('tools' | 'vision')[];
}
export interface EmbeddingRequest extends RequestScope { text: string; dimensions: number }
export interface ProviderRegistry {
  list(request: RequestScope): Promise<readonly ProviderConfig[]>;
  /** Re-read enabled status, credentials/config/approval and pricing versions. */
  isCurrent(provider: ProviderConfig, request: RequestScope): Promise<boolean>;
  disable?(provider: ProviderConfig): Promise<void>;
}
export interface Usage { inputTokens: number; outputTokens: number; cachedTokens?: number }
export interface AiResult<T> {
  output: T; providerId: string; model: string; approvalVersion: number;
  usage: Usage | null; usageEstimated: boolean; costMicroUsd: number;
  attempts: number; latencyMs: number;
  providerBinding?:ProviderBinding;
  cacheHit?:boolean;
}
export type AiFailure = 'DISABLED' | 'FORBIDDEN' | 'UNSUPPORTED' | 'BUDGET' | 'BUSY' | 'DUPLICATE' | 'DEADLINE' | 'TIMEOUT' | 'PROVIDER_AUTH' | 'RATE_LIMITED' | 'UPSTREAM' | 'INVALID_OUTPUT' | 'SECURITY';
export class AiError extends Error {
  constructor(readonly code: AiFailure, readonly retryAfterMs?: number) { super(code); this.name = 'AiError'; }
}
export interface TransportRequest {
  path: 'chat/completions' | 'embeddings';
  body: Record<string, unknown>;
  signal: AbortSignal;
  authorize: () => Promise<void>;
}
export interface ProviderTransport {
  send(provider: ProviderConfig, request: TransportRequest): Promise<unknown>;
}
export interface Reservation {
  id: string; requestId: string; guildId: string; userId: string; providerId: string; task: AiTask;
  attempt: number; priceVersion: number; now: number; deadlineAt: number; estimatedCost: number; estimatedTokens: number;
  budget: RequestScope['budget']; urgent: boolean; concurrency: number; rpm: number; tpm: number;
}
export interface Settlement { costMicroUsd: number | null; usage: Usage | null; status: string }
export interface AdmissionStore {
  reserve(reservation: Reservation): Promise<void>;
  settle(reservation: Reservation, settlement: Settlement): Promise<void>;
}
export interface ConcurrencyGate {
  acquire(reservation: Reservation): Promise<void>;
  release(reservation: Reservation): Promise<void>;
}
