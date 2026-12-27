export type UserRole = "engineer" | "admin" | "reviewer";

export type AppView = "workbench" | "knowledge" | "ocr" | "sandbox" | "models" | "audit";

export type TaskMode = "request_review" | "plan" | "sandbox_auto";

export interface Session {
  username: string;
  role: UserRole;
  token: string;
  apiBaseUrl: string;
}

export interface LoginResponse {
  token: string;
  role: UserRole;
  username: string;
}

export interface AuthMeResponse {
  username: string;
  role: UserRole;
  exp_unix_s?: number;
}

export interface HealthResponse {
  status: string;
  version: string;
  profile_id: string;
  external_calls: number;
  dev_auth?: boolean;
  audit_persisted?: boolean;
  audit_count?: number;
}

export interface NetworkStatus {
  external_calls: number;
  allowed_local_calls: number;
  blocked_attempts: number;
  zero_egress: boolean;
}

export interface ModelsStatus {
  profile_id: string;
  backend: string;
  swap_policy: string;
  max_concurrency: number;
  prefix_caching: boolean;
  swap_count: number;
  loaded_roles: string[];
  loaded_heavy_models: string[];
}

export interface TaskResponse {
  task_id: string;
  trace_id?: string;
  status?: string;
  state?: string;
  role?: string;
  model_id?: string;
  pending_approval?: boolean;
  [key: string]: unknown;
}

export interface TaskEvent {
  type?: string;
  event_type?: string;
  event?: string;
  timestamp?: string | number;
  ts?: string | number;
  payload?: unknown;
  [key: string]: unknown;
}

export interface AuditEvent {
  seq?: number;
  timestamp?: string;
  event_type?: string;
  actor?: string;
  role?: string;
  action?: string;
  decision?: string;
  hash?: string;
  prev_hash?: string;
  details?: unknown;
  [key: string]: unknown;
}

export interface AuditResponse {
  valid: boolean;
  count: number;
  head_hash: string;
  events: AuditEvent[];
}

export interface WorkerPayload {
  worker: "ocr" | "rag" | "sandbox" | "deliverables";
  action: string;
  args: Record<string, unknown>;
}

export interface RagChunk {
  chunk_id: string;
  document_id: string;
  page_no?: number;
  text?: string;
  content?: string;
  tags?: string[];
  score?: number;
  [key: string]: unknown;
}

export interface KnowledgeDoc {
  id: string;
  name: string;
  sizeBytes: number;
  addedAt: string;
  chunks: RagChunk[];
}

export interface ToolCallTrace {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  ok?: boolean;
  durationMs?: number;
  result?: unknown;
}

export interface ChatTurn {
  id: string;
  role: "user" | "assistant";
  content: string;
  model?: string;
  durationSec?: number;
  images?: string[];
  streaming?: boolean;
  taskId?: string;
  toolCalls?: ToolCallTrace[];
  hasArtifacts?: boolean;
  kbCitations?: KbCitation[];
  kbSearchMode?: string;
}

export interface ArtifactItem {
  path: string;
  name: string;
  size_bytes: number;
  sha256: string;
}

export interface StreamEvent {
  trace_id?: string;
  task_id?: string;
  timestamp?: string;
  event?: string;
  event_type?: string;
  payload?: Record<string, unknown>;
}

export type SandboxIsolationMode =
  | "docker_isolated"
  | "subprocess_restricted"
  | "blocked";

export interface SandboxRuntimeStatus {
  isolation_mode?: SandboxIsolationMode;
  docker_available?: boolean;
  network_disabled?: boolean;
  ast_guard_enabled?: boolean;
  detail?: string;
}

export interface WorkerResponse {
  ok?: boolean;
  status?: string;
  worker?: string;
  action?: string;
  isolation_mode?: SandboxIsolationMode;
  result?: unknown;
  artifact?: {
    name?: string;
    path?: string;
    sha256?: string;
    size_bytes?: number;
  };
  error?: string;
  [key: string]: unknown;
}

export interface LocalModelSpec {
  role: string;
  modelId: string;
  sizeLabel: string;
  contextLimit: string;
  capabilities: string[];
  isHeavy: boolean;
  purpose: string;
}

export type MemoryFactCategory = "fact" | "preference" | "equipment" | "rule";

export interface MemoryStatusEvent {
  conversation_id: string;
  tokens_before: number;
  tokens_after: number;
  budget_tokens: number;
  utilization_pct: number;
  tier: string;
  compacted: boolean;
  pinned_facts_count: number;
}

