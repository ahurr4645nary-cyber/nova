export type Role = 'owner' | 'admin' | 'user';

export interface User {
  id: string;
  email: string;
  username: string;
  avatar_url: string | null;
  role: Role;
  locale: 'en' | 'ar';
  theme: 'dark' | 'light';
  created_at: string;
}

export interface PublicSettings {
  platformName: string;
  logoUrl: string;
  defaultTheme: 'dark' | 'light';
  registrationEnabled: boolean;
  maxUploadMb: number;
  version: string;
  env?: string;
}

export interface OAuthInfo {
  configured: boolean;
  label: string;
}

export interface BootPayload {
  user: User | null;
  settings: PublicSettings;
  providers: Record<string, OAuthInfo>;
  connections?: Array<{ provider: string; provider_user_id: string; created_at: string }>;
  hasPassword?: boolean;
  userCount: number;
}

export interface Conversation {
  id: string;
  owner_id: string;
  project_id: string | null;
  title: string;
  model_ref: string | null;
  created_at: string;
  updated_at: string;
  last_message_at: string | null;
  message_count?: number;
}

export interface ChatMessage {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  model_ref: string | null;
  status: string;
  error: string | null;
  created_at: string;
}

export interface ModelInfo {
  ref: string;
  modelId: string;
  displayName: string;
  provider: string;
  providerKind?: string;
  scope?: string;
  contextWindow: number;
  isDefault: boolean;
}

/** Machine-readable explanation returned with an empty model list. */
export interface ModelAvailability {
  reason:
    | 'ok'
    | 'no_providers'
    | 'no_enabled_providers'
    | 'no_models'
    | 'no_enabled_models'
    | 'no_usable_key'
    | 'access_denied'
    | 'db_error';
  detail: string;
  counts: {
    providers: number;
    enabledProviders: number;
    models: number;
    enabledModels: number;
    usableKeys: number;
    availableModels: number;
    accessDenied: number;
  };
}

export interface ProjectTemplate {
  key: string;
  name: string;
  description: string;
  files: number;
}

export interface Project {
  id: string;
  owner_id: string;
  name: string;
  description: string;
  template: string;
  preview_path: string;
  created_at: string;
  updated_at: string;
  file_count?: number;
  conversation_count?: number;
}

export interface ProjectFile {
  path: string;
  size: number;
  is_binary?: number | boolean;
  updated_at?: string;
}

export interface Upload {
  id: string;
  filename: string;
  mime: string;
  size: number;
  kind: string;
  created_at: string;
  stored_name?: string;
}

export interface AdminProvider {
  id: string;
  kind: string;
  name: string;
  baseUrl: string | null;
  enabled: boolean;
  hasKey: boolean;
  maskedKey: string;
  createdAt: string;
}

export interface AdminModel {
  id: string;
  provider_id: string;
  model_id: string;
  display_name: string;
  enabled: number | boolean;
  context_window: number;
  max_output: number;
  is_default: number | boolean;
  provider_name?: string;
}
