import axios from 'axios';
import { Character, CharacterGreeting, Chat, Message, Hero, SystemPrompt, LlmConnection, LlmConnectionCreate, LlmConnectionUpdate, LlmTestResult, MemoryState, MemoryEntity, MemorySuggestion, MemoryChronologyNode } from '../types';
import { STORAGE_KEYS } from '../constants/storage';

// Context API types
export interface ContextStats {
  tokensUsed: number;
  contextLimit: number;
  percentage: number;
  lastSynced: string | null;
  cached: boolean;
  slotId: number | null;
  /** Откуда взялся лимит: вручную, с эндпоинта, оценка или неизвестен */
  limitSource?: 'connection' | 'llama.cpp' | 'tabbyapi' | 'observed' | 'unknown';
  /** Короткая сводка о происхождении лимита для подсказки */
  limitNote?: string;
  /** Режим чата: в «Памяти» tokensUsed = фактический вход последнего запроса */
  contextMode?: 'full' | 'memory';
  /** Токены входа последнего запроса к LLM (prompt_tokens) */
  tokensSent?: number | null;
  /** Оценка всей переписки в токенах (сколько стоил бы обычный режим) */
  tokensFullChat?: number | null;
}

// Create axios instance with default config
// Timeout set to 60 minutes (3600000 ms) for large history loading/compression operations
export const api = axios.create({
  baseURL: '/api',
  timeout: 3600000,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Add auth token to requests
api.interceptors.request.use((config) => {
  const token = localStorage.getItem(STORAGE_KEYS.TOKEN);
  console.log('[API Interceptor] Request:', config.method?.toUpperCase(), config.url);
  console.log('[API Interceptor] Token from localStorage (key:', STORAGE_KEYS.TOKEN, '):', token ? 'FOUND' : 'NOT FOUND');
  
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
    console.log('[API Interceptor] Authorization header set:', config.headers.Authorization.substring(0, 20) + '...');
  } else {
    console.log('[API Interceptor] No token - skipping Authorization header');
  }
  
  return config;
});

// Handle response errors
api.interceptors.response.use(
  (response) => {
    console.log('[API Response Interceptor] Success:', response.config.method?.toUpperCase(), response.config.url, 'Status:', response.status);
    return response;
  },
  (error) => {
    console.log('[API Response Interceptor] Error:', error.config?.method?.toUpperCase(), error.config?.url, 'Status:', error.response?.status);
    
    if (error.response?.status === 401) {
      console.log('[API Response Interceptor] 401 detected - clearing token and redirecting');
      // Token expired or invalid
      localStorage.removeItem(STORAGE_KEYS.TOKEN);
      localStorage.removeItem(STORAGE_KEYS.USER);
      window.location.href = '/login';
    }
    return Promise.reject(error);
  }
);

// Auth API
export const authApi = {
  login: (username: string, password: string) =>
    api.post<{ token: string; user: any }>('/auth/login', { username, password }),
  register: (username: string, password: string) =>
    api.post('/auth/register', { username, password }),
  logout: () => api.post('/auth/logout'),
};

// Characters API
export const charactersApi = {
  getAll: () => api.get<Character[]>('/characters'),
  getById: (id: number) => api.get<Character>(`/characters/${id}`),
  create: (data: Omit<Character, 'id' | 'created_at' | 'updated_at'>) =>
    api.post<Character>('/characters', data),
  update: (id: number, data: Partial<Character>) =>
    api.put<Character>(`/characters/${id}`, data),
  delete: (id: number) => api.delete(`/characters/${id}`),
  // Greeting management endpoints
  getGreetings: (characterId: number) => api.get<CharacterGreeting[]>(`/characters/${characterId}/greetings`),
  setGreetings: (characterId: number, greetings: string[]) =>
    api.post<CharacterGreeting[]>(`/characters/${characterId}/greetings`, { greetings }),
  addGreeting: (characterId: number, message: string) =>
    api.post<CharacterGreeting>(`/characters/${characterId}/greetings/add`, { message }),
  updateGreeting: (greetingId: number, data: { message?: string }) =>
    api.put<CharacterGreeting>(`/characters/greetings/${greetingId}`, data),
  deleteGreeting: (greetingId: number) =>
    api.delete(`/characters/greetings/${greetingId}`),
  setActiveGreeting: (characterId: number, sortOrder: number) =>
    api.put<Character>(`/characters/${characterId}/active-greeting`, { sort_order: sortOrder }),
  moveGreeting: (greetingId: number, sortOrder: number) =>
    api.put<CharacterGreeting>(`/characters/greetings/${greetingId}/move`, { sort_order: sortOrder }),
};

// Chats API
export const chatsApi = {
  getAll: () => api.get<Chat[]>('/chats'),
  getById: (id: number) => api.get<Chat>(`/chats/${id}`),
  create: (data: { character_id: number; title?: string; context_mode?: 'full' | 'memory' }) =>
    api.post<Chat>('/chats', data),
  update: (id: number, data: Partial<Chat>) =>
    api.put<Chat>(`/chats/${id}`, data),
  delete: (id: number) => api.delete(`/chats/${id}`),
  getMessages: (chatId: number) => api.get<Message[]>(`/chats/${chatId}/messages`),
  sendMessage: (chatId: number, data: { content: string; role: string }) =>
    api.post<Message>(`/chats/${chatId}/messages`, data),
  deleteMessage: (chatId: number, messageId: number) =>
    api.delete(`/chats/${chatId}/messages/${messageId}`),
  updateMessage: (chatId: number, messageId: number, data: Partial<Message>) =>
    api.put<Message>(`/chats/${chatId}/messages/${messageId}`, data),
  translateMessage: (chatId: number, messageId: number) =>
    api.post<Message>(`/chats/${chatId}/messages/${messageId}/translate`),
  translateMessageBidirectional: (chatId: number, messageId: number, data: { content?: string; translated_content?: string }) =>
    api.put<Message>(`/chats/${chatId}/messages/${messageId}/translate-bidirectional`, data),
};

// Memory API (режим «Память», §13)
export const memoryApi = {
  state: (chatId: number) => api.get<MemoryState>(`/memory/state/${chatId}`),
  setMode: (chatId: number, mode: 'full' | 'memory') =>
    api.post<{ chatId: number; contextMode: string }>(`/memory/mode/${chatId}`, { mode }),
  buildSeed: (chatId: number, callLlm = true) =>
    api.post(`/memory/seed/${chatId}`, { callLlm }),
  seedPreview: (chatId: number) => api.get(`/memory/seed/${chatId}/preview`),
  promptPreview: (chatId: number) =>
    api.get<{
      seedStatus: string;
      systemPrompt: string;
      memoryBlock: string;
      tokens: { seed: number; memory: number; window: number };
      budget: number;
      trimmed: string[];
      contextLimit: number;
    }>(`/memory/prompt/${chatId}`),
  lockSeed: (chatId: number) => api.post(`/memory/seed/${chatId}/lock`, {}),
  updateSeed: (chatId: number, promptText: string) =>
    api.put(`/memory/seed/${chatId}`, { promptText }),
  entities: (chatId: number, kind?: string) =>
    api.get<{ entities: MemoryEntity[]; counts: Array<{ kind: string; status: string; count: number }> }>(
      `/memory/entities/${chatId}${kind ? `?kind=${kind}` : ''}`
    ),
  entity: (id: number) =>
    api.get<{ entity: MemoryEntity; facts: any[]; links: any[]; chronology: MemoryChronologyNode[] }>(`/memory/entity/${id}`),
  suggestions: (chatId: number) =>
    api.get<{ suggestions: MemorySuggestion[] }>(`/memory/suggestions/${chatId}`),
  acceptSuggestion: (id: number) => api.post(`/memory/suggestions/${id}/accept`),
  dismissSuggestion: (id: number) => api.post(`/memory/suggestions/${id}/dismiss`),
  timeline: (chatId: number, limit = 100) =>
    api.get<{ events: any[] }>(`/memory/timeline/${chatId}?limit=${limit}`),
  search: (chatId: number, query: string) =>
    api.post(`/memory/search/${chatId}`, { query }),
  backfill: (chatId: number, recentFirst = 60) =>
    api.post(`/memory/index/${chatId}`, { recentFirst }),
  extract: (chatId: number) => api.post(`/memory/extract/${chatId}`),
  pauseJobs: (chatId: number) => api.post(`/memory/jobs/pause/${chatId}`),
  resumeJobs: (chatId: number, runAfterMs = 0) =>
    api.post(`/memory/jobs/resume/${chatId}`, { runAfterMs }),
  latestPlan: (chatId: number) => api.get(`/memory/plan/${chatId}/latest`),
  // Настройки режима (§17): GET отдаёт все ключи с текущим и дефолтным значением.
  settings: () =>
    api.get<{
      settings: Array<{ key: string; value: string | number | boolean; default: string | number | boolean }>;
      queue: { running: number; intervalMs: number; enabled: boolean; lastTickAt: string | null; lastError: string | null };
    }>('/memory/settings'),
  setSetting: (key: string, value: string | number | boolean) =>
    api.put<{ settings: Array<{ key: string; value: string | number | boolean; default: string | number | boolean }> }>(
      '/memory/settings',
      { key, value }
    ),
  // SSE-лента процессов (§15.2): адрес для new EventSource (токен в query).
  streamUrl: (chatId: number) => {
    const token = localStorage.getItem(STORAGE_KEYS.TOKEN);
    return token ? `/api/memory/index/${chatId}/stream?token=${token}` : `/api/memory/index/${chatId}/stream`;
  },
};

// Hero API
export const heroApi = {
  get: () => api.get<Hero>('/hero'),
  update: (data: Partial<Hero>) => api.put<Hero>('/hero', data),
};

// System Prompts API
export const systemPromptsApi = {
  getAll: () => api.get<{ systemPrompts: SystemPrompt[] }>('/system-prompts'),
  getActive: () => api.get<{ systemPrompt: SystemPrompt }>('/system-prompts/active'),
  getById: (id: number) => api.get<{ systemPrompt: SystemPrompt }>(`/system-prompts/${id}`),
  create: (data: Omit<SystemPrompt, 'id' | 'user_id' | 'created_at' | 'updated_at' | 'is_active'>) =>
    api.post<{ systemPrompt: SystemPrompt }>('/system-prompts', data),
  update: (id: number, data: Partial<SystemPrompt>) =>
    api.put<{ systemPrompt: SystemPrompt }>(`/system-prompts/${id}`, data),
  delete: (id: number) => api.delete(`/system-prompts/${id}`),
  activate: (id: number) => api.put<{ systemPrompt: SystemPrompt }>(`/system-prompts/${id}/activate`),
  migrate: () => api.post<{ migratedCount: number }>('/system-prompts/migrate'),
};

// Context API (token usage tracking)
export const contextApi = {
  getStats: (chatId: number, force = false) =>
    api.get<ContextStats>(`/context/stats/${chatId}`, {
      params: { force },
    }),
  sync: (chatId: number) =>
    api.post<ContextStats>(`/context/sync/${chatId}`),
  getSlots: () => api.get<{ slots: any[] }>('/context/slots'),
  getProps: () => api.get<{ n_ctx: number }>('/context/props'),
};

// Compression API
export const compressionApi = {
  getBlocks: (chatId: number) => api.get<any[]>(`/compression/blocks/${chatId}`),
  compress: (chatId: number, method?: 'fixed' | 'semantic') => 
    api.post<any>(`/compression/compress/${chatId}`, {}, { params: method ? { method } : undefined }),
  compressSemantic: (chatId: number) => api.post<any>(`/compression/compress/${chatId}`, {}, { params: { method: 'semantic' } }),
  compressSelected: (chatId: number, data: { startMessageId: number; endMessageId: number }) =>
    api.post<any>(`/compression/compress-selected/${chatId}`, data),
  updateBlock: (blockId: number, data: { title?: string; summary?: string; is_compressed?: boolean }) =>
    api.put<any>(`/compression/block/${blockId}`, data),
  deleteBlock: (blockId: number) => api.delete(`/compression/block/${blockId}`),
  undoCompression: (chatId: number) => api.post<any>(`/compression/undo/${chatId}`),
  resetCompression: (chatId: number) => api.delete(`/compression/reset/${chatId}`),
  checkNeedsCompression: (chatId: number) => api.get<any>(`/compression/needs/${chatId}`),
  translateBlock: (blockId: number) => api.put<any>(`/compression/block/${blockId}/translate`),
};

// Settings API
export const settingsApi = {
  getAll: () => api.get<Record<string, string>>('/settings'),
  update: (key: string, value: string) => api.put('/settings', { key, value }),
  delete: (key: string) => api.delete(`/settings?key=${encodeURIComponent(key)}`),
};

// Quick Replies API («Быстрый ответ»)
export const quickRepliesApi = {
  getAll: () => api.get<{ quickReplies: string[] }>('/quick-replies'),
  save: (replies: string[]) => api.put<{ quickReplies: string[] }>('/quick-replies', { replies }),
};

// LLM Connections API
export const llmConnectionsApi = {
  getAll: () => api.get<LlmConnection[]>('/llm-connections'),
  getById: (id: number) => api.get<LlmConnection>(`/llm-connections/${id}`),
  getActive: () => api.get<LlmConnection>('/llm-connections/active'),
  getDecrypted: (id: number) => api.get<LlmConnection>(`/llm-connections/${id}/decrypt`),
  showKey: (id: number) => api.get<{ api_key_decrypted: string }>(`/llm-connections/${id}/show-key`),
  create: (data: LlmConnectionCreate) => api.post<LlmConnection>('/llm-connections', data),
  update: (id: number, data: LlmConnectionUpdate) => api.put<LlmConnection>(`/llm-connections/${id}`, data),
  activate: (id: number) => api.put<LlmConnection>(`/llm-connections/${id}/activate`),
  delete: (id: number) => api.delete(`/llm-connections/${id}`),
  switch: (connectionId: number) => api.post<{ success: boolean; connection: any }>('/llm-connections/switch', { connection_id: connectionId }),
  test: (data: { base_url: string; api_key: string; model: string }) => 
    api.post<LlmTestResult>('/llm-connections/test', data),
};

export default api;