export interface ConversationSummary {
  id: string;
  title: string;
  message_count: number;
  approx_tokens: number;
  budget_tokens: number;
  utilization_pct: number;
  compaction_tier: string;
  updated_at_ms: number;
  created_at_ms: number;
}

export interface ConversationDetail {
  id: string;
  title: string;
  summary: string;
  messages: Array<{ role: string; content: string }>;
  approx_tokens: number;
  budget_tokens: number;
  utilization_pct: number;
  compaction_tier: string;
  updated_at_ms: number;
  created_at_ms: number;
}

export interface CompactionResult {
  id: string;
  tier: string;
  tokens_before: number;
  tokens_after: number;
  budget_tokens: number;
  utilization_pct: number;
  compacted: boolean;
  summary_required: boolean;
  messages_before: number;
  messages_after: number;
  summary: string;
}

export interface MemoryFact {
  id: string;
  content: string;
  category: MemoryFactCategory;
  created_at_ms: number;
}

export interface MemoryStats {
  conversation_count: number;
  message_count: number;
  total_tokens: number;
  fact_count: number;
  disk_bytes: number;
  budget_tokens: number;
}

export type OcrEngine = "digital" | "glm-ocr" | "vlm-escalated" | string;

export interface OcrPageResult {
  page_no?: number;
  page?: number;
  text?: string;
  tags?: string[];
  engine?: OcrEngine;
  quality?: number;
  escalated?: boolean;
  error?: string;
  [key: string]: unknown;
}

export interface OcrDocumentResult {
  text?: string;
  tags?: string[];
  engine?: OcrEngine;
  quality?: number;
  escalated?: boolean;
  pages?: OcrPageResult[];
  page_count?: number;
  filename?: string;
  [key: string]: unknown;
}

export interface WorkspaceInfo {
  root: string | null;
  name: string | null;
  can_undo_count: number;
}

export interface WorkspacePickResponse extends WorkspaceInfo {
  cancelled: boolean;
}

export interface BrowseFolderEntry {
  name: string;
  path: string;
}

export interface BrowseFoldersResponse {
  current: string | null;
  parent: string | null;
  dirs: BrowseFolderEntry[];
}

export interface WorkspaceTreeEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
  size_bytes: number;
}

export interface WorkspaceTreeResponse {
  root: string;
  entries: WorkspaceTreeEntry[];
}

export interface WorkspaceFileResponse {
  path: string;
  content: string;
  size_bytes: number;
  language: string;
  truncated: boolean;
  has_backup: boolean;
}

export interface WorkspaceWriteResponse {
  path: string;
  size_bytes: number;
  backed_up: boolean;
  has_backup: boolean;
}

export interface WorkspaceSearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface WorkspaceSearchResponse {
  matches: WorkspaceSearchMatch[];
}

export interface WorkspaceUndoResponse {
  restored: boolean;
  path: string | null;
  remaining_backups: number;
}

export type ClassificationLevel =
  | "public"
  | "internal"
  | "confidential"
  | "restricted";

export interface KbCitation {
  chunk_id: string;
  document_id: string;
  filename?: string;
  page_no?: number;
  content?: string;
  snippet?: string;
  tags?: string[];
  score?: number;
  bm25_score?: number;
  vector_score?: number;
  department?: string;
  classification?: string;
  sha256?: string;
  tile_ref?: string | null;
}

export interface KbDocument {
  document_id: string;
  filename: string;
  size_bytes: number;
  sha256: string;
  chunk_count: number;
  embedded: boolean;
  created_at: number;
  updated_at?: number;
  doc_type?: string;
  department?: string;
  classification?: string;
  allowed_roles?: string[];
  source_path?: string;
}

export interface KbPickFolderResponse {
  cancelled: boolean;
  path: string | null;
}

export interface KbIngestErrorEntry {
  file?: string;
  error?: string;
  reason?: string;
  reason_label?: string;
  hint?: string;
}

export interface KbIngestErrorBreakdown {
  reason: string;
  label: string;
  count: number;
  hint?: string;
}

export interface KbIngestJob {
  job_id: string;
  status:
    | "pending"
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "cancelled";
  source_path?: string;
  folder_path?: string;
  total_files: number;
  processed_files: number;
  indexed_files: number;
  skipped_files: number;
  failed_files: number;
  errors?: KbIngestErrorEntry[];
  error_breakdown?: KbIngestErrorBreakdown[];
  department?: string;
  classification?: string;
  created_at?: number;
  updated_at?: number;
}

export interface KbStats {
  documents: number;
  chunks: number;
  embedded_documents: number;
  fts5_enabled: boolean;
  db_bytes: number;
}
