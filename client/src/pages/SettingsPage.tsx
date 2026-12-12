import React, { useState, useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuthContext } from '../contexts/AuthContext';
import { useTheme, ThemeName } from '../contexts/ThemeContext';
import { api, quickRepliesApi, llmConnectionsApi, memoryApi } from '../services/api';
import AppHeader from '../components/common/AppHeader';
import { getVisibleMessageLimit, setVisibleMessageLimit } from '../components/chat/MessageList';
import { CompressionMethod } from '../types/compression';
import { LlmConnection } from '../types';
import { DEFAULT_QUICK_REPLIES, MAX_QUICK_REPLIES } from '../constants/quickReplies';

interface MemorySettingRow {
  key: string;
  value: string | number | boolean;
  default: string | number | boolean;
}

// Числовые параметры режима «Память», которые пользователь может крутить (§17).
// Ключа здесь нет = настраиваемые, но не выставляем (например, seed_auto_lock - служебный).
const MEMORY_ROWS: Array<{ key: string; label: string; hint?: string; step?: number; min?: number }> = [
  { key: 'memory_reasoning_budget_composer', label: 'Мышление композера, токенов', hint: 'Размышление при подборе памяти на ответ.' },
  { key: 'memory_reasoning_budget_extractor', label: 'Мышление экстрактора, токенов', hint: 'Размышление при извлечении фактов из переписки.' },
  { key: 'memory_reasoning_budget_merge', label: 'Мышление сида/слияния, токенов', hint: 'Размышление при посеве мира и слиянии сущностей.' },
  { key: 'memory_composer_max_tokens', label: 'Ответ композера, макс. токенов', hint: 'Должен быть больше бюджета мышления композера.' },
  { key: 'memory_composer_timeout_ms', label: 'Ход агента подбора, мс', hint: 'Потолок одного обращения агента к модели за ответ. 0 - без потолка.' },
  { key: 'memory_aux_timeout_ms', label: 'Фоновый проход (посев, извлечение), мс', hint: 'Потолок одного долгого вызова модели в фоне. Посев мира и батч экстрактора на большом reasoning считаются минутами.' },
  { key: 'memory_backfill_budget_ms', label: 'Догонка истории, бюджет, мс', hint: 'Сколько может длиться одна задача чтения истории в память.' },
  { key: 'memory_window_pairs', label: 'Пар переписки в окне', min: 1 },
  { key: 'memory_window_min_tokens', label: 'Окно, мин. токенов' },
  { key: 'memory_window_max_tokens', label: 'Окно, макс. токенов' },
  { key: 'memory_memory_budget_ratio', label: 'Доля контекста на память (0–1)', step: 0.05, min: 0.05 },
  { key: 'memory_index_active_limit', label: 'Активных сущностей в индексе' },
  { key: 'memory_extract_batch_pairs', label: 'Пар за батч извлечения', min: 1 },
  { key: 'memory_extract_min_chars', label: 'Мин. символов для извлечения' },
  { key: 'memory_read_messages_max', label: 'Сообщений на чтение за ход', min: 1 },
  { key: 'memory_loop_max_iterations', label: 'Макс. итераций агента', min: 1 },
  { key: 'memory_loop_budget_ms', label: 'Цикл подбора на ответ, бюджет, мс', hint: 'Потолок всего цикла подбора памяти (все итерации вместе).' },
  { key: 'memory_loop_max_tokens_read', label: 'Прочитано токенов за ход, лимит' },
];

// 3.1: Supported languages for translation
export const SUPPORTED_LANGUAGES = [
  { code: 'en', name: 'English', flag: '🇺🇸' },
  { code: 'ru', name: 'Русский', flag: '🇷🇺' },
  { code: 'es', name: 'Español', flag: '🇪🇸' },
  { code: 'fr', name: 'Français', flag: '🇫🇷' },
  { code: 'de', name: 'Deutsch', flag: '🇩🇪' },
  { code: 'ja', name: '日本語', flag: '🇯🇵' },
  { code: 'zh', name: '中文', flag: '🇨🇳' },
  { code: 'pt', name: 'Português', flag: '🇧🇷' },
  { code: 'it', name: 'Italiano', flag: '🇮🇹' },
  { code: 'ko', name: '한국어', flag: '🇰🇷' },
  { code: 'tr', name: 'Türkçe', flag: '🇹🇷' },
  { code: 'pl', name: 'Polski', flag: '🇵🇱' },
  { code: 'uk', name: 'Українська', flag: '🇺🇦' },
];

type TranslationProvider = 'google' | 'yandex' | 'libre' | 'llm';

export const DEFAULT_COMPRESSION_INSTRUCTIONS = `Ты — опытный редактор и летописец. Твоя задача — создавать структурированные, информативные краткие пересказы диалогов и событий.

ПРАВИЛА ФОРМАТИРОВАНИЯ ПЕРЕСКАЗА:
- Пиши пересказ в формате с тегами-категориями: [Действия] ... [Диалоги] ... [Изменения] ... [Детали] ...
- Если какой-то категории нет — просто пропусти её
- Пиши фактами, без эмоциональных описаний, запахов, атмосферы
- Сохраняй имена персонажей, названия мест, предметы, концепции
- Описывай конкретные события и их последствия
- Сохраняй информацию о решениях, обещаниях, открытиях персонажей
- Если персонаж получил новый предмет/навык/информацию — обязательно укажи
- Если отношения между персонажами изменились — укажи

СТРУКТУРА КАЖДОЙ КАТЕГОРИИ:
[Действия] — что конкретно сделали персонажи, куда пошли, что предприняли
[Диалоги] — ключевые реплики и их смысл (не дословно, а по сути)
[Изменения] — что изменилось: отношения, локации, статус, знания персонажей
[Детали] — важные сюжетные детали, упоминания будущих событий, загадочные элементы

ПРИМЕР ХОРОШЕГО ПЕРЕСКАЗА:
[Действия] Аэрин и Торин вошли в таверну "Пьяный грифон". Аэрин подошла к стойке и заказала эль, затем подошла к старику-торговцу в углу. [Диалоги] Торговец подтвердил слухи о нападениях на северной дороге и упомянул странные огни над горами. [Изменения] Герои узнали о новой преграде на пути в Северные земли. [Детали] Старик шепнул про "огненных стражей" и предложил 50 золотых за провожатого.`;

const SettingsPage: React.FC = () => {
  const navigate = useNavigate();
  const { user, logout } = useAuthContext();
  const { theme, setTheme } = useTheme();
  
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  
  const [visibleMessageLimit, setVisibleMessageLimitState] = useState(getVisibleMessageLimit());
  const [limitInput, setLimitInput] = useState(String(getVisibleMessageLimit()));
  
  const [soundEnabled, setSoundEnabled] = useState<boolean>(true);
  const [soundLoading, setSoundLoading] = useState<boolean>(false);

  const [expandThinkingAfterGeneration, setExpandThinkingAfterGeneration] = useState<boolean>(false);
  const [expandThinkingLoading, setExpandThinkingLoading] = useState<boolean>(false);
  
  const [notificationVolume, setNotificationVolume] = useState<number>(70);
  const [translationEnabled, setTranslationEnabled] = useState<boolean>(true);
  const [translationLoading, setTranslationLoading] = useState<boolean>(false);
  
  // 3.2-3.4: Translation settings state
  const [translationProvider, setTranslationProvider] = useState<TranslationProvider>('google');
  const [translationDisplayLang, setTranslationDisplayLang] = useState<string>('ru');
  const [translationLibreEndpoint, setTranslationLibreEndpoint] = useState<string>('');
  const [translationLlmSystemPrompt, setTranslationLlmSystemPrompt] = useState<string>('');
  const [translationLlmReasoning, setTranslationLlmReasoning] = useState<boolean>(true);
  const [translationLlmReasoningLoading, setTranslationLlmReasoningLoading] = useState<boolean>(false);
  const [translationParagraph, setTranslationParagraph] = useState<boolean>(true);
  const [translationParagraphLoading, setTranslationParagraphLoading] = useState<boolean>(false);
  const [llmConnections, setLlmConnections] = useState<LlmConnection[]>([]);
  // '' = основное (активное) подключение - значение по умолчанию
  const [translationLlmConnectionId, setTranslationLlmConnectionId] = useState<string>('');
  const [dialogTaggingEnabled, setDialogTaggingEnabled] = useState<boolean>(true);
  const [dialogTaggingLoading, setDialogTaggingLoading] = useState<boolean>(false);

  // Глобальный выключатель защиты от дословных повторов: перекрывает настройку
  // подключения. Выключен = защита не работает ни в одном чате пользователя.
  const [repetitionGuardEnabled, setRepetitionGuardEnabled] = useState<boolean>(true);
  const [repetitionGuardLoading, setRepetitionGuardLoading] = useState<boolean>(false);

  // Compression settings
  const [compressionInstructions, setCompressionInstructions] = useState<string>('');
  const [compressionLoading, setCompressionLoading] = useState<boolean>(false);
  const [compressionSaved, setCompressionSaved] = useState<boolean>(false);
  
  // Compression method setting
  const [compressionMethod, setCompressionMethod] = useState<CompressionMethod>('fixed');
  const [compressionMethodLoading, setCompressionMethodLoading] = useState<boolean>(false);
  
  // Compression reasoning setting
  const [compressionLlmReasoning, setCompressionLlmReasoning] = useState<boolean>(false);
  const [compressionLlmReasoningLoading, setCompressionLlmReasoningLoading] = useState<boolean>(false);

  // Быстрые ответы («Быстрый ответ»)
  const [quickReplies, setQuickReplies] = useState<string[]>(DEFAULT_QUICK_REPLIES);
  const [quickRepliesLoading, setQuickRepliesLoading] = useState<boolean>(false);
  const [quickRepliesSaved, setQuickRepliesSaved] = useState<boolean>(false);
  const [quickRepliesError, setQuickRepliesError] = useState<string | null>(null);

  // Настройки режима «Память» (§17): единый GET со всеми ключами и дефолтами.
  const [memorySettings, setMemorySettings] = useState<MemorySettingRow[]>([]);
  const [memoryDraft, setMemoryDraft] = useState<Record<string, string>>({});
  const [memoryLoading, setMemoryLoading] = useState<boolean>(true);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [memorySavedKey, setMemorySavedKey] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const { data } = await memoryApi.settings();
        if (!alive) return;
        setMemorySettings(data.settings ?? []);
        setMemoryError(null);
      } catch (err) {
        if (alive) setMemoryError('не удалось загрузить настройки памяти');
      } finally {
        if (alive) setMemoryLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const saveMemorySetting = useCallback(async (key: string, value: string | number | boolean) => {
    try {
      const { data } = await memoryApi.setSetting(key, value);
      setMemorySettings(data.settings ?? []);
      // Сбрасываем черновик: сервер вернул значение после клампинга - поле должно
      // показать авторитетное значение, а не набранный вручную выход за диапазон.
      setMemoryDraft((d) => {
        const next = { ...d };
        delete next[key];
        return next;
      });
      setMemoryError(null);
      setMemorySavedKey(key);
      window.setTimeout(() => setMemorySavedKey((cur) => (cur === key ? null : cur)), 1500);
    } catch (err: any) {
      setMemoryError(err?.response?.data?.error ?? 'не удалось сохранить настройку');
    }
  }, []);

  useEffect(() => {
    setLimitInput(String(visibleMessageLimit));
  }, [visibleMessageLimit]);
  
  // Load settings on mount
  useEffect(() => {
    const loadSettings = async () => {
      try {
        const { data } = await api.get('/settings');
        if (data?.sound_enabled !== undefined) {
          setSoundEnabled(data.sound_enabled === 'true');
        }
        if (data?.notification_volume !== undefined) {
          setNotificationVolume(Number(data.notification_volume));
        }
        // 3.2-3.4: Load translation settings from dedicated endpoint
        try {
          const transData = await api.get('/translate/settings');
          if (transData?.data) {
            setTranslationEnabled(transData.data.enabled !== false);
            setTranslationProvider(transData.data.provider || 'google');
            setTranslationDisplayLang(transData.data.displayLang || 'ru');
            setTranslationLibreEndpoint(transData.data.libreEndpoint || '');
            setTranslationLlmSystemPrompt(transData.data.llmSystemPrompt || '');
            setTranslationLlmReasoning(transData.data.llmReasoning !== false); // default true
            setTranslationParagraph(transData.data.paragraphTranslation !== false); // default true
            setTranslationLlmConnectionId(transData.data.llmConnectionId ? String(transData.data.llmConnectionId) : '');
          }
        } catch (transError) {
          console.warn('Failed to load translation settings:', transError);
          if (data?.translation_enabled !== undefined) {
            setTranslationEnabled(data.translation_enabled === 'true');
          }
        }
        try {
          const conns = await llmConnectionsApi.getAll();
          if (Array.isArray(conns.data)) {
            setLlmConnections(conns.data);
          }
        } catch (connsError) {
          console.warn('Failed to load LLM connections:', connsError);
        }
        if (data?.dialog_tagging_enabled !== undefined) {
          setDialogTaggingEnabled(data.dialog_tagging_enabled === 'true');
        }
        // Семантика как у серверного isRepetitionGuardEnabled: по умолчанию
        // включено, выключается только явным значением 'false'
        if (data?.repetition_guard_enabled !== undefined) {
          setRepetitionGuardEnabled(data.repetition_guard_enabled !== 'false');
        }
        if (data?.compression_system_instructions !== undefined) {
          setCompressionInstructions(data.compression_system_instructions || '');
        }
        if (data?.compression_method !== undefined) {
          setCompressionMethod(data.compression_method as CompressionMethod);
        }
        if (data?.compression_llm_reasoning !== undefined) {
          setCompressionLlmReasoning(data.compression_llm_reasoning === 'true' || data.compression_llm_reasoning === '1');
        }
        if (data?.expand_thinking_after_generation !== undefined) {
          setExpandThinkingAfterGeneration(data.expand_thinking_after_generation === 'true');
        }
        try {
          const qrData = await quickRepliesApi.getAll();
          if (Array.isArray(qrData.data.quickReplies) && qrData.data.quickReplies.length > 0) {
            setQuickReplies(qrData.data.quickReplies);
          }
        } catch (qrError) {
          console.warn('Failed to load quick replies:', qrError);
        }
      } catch (error) {
        console.error('Failed to load settings:', error);
      }
    };
    loadSettings();
  }, []);

  const handleTranslationToggle = async () => {
    const newValue = !translationEnabled;
    setTranslationEnabled(newValue);
    setTranslationLoading(true);
    try {
      await api.put('/translate/settings', { enabled: newValue });
    } catch (error) {
      console.error('Failed to save translation setting:', error);
      setTranslationEnabled(!newValue); // Revert on error
    } finally {
      setTranslationLoading(false);
    }
  };

  const handleTranslationConnectionChange = async (value: string) => {
    const prev = translationLlmConnectionId;
    setTranslationLlmConnectionId(value);
    try {
      await api.put('/translate/settings', { llmConnectionId: value === '' ? null : Number(value) });
    } catch (error) {
      console.error('Failed to save translation LLM connection:', error);
      setTranslationLlmConnectionId(prev); // Revert on error
    }
  };

  const handleDialogTaggingToggle = async () => {
    const newValue = !dialogTaggingEnabled;
    setDialogTaggingEnabled(newValue);
    setDialogTaggingLoading(true);
    try {
      await api.put('/settings', { key: 'dialog_tagging_enabled', value: String(newValue) });
    } catch (error) {
      console.error('Failed to save dialog tagging setting:', error);
      setDialogTaggingEnabled(!newValue); // Revert on error
    } finally {
      setDialogTaggingLoading(false);
    }
  };

  const handleRepetitionGuardToggle = async () => {
    const newValue = !repetitionGuardEnabled;
    setRepetitionGuardEnabled(newValue);
    setRepetitionGuardLoading(true);
    try {
      await api.put('/settings', { key: 'repetition_guard_enabled', value: String(newValue) });
    } catch (error) {
      console.error('Failed to save repetition guard setting:', error);
      setRepetitionGuardEnabled(!newValue); // Revert on error
    } finally {
      setRepetitionGuardLoading(false);
    }
  };

  // Compression instructions handlers
  const handleSaveCompressionInstructions = async () => {
    setCompressionLoading(true);
    setCompressionSaved(false);
    try {
      await api.put('/settings', {
        key: 'compression_system_instructions',
        value: compressionInstructions,
      });
      setCompressionSaved(true);
      setTimeout(() => setCompressionSaved(false), 3000);
    } catch (error) {
      console.error('Failed to save compression instructions:', error);
    } finally {
      setCompressionLoading(false);
    }
  };

  const handleResetCompressionInstructions = async () => {
    if (confirm('Сбросить на стандартные инструкции? Ваши изменения будут удалены.')) {
      setCompressionLoading(true);
      try {
        await api.delete('/settings?key=compression_system_instructions');
        setCompressionInstructions(DEFAULT_COMPRESSION_INSTRUCTIONS);
        setCompressionSaved(true);
        setTimeout(() => setCompressionSaved(false), 3000);
      } catch (error: any) {
        // 404 means the setting doesn't exist (already reset) - treat as success
        if (error.response?.status === 404) {
          setCompressionInstructions(DEFAULT_COMPRESSION_INSTRUCTIONS);
          setCompressionSaved(true);
          setTimeout(() => setCompressionSaved(false), 3000);
        } else {
          console.error('Failed to reset compression instructions:', error);
        }
      } finally {
        setCompressionLoading(false);
      }
    }
  };

  // Compression method handler
  const handleCompressionMethodChange = async (method: CompressionMethod) => {
    setCompressionMethod(method);
    setCompressionMethodLoading(true);
    try {
      await api.put('/settings', { key: 'compression_method', value: method });
    } catch (error) {
      console.error('Failed to save compression method:', error);
      // Revert on error
      setCompressionMethod(method === 'fixed' ? 'semantic' : 'fixed');
    } finally {
      setCompressionMethodLoading(false);
    }
  };

  // Compression reasoning handler
  const handleCompressionReasoningToggle = async () => {
    const newValue = !compressionLlmReasoning;
    setCompressionLlmReasoning(newValue);
    setCompressionLlmReasoningLoading(true);
    try {
      await api.put('/settings', { key: 'compression_llm_reasoning', value: String(newValue) });
    } catch (error) {
      console.error('Failed to save compression reasoning setting:', error);
      setCompressionLlmReasoning(!newValue);
    } finally {
      setCompressionLlmReasoningLoading(false);
    }
  };

  // Быстрые ответы: редактирование списка (1..MAX_QUICK_REPLIES)
  const handleQuickReplyChange = (index: number, value: string) => {
    setQuickReplies(prev => prev.map((reply, i) => (i === index ? value : reply)));
    setQuickRepliesSaved(false);
    setQuickRepliesError(null);
  };

  const handleQuickReplyAdd = () => {
    if (quickReplies.length >= MAX_QUICK_REPLIES) return;
    setQuickReplies(prev => [...prev, '']);
    setQuickRepliesSaved(false);
    setQuickRepliesError(null);
  };

  const handleQuickReplyDelete = (index: number) => {
    if (quickReplies.length <= 1) return;
    setQuickReplies(prev => prev.filter((_, i) => i !== index));
    setQuickRepliesSaved(false);
    setQuickRepliesError(null);
  };

  const handleSaveQuickReplies = async () => {
    const cleaned = quickReplies.map(reply => reply.trim());
    if (cleaned.some(reply => !reply)) {
      setQuickRepliesError('Быстрый ответ не может быть пустым');
      return;
    }
    setQuickRepliesError(null);
    setQuickRepliesLoading(true);
    setQuickRepliesSaved(false);
    try {
      const { data } = await quickRepliesApi.save(cleaned);
      setQuickReplies(data.quickReplies);
      setQuickRepliesSaved(true);
      setTimeout(() => setQuickRepliesSaved(false), 3000);
    } catch (error) {
      console.error('Failed to save quick replies:', error);
      setQuickRepliesError('Не удалось сохранить быстрые ответы');
    } finally {
      setQuickRepliesLoading(false);
    }
  };
  
  const handleSaveLimit = useCallback(() => {
    const parsed = parseInt(limitInput, 10);
    if (!isNaN(parsed) && parsed > 0) {
      setVisibleMessageLimit(parsed);
      setVisibleMessageLimitState(parsed);
    } else {
      setLimitInput(String(visibleMessageLimit));
    }
  }, [limitInput, visibleMessageLimit]);
  
  const handleSoundToggle = async () => {
    const newValue = !soundEnabled;
    setSoundEnabled(newValue);
    setSoundLoading(true);
    try {
      await api.put('/settings', { key: 'sound_enabled', value: String(newValue) });
    } catch (error) {
      console.error('Failed to save sound setting:', error);
      setSoundEnabled(!newValue); // Revert on error
    } finally {
      setSoundLoading(false);
    }
  };

  const handleExpandThinkingToggle = async () => {
    const newValue = !expandThinkingAfterGeneration;
    setExpandThinkingAfterGeneration(newValue);
    setExpandThinkingLoading(true);
    try {
      await api.put('/settings', { key: 'expand_thinking_after_generation', value: String(newValue) });
    } catch (error) {
      console.error('Failed to save expand thinking setting:', error);
      setExpandThinkingAfterGeneration(!newValue); // Revert on error
    } finally {
      setExpandThinkingLoading(false);
    }
  };
  
  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const newVolume = Number(e.target.value);
    setNotificationVolume(newVolume);
    api.put('/settings', { key: 'notification_volume', value: String(newVolume) }).catch(err => {
      console.error('Failed to save volume setting:', err);
    });
  };
  
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isChangingPassword, setIsChangingPassword] = useState(false);
  const [passwordMessage, setPasswordMessage] = useState<{ type: 'success' | 'error', text: string } | null>(null);

  const handleLogout = useCallback(() => {
    logout();
    navigate('/login');
  }, [logout, navigate]);

  const handleChangePassword = useCallback(async () => {
    // Validation
    if (!oldPassword || !newPassword || !confirmPassword) {
      setPasswordMessage({ type: 'error', text: 'Заполните все поля' });
      return;
    }
    
    if (newPassword !== confirmPassword) {
      setPasswordMessage({ type: 'error', text: 'Новые пароли не совпадают' });
      return;
    }
    
    if (newPassword.length < 6) {
      setPasswordMessage({ type: 'error', text: 'Новый пароль должен быть не менее 6 символов' });
      return;
    }

    setIsChangingPassword(true);
    setPasswordMessage(null);

    try {
      await api.post('/auth/change-password', {
        old_password: oldPassword,
        new_password: newPassword,
      });
      
      setPasswordMessage({ type: 'success', text: 'Пароль успешно изменен' });
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err: any) {
      setPasswordMessage({
        type: 'error',
        text: err.response?.data?.message || 'Ошибка при смене пароля'
      });
    } finally {
      setIsChangingPassword(false);
    }
  }, [oldPassword, newPassword, confirmPassword]);

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-900 via-gray-800 to-gray-900">
      {/* Header */}
      <AppHeader title="Настройки" />

      {/* Main content */}
      <div className="container mx-auto px-4 py-8 pb-24 md:pb-8">
        <div className="max-w-2xl mx-auto space-y-6">
          {/* User info card */}
          <div className="bg-gray-800/50 rounded-2xl border border-gray-700 p-6">
            <h2 className="text-xl font-bold text-white mb-6">Профиль пользователя</h2>
            
            <div className="flex items-center gap-6">
              <div className="w-20 h-20 rounded-full bg-gradient-to-br from-blue-600 to-blue-500 flex items-center justify-center flex-shrink-0">
                <span className="text-white text-3xl font-bold">
                  {user?.username?.charAt(0).toUpperCase() || 'U'}
                </span>
              </div>
              <div className="flex-1">
                <div className="mb-3">
                  <p className="text-gray-400 text-sm mb-1">Логин</p>
                  <p className="text-white font-semibold text-xl">
                    {user?.username || 'Пользователь'}
                  </p>
                </div>
                <div>
                  <p className="text-gray-400 text-sm mb-1">ID пользователя</p>
                  <p className="text-white font-mono text-lg">
                    {user?.id ?? '-'}
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* Design / theme picker */}
          <div className="bg-gray-800/50 rounded-2xl border border-gray-700 p-6">
            <h2 className="text-xl font-bold text-white mb-2">Оформление</h2>
            <p className="text-sm text-gray-400 mb-5">
              Внешний вид интерфейса. Расположение элементов не меняется — различаются
              только цвета, акцент и форма углов. Выбор сохраняется в этом браузере.
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" role="radiogroup" aria-label="Тема интерфейса">
              {([
                {
                  id: 'classic' as ThemeName,
                  name: 'Classic',
                  desc: 'Нейтральный серый, мягкие скруглённые углы.',
                  swatch: { bg: '#111827', panel: '#1f2937', accent: '#3b82f6', radius: '10px' },
                },
                {
                  id: 'modern' as ThemeName,
                  name: 'Modern',
                  desc: 'Графит, акцент индиго, острые углы.',
                  swatch: { bg: '#0a0d14', panel: '#12161e', accent: '#5a56e8', radius: '2px' },
                },
              ]).map((opt) => {
                const active = theme === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setTheme(opt.id)}
                    className={`text-left p-4 rounded-lg border transition ${
                      active
                        ? 'border-blue-500 bg-gray-700/60 ring-1 ring-blue-500'
                        : 'border-gray-700 bg-gray-700/30 hover:bg-gray-700/50'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-3">
                      <span className="font-semibold text-white">{opt.name}</span>
                      {active && <span className="text-xs text-blue-400">активно</span>}
                    </div>
                    {/* Мини-превью темы (инлайн-стили: показывают облик независимо от текущей темы) */}
                    <div
                      className="h-16 w-full flex items-center gap-2 p-2 border"
                      style={{ backgroundColor: opt.swatch.bg, borderColor: opt.swatch.panel, borderRadius: opt.swatch.radius }}
                    >
                      <span style={{ backgroundColor: opt.swatch.accent, borderRadius: opt.swatch.radius, height: '100%', width: '38%' }} />
                      <span style={{ backgroundColor: opt.swatch.panel, borderRadius: opt.swatch.radius, height: '100%', width: '26%' }} />
                      <span style={{ backgroundColor: opt.swatch.panel, borderRadius: '9999px', height: '10px', width: '10px' }} />
                    </div>
                    <p className="text-xs text-gray-400 mt-3">{opt.desc}</p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Display settings */}
          <div className="bg-gray-800/50 rounded-2xl border border-gray-700 p-6">
            <h2 className="text-xl font-bold text-white mb-6">Отображение</h2>
            
            <div className="space-y-4">
              <div>
                <label htmlFor="visibleLimit" className="block text-sm font-medium text-gray-300 mb-2">
                  Лимит отображаемых сообщений
                </label>
                <p className="text-xs text-gray-400 mb-3">
                  Оптимизация производительности: на экране отображается только указанное количество сообщений одновременно.
                  Вся история сохраняется и доступна при прокрутке.
                </p>
                <div className="flex items-center gap-3">
                  <input
                    type="number"
                    id="visibleLimit"
                    value={limitInput}
                    onChange={(e) => setLimitInput(e.target.value)}
                    min="10"
                    max="500"
                    className="w-32 px-4 py-3 bg-gray-700/50 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-white placeholder-gray-500"
                    placeholder="50"
                  />
                  <button
                    onClick={handleSaveLimit}
                    className="py-3 px-6 bg-blue-600 hover:bg-blue-500 rounded-lg font-semibold text-white transition"
                  >
                    Применить
                  </button>
                </div>
                <p className="text-xs text-gray-500 mt-2">
                  Текущий лимит: {visibleMessageLimit} сообщений
                </p>
              </div>

              <div className="flex items-center justify-between">
                <div>
                  <p className="text-gray-300 font-medium">Разворачивать мысли после генерации</p>
                  <p className="text-sm text-gray-400 mt-1">
                    При включении блок мыслей в новом сообщении LLM открывается автоматически. По умолчанию сообщения показываются свёрнутыми. Ручное сворачивание/разворачивание отдельных сообщений имеет приоритет над этой настройкой.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleExpandThinkingToggle}
                  disabled={expandThinkingLoading}
                  className={`${
                    expandThinkingAfterGeneration ? 'bg-blue-600' : 'bg-gray-300 dark:bg-gray-600'
                  } relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2`}
                  role="switch"
                  aria-checked={expandThinkingAfterGeneration}
                >
                  <span
                    className={`${
                      expandThinkingAfterGeneration ? 'translate-x-6' : 'translate-x-1'
                    } inline-block h-4 w-4 transform rounded-full bg-white transition-transform`}
                  />
                </button>
              </div>
            </div>
          </div>

          {/* Quick replies section («Быстрый ответ») */}
          <div className="bg-gray-800/50 rounded-2xl border border-gray-700 p-6">
            <h2 className="text-xl font-bold text-white mb-2">Быстрые ответы</h2>
            <p className="text-sm text-gray-400 mb-4">
              Варианты сообщений, которые показываются в окне «Быстрый ответ», когда нажимаешь
              «Отправить» с пустым полем ввода. От 1 до {MAX_QUICK_REPLIES} вариантов.
            </p>

            <div className="space-y-3">
              {quickReplies.map((reply, index) => (
                <div key={index} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={reply}
                    maxLength={500}
                    onChange={(e) => handleQuickReplyChange(index, e.target.value)}
                    className="flex-1 min-w-0 px-3 py-2.5 bg-gray-700/50 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-white placeholder-gray-500"
                    placeholder="Текст быстрого ответа"
                    aria-label={`Быстрый ответ ${index + 1}`}
                  />
                  <button
                    onClick={() => handleQuickReplyDelete(index)}
                    disabled={quickReplies.length <= 1}
                    className="p-2.5 bg-gray-700 hover:bg-red-600/80 text-gray-300 hover:text-white disabled:opacity-40 disabled:hover:bg-gray-700 rounded-lg transition shrink-0"
                    title="Удалить быстрый ответ"
                    aria-label={`Удалить быстрый ответ ${index + 1}`}
                  >
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                    </svg>
                  </button>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-3 mt-4">
              <button
                onClick={handleQuickReplyAdd}
                disabled={quickReplies.length >= MAX_QUICK_REPLIES}
                className="py-2.5 px-4 bg-gray-700 hover:bg-gray-600 disabled:opacity-40 rounded-lg text-white font-medium transition"
              >
                Добавить
              </button>
              <button
                onClick={handleSaveQuickReplies}
                disabled={quickRepliesLoading}
                className="py-2.5 px-6 bg-blue-600 hover:bg-blue-500 disabled:opacity-60 rounded-lg font-semibold text-white transition"
              >
                Сохранить
              </button>
              <span className="text-xs text-gray-500">{quickReplies.length} из {MAX_QUICK_REPLIES}</span>
              {quickRepliesSaved && <span className="text-sm text-green-400">Сохранено</span>}
            </div>

            {quickRepliesError && (
              <p className="text-sm text-red-400 mt-2">{quickRepliesError}</p>
            )}
          </div>

          {/* Notifications section */}
          <div className="bg-gray-800/50 rounded-2xl border border-gray-700 p-6">
            <h2 className="text-xl font-bold text-white mb-6">Уведомления</h2>
            
            <div className="flex items-center justify-between">
              <div>
                <p className="text-gray-300 font-medium">Звук уведомлений</p>
                <p className="text-sm text-gray-400 mt-1">
                  Воспроизводить звук, когда ИИ закончит генерацию сообщения
                </p>
              </div>
              <button
                type="button"
                onClick={handleSoundToggle}
                disabled={soundLoading}
                className={`${
                  soundEnabled ? 'bg-blue-600' : 'bg-gray-300 dark:bg-gray-600'
                } relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2`}
                role="switch"
                aria-checked={soundEnabled}
              >
                <span
                  className={`${
                    soundEnabled ? 'translate-x-6' : 'translate-x-1'
                  } inline-block h-4 w-4 transform rounded-full bg-white transition-transform`}
                />
              </button>
            </div>
            
            <div className="mt-4">
              <div className="flex items-center justify-between">
                <label htmlFor="notification-volume" className="text-sm text-gray-300">
                  Громкость уведомления
                </label>
                <span className="text-sm text-gray-400">{notificationVolume}%</span>
              </div>
              <input
                type="range"
                id="notification-volume"
                min="0"
                max="100"
                value={notificationVolume}
                onChange={handleVolumeChange}
                className="w-full mt-2 h-2 bg-gray-600 rounded-lg appearance-none cursor-pointer accent-blue-500"
              />
              <div className="flex justify-between text-xs text-gray-500 mt-1">
                <span>Тихо</span>
                <span>Громко</span>
              </div>
            </div>
          </div>

            {/* Dialog Tagging section */}
            <div className="bg-gray-800/50 rounded-2xl border border-gray-700 p-6">
              <h2 className="text-xl font-bold text-white mb-6">Подсветка диалогов</h2>
              
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-gray-300 font-medium">Генерация тегов подсветки</p>
                  <p className="text-sm text-gray-400 mt-1">
                    Автоматически генерировать теги {'<speech>'}, {'<narration>'}, {'<monologue>'} для стилизованного отображения диалогов. Отключение экономит токены.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleDialogTaggingToggle}
                  disabled={dialogTaggingLoading}
                  className={`${
                    dialogTaggingEnabled ? 'bg-blue-600' : 'bg-gray-400'
                  } relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full p-0.5 transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 focus:ring-offset-gray-900`}
                  role="switch"
                  aria-checked={dialogTaggingEnabled}
                >
                  <span
                    className={`${
                      dialogTaggingEnabled ? 'translate-x-5' : 'translate-x-0'
                    } inline-block h-6 w-6 transform rounded-full bg-white shadow transition duration-200 ease-in-out`}
                  />
                </button>
              </div>
            </div>

            {/* Repetition guard section (глобальный выключатель защиты от повторов) */}
            <div className="bg-gray-800/50 rounded-2xl border border-gray-700 p-6">
              <h2 className="text-xl font-bold text-white mb-2">Защита от повторов</h2>
              <p className="text-sm text-gray-400 mb-6">
                Если новый ответ ассистента начинает дословно как предыдущий, генерация
                обрывается и повторяется один раз с другим сэмплированием. Когда защита
                включена, дополнительно действует настройка «Защита от дословных повторов»
                на странице «Подключения».
              </p>

              <div className="flex items-center justify-between">
                <div>
                  <p className="text-gray-300 font-medium">Защита от дословных повторов</p>
                  <p className="text-sm text-gray-400 mt-1">
                    Выключите, если сообщения по сюжету должны начинаться одинаково и защита
                    срабатывает ложно: генерация никогда не будет прерываться из-за повтора
                    начала ответа.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleRepetitionGuardToggle}
                  disabled={repetitionGuardLoading}
                  className={`${
                    repetitionGuardEnabled ? 'bg-blue-600' : 'bg-gray-400'
                  } relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full p-0.5 transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 focus:ring-offset-gray-900`}
                  role="switch"
                  aria-checked={repetitionGuardEnabled}
                >
                  <span
                    className={`${
                      repetitionGuardEnabled ? 'translate-x-5' : 'translate-x-0'
                    } inline-block h-6 w-6 transform rounded-full bg-white shadow transition duration-200 ease-in-out`}
                  />
                </button>
              </div>
            </div>

            {/* Memory mode section (режим «Память», §17) */}
            <div className="bg-gray-800/50 rounded-2xl border border-gray-700 p-6">
              <h2 className="text-xl font-bold text-white mb-2">Память</h2>
              <p className="text-sm text-gray-400 mb-6">
                Параметры фоновой памяти для чатов в режиме «Память»: бюджеты размышления
                вспомогательных проходов, размер окна и подбора. Значения применяются ко всем
                память-чатам сразу.
              </p>

              {memoryError && (
                <div className="text-sm text-red-300 bg-red-950/40 rounded-lg px-3 py-2 mb-4">{memoryError}</div>
              )}

              {memoryLoading ? (
                <div className="text-sm text-gray-500">Загрузка настроек памяти…</div>
              ) : memorySettings.length === 0 ? (
                <div className="text-sm text-gray-500">Режим «Память» недоступен.</div>
              ) : (
                <div className="space-y-4">
                  {(() => {
                    const mode = memorySettings.find((s) => s.key === 'memory_default_mode');
                    if (!mode) return null;
                    const value = String(memoryDraft['memory_default_mode'] ?? mode.value);
                    return (
                      <div className="flex items-center justify-between gap-4">
                        <div>
                          <p className="text-gray-300 font-medium">Режим нового чата по умолчанию</p>
                          <p className="text-sm text-gray-400 mt-1">
                            Какой контекст выбирают чаты при создании: полную историю или режим «Память».
                          </p>
                        </div>
                        <select
                          value={value}
                          onChange={(e) => {
                            const v = e.target.value;
                            setMemoryDraft((d) => ({ ...d, memory_default_mode: v }));
                            void saveMemorySetting('memory_default_mode', v);
                          }}
                          className="px-3 py-2 bg-gray-700/50 border border-gray-600 rounded-lg text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                        >
                          <option value="full">Полная история</option>
                          <option value="memory">Память</option>
                        </select>
                      </div>
                    );
                  })()}

                  {(() => {
                    const row = memorySettings.find((s) => s.key === 'memory_reasoning');
                    if (!row) return null;
                    const reasoningOn = row.value !== false && row.value !== 'false';
                    return (
                      <div className="flex items-center justify-between gap-4">
                        <div>
                          <p className="text-gray-300 font-medium">Reasoning (размышления модели)</p>
                          <p className="text-sm text-gray-400 mt-1">
                            Использовать размышления модели во всех проходах памяти (посев, извлечение,
                            подбор). Отключение ускоряет генерацию: модель отвечает сразу, без «мыслей».
                          </p>
                          {memorySavedKey === 'memory_reasoning' && (
                            <p className="text-xs text-emerald-400 mt-1">сохранено</p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => void saveMemorySetting('memory_reasoning', !reasoningOn)}
                          className={`${
                            reasoningOn ? 'bg-blue-600' : 'bg-gray-400'
                          } relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full p-0.5 transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 focus:ring-offset-gray-900`}
                          role="switch"
                          aria-checked={reasoningOn}
                        >
                          <span
                            className={`${
                              reasoningOn ? 'translate-x-5' : 'translate-x-0'
                            } inline-block h-6 w-6 transform rounded-full bg-white shadow transition duration-200 ease-in-out`}
                          />
                        </button>
                      </div>
                    );
                  })()}

                  <div className="grid gap-4 sm:grid-cols-2">
                    {MEMORY_ROWS.map((row) => {
                      const found = memorySettings.find((s) => s.key === row.key);
                      if (!found) return null;
                      const valueStr = String(found.value);
                      const inputVal = memoryDraft[row.key] ?? valueStr;
                      const isDefault = valueStr === String(found.default);
                      return (
                        <div key={row.key} className="flex flex-col gap-1">
                          <label className="block text-sm font-medium text-gray-300">{row.label}</label>
                          {row.hint && <p className="text-xs text-gray-500">{row.hint}</p>}
                          <div className="flex items-center gap-2">
                            <input
                              type="number"
                              value={inputVal}
                              min={row.min}
                              step={row.step ?? 1}
                              onChange={(e) => setMemoryDraft((d) => ({ ...d, [row.key]: e.target.value }))}
                              onBlur={() => {
                                const raw = memoryDraft[row.key];
                                if (raw === undefined) return;
                                const num = Number(raw);
                                if (!Number.isFinite(num)) {
                                  setMemoryDraft((d) => {
                                    const next = { ...d };
                                    delete next[row.key];
                                    return next;
                                  });
                                  return;
                                }
                                if (row.min !== undefined && num < row.min) return;
                                void saveMemorySetting(row.key, num);
                              }}
                              className="w-28 px-3 py-2 bg-gray-700/50 border border-gray-600 rounded-lg text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                            />
                            {!isDefault && (
                              <button
                                onClick={() => {
                                  setMemoryDraft((d) => {
                                    const next = { ...d };
                                    delete next[row.key];
                                    return next;
                                  });
                                  void saveMemorySetting(row.key, found.default);
                                }}
                                className="text-xs px-2 py-1 rounded bg-gray-700 hover:bg-gray-600 text-gray-300"
                                title={`Сбросить к ${String(found.default)}`}
                              >
                                ↺ {String(found.default)}
                              </button>
                            )}
                            {memorySavedKey === row.key && <span className="text-xs text-emerald-400">сохранено</span>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Translation section */}
            <div className="bg-gray-800/50 rounded-2xl border border-gray-700 p-6">
              <h2 className="text-xl font-bold text-white mb-6">Перевод</h2>
              
              {/* Translation Toggle */}
              <div className="flex items-center justify-between mb-6">
                <div>
                  <p className="text-gray-300 font-medium">Автоматический перевод</p>
                  <p className="text-sm text-gray-400 mt-1">
                    Переводить сообщения для отправки ИИ. При отключении ИИ будет получать сообщения на исходном языке.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleTranslationToggle}
                  disabled={translationLoading}
                  className={`${
                    translationEnabled ? 'bg-blue-600' : 'bg-gray-400'
                  } relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full p-0.5 transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 focus:ring-offset-gray-900`}
                  role="switch"
                  aria-checked={translationEnabled}
                >
                  <span
                    className={`${
                      translationEnabled ? 'translate-x-5' : 'translate-x-0'
                    } inline-block h-6 w-6 transform rounded-full bg-white shadow transition duration-200 ease-in-out`}
                  />
                </button>
              </div>

              {/* 3.2: Provider Dropdown */}
              <div className="mb-6">
                <label htmlFor="translation-provider" className="block text-sm font-medium text-gray-300 mb-2">
                  Провайдер перевода
                </label>
                <select
                  id="translation-provider"
                  value={translationProvider}
                  onChange={async (e) => {
                    setTranslationProvider(e.target.value as TranslationProvider);
                    try {
                      await api.put('/translate/settings', { provider: e.target.value });
                    } catch (err) {
                      console.error('Failed to save provider:', err);
                      setTranslationProvider('google');
                    }
                  }}
                  className="w-full px-4 py-3 bg-gray-700/50 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-white"
                >
                  <option value="google">Google Translate (бесплатный)</option>
                  <option value="yandex">Yandex Translate (бесплатный)</option>
                  <option value="libre">LibreTranslate (свой сервер)</option>
                  <option value="llm">LLM (через локальную модель)</option>
                </select>
              </div>

              {/* LLM Connection Selector */}
              {translationProvider === 'llm' && (
                <div className="mb-6">
                  <label htmlFor="translation-llm-connection" className="block text-sm font-medium text-gray-300 mb-2">
                    Подключение для перевода через LLM
                  </label>
                  <p className="text-xs text-gray-400 mb-3">
                    Какое API-подключение (со страницы «Подключения») использовать для перевода.
                    По умолчанию — основное (текущее активное) подключение.
                  </p>
                  <select
                    id="translation-llm-connection"
                    value={translationLlmConnectionId}
                    onChange={(e) => handleTranslationConnectionChange(e.target.value)}
                    className="w-full px-4 py-3 bg-gray-700/50 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-white"
                  >
                    <option value="">Основное подключение (текущее)</option>
                    {llmConnections.map((conn) => (
                      <option key={conn.id} value={String(conn.id)}>
                        {conn.name} · {conn.model}{conn.is_active === 1 ? ' (основное)' : ''}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Paragraph (поабзацный) Translation Toggle */}
              <div className="flex items-center justify-between mb-6">
                <div>
                  <p className="text-gray-300 font-medium">Переводить абзацами для экономии токенов</p>
                  <p className="text-sm text-gray-400 mt-1">
                    При редактировании сообщения переводятся только изменённые абзацы, остальные переиспользуются.
                    Отключите, если переводу нужен полный контекст — тогда текст отправляется целиком, это
                    дольше и дороже по токенам, но качественнее.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    const newValue = !translationParagraph;
                    setTranslationParagraph(newValue);
                    setTranslationParagraphLoading(true);
                    try {
                      await api.put('/translate/settings', { paragraphTranslation: newValue });
                    } catch (err) {
                      console.error('Failed to save paragraph translation setting:', err);
                      setTranslationParagraph(!newValue);
                    } finally {
                      setTranslationParagraphLoading(false);
                    }
                  }}
                  disabled={translationParagraphLoading}
                  className={`${
                    translationParagraph ? 'bg-blue-600' : 'bg-gray-400'
                  } relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full p-0.5 transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 focus:ring-offset-gray-900`}
                  role="switch"
                  aria-checked={translationParagraph}
                >
                  <span
                    className={`${
                      translationParagraph ? 'translate-x-5' : 'translate-x-0'
                    } inline-block h-6 w-6 transform rounded-full bg-white shadow transition duration-200 ease-in-out`}
                  />
                </button>
              </div>

              {/* LLM Reasoning Toggle */}
              {translationProvider === 'llm' && (
                <div className="flex items-center justify-between mb-6">
                  <div>
                    <p className="text-gray-300 font-medium">Reasoning (размышления модели)</p>
                    <p className="text-sm text-gray-400 mt-1">
                      Включить режим размышлений для LLM. Модель будет показывать свои мысли перед переводом. Отключение ускоряет перевод.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      const newValue = !translationLlmReasoning;
                      setTranslationLlmReasoning(newValue);
                      setTranslationLlmReasoningLoading(true);
                      try {
                        await api.put('/translate/settings', { llmReasoning: newValue });
                      } catch (err) {
                        console.error('Failed to save reasoning setting:', err);
                        setTranslationLlmReasoning(!newValue);
                      } finally {
                        setTranslationLlmReasoningLoading(false);
                      }
                    }}
                    disabled={translationLlmReasoningLoading}
                    className={`${
                      translationLlmReasoning ? 'bg-blue-600' : 'bg-gray-400'
                    } relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full p-0.5 transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 focus:ring-offset-gray-900`}
                    role="switch"
                    aria-checked={translationLlmReasoning}
                  >
                    <span
                      className={`${
                        translationLlmReasoning ? 'translate-x-5' : 'translate-x-0'
                      } inline-block h-6 w-6 transform rounded-full bg-white shadow transition duration-200 ease-in-out`}
                    />
                  </button>
                </div>
              )}

              {/* LLM System Prompt */}
              {translationProvider === 'llm' && (
                <div className="mb-6">
                  <label htmlFor="llm-system-prompt" className="block text-sm font-medium text-gray-300 mb-2">
                    Системный промпт для LLM перевода
                  </label>
                  <p className="text-xs text-gray-400 mb-3">
                    Настройте инструкцию для LLM. Используйте {'{sourceLang}'} и {'{targetLang}'} как переменные.
                  </p>
                  <textarea
                    id="llm-system-prompt"
                    value={translationLlmSystemPrompt}
                    onChange={(e) => setTranslationLlmSystemPrompt(e.target.value)}
                    onBlur={async () => {
                      try {
                        await api.put('/translate/settings', { llmSystemPrompt: translationLlmSystemPrompt });
                      } catch (err) {
                        console.error('Failed to save LLM system prompt:', err);
                      }
                    }}
                    rows={5}
                    placeholder={`You are a professional translator. Translate from {sourceLang} to {targetLang}. Output ONLY the translation.`}
                    className="w-full px-4 py-3 bg-gray-700/50 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-white placeholder-gray-500 resize-y font-mono text-sm"
                  />
                  <div className="flex gap-2 mt-2">
                    {translationLlmSystemPrompt === '' && (
                      <button
                        onClick={async () => {
                          const def = `You are a professional translator. Translate the following text from {sourceLang} to {targetLang}. Output ONLY the translated text, nothing else. Do not add explanations, comments, or formatting. Preserve the original tone, style, and meaning. Keep any special formatting like line breaks.`;
                          setTranslationLlmSystemPrompt(def);
                          try { await api.put('/translate/settings', { llmSystemPrompt: def }); } catch (err) { console.error(err); }
                        }}
                        className="text-xs text-blue-400 hover:text-blue-300"
                      >
                        Использовать стандартный
                      </button>
                    )}
                    {translationLlmSystemPrompt !== '' && (
                      <button
                        onClick={async () => {
                          setTranslationLlmSystemPrompt('');
                          try { await api.put('/translate/settings', { llmSystemPrompt: '' }); } catch (err) { console.error(err); }
                        }}
                        className="text-xs text-gray-400 hover:text-gray-300"
                      >
                        Сбросить
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* 3.3: LibreTranslate URL Input */}
              {translationProvider === 'libre' && (
                <div className="mb-6">
                  <label htmlFor="libre-endpoint" className="block text-sm font-medium text-gray-300 mb-2">
                    LibreTranslate URL
                  </label>
                  <input
                    type="text"
                    id="libre-endpoint"
                    value={translationLibreEndpoint}
                    onChange={async (e) => {
                      setTranslationLibreEndpoint(e.target.value);
                      try {
                        await api.put('/translate/settings', { libreEndpoint: e.target.value });
                      } catch (err) {
                        console.error('Failed to save LibreTranslate URL:', err);
                      }
                    }}
                    placeholder="https://libretranslate.example.com"
                    className="w-full px-4 py-3 bg-gray-700/50 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-white placeholder-gray-500"
                  />
                  <p className="text-xs text-gray-500 mt-2">
                    URL вашего LibreTranslate сервера (должен быть доступен из браузера)
                  </p>
                </div>
              )}

              {/* 3.4: Display Language Dropdown */}
              <div className="mb-4">
                <label htmlFor="display-lang" className="block text-sm font-medium text-gray-300 mb-2">
                  Язык отображения
                </label>
                <p className="text-xs text-gray-400 mb-3">
                  Язык на котором вы видите сообщения от ИИ. Сообщения пользователя будут переводиться на этот язык.
                </p>
                <select
                  id="display-lang"
                  value={translationDisplayLang}
                  onChange={async (e) => {
                    setTranslationDisplayLang(e.target.value);
                    try {
                      await api.put('/translate/settings', { displayLang: e.target.value });
                    } catch (err) {
                      console.error('Failed to save display language:', err);
                      setTranslationDisplayLang('ru');
                    }
                  }}
                  className="w-full px-4 py-3 bg-gray-700/50 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-white"
                >
                  {SUPPORTED_LANGUAGES.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.flag} {lang.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Compression section */}
            <div className="bg-gray-800/50 rounded-2xl border border-gray-700 p-6">
              <h2 className="text-xl font-bold text-white mb-6">Сжатие истории</h2>

              {/* Compression method selector */}
              <div className="mb-6">
                <h3 className="text-lg font-semibold text-white mb-3">Метод разбиения на блоки</h3>
                <p className="text-sm text-gray-400 mb-4">
                  Выберите способ автоматического разбиения истории на блоки при сжатии.
                </p>
                
                <div className="space-y-3">
                  {/* Fixed method */}
                  <button
                    type="button"
                    onClick={() => !compressionMethodLoading && handleCompressionMethodChange('fixed')}
                    disabled={compressionMethodLoading}
                    className={`w-full p-4 rounded-xl border-2 text-left transition-all ${
                      compressionMethod === 'fixed'
                        ? 'border-blue-500 bg-blue-900/20'
                        : 'border-gray-600 bg-gray-700/30 hover:border-gray-500'
                    }`}
                  >
                    <div className="flex items-center gap-3 mb-2">
                      <div className={`w-5 h-5 rounded-full border-2 flex items-center justify-center ${
                        compressionMethod === 'fixed' ? 'border-blue-500' : 'border-gray-500'
                      }`}>
                        {compressionMethod === 'fixed' && (
                          <div className="w-2.5 h-2.5 rounded-full bg-blue-500" />
                        )}
                      </div>
                      <span className={`font-semibold ${
                        compressionMethod === 'fixed' ? 'text-blue-400' : 'text-gray-300'
                      }`}>
                        Фиксированный (по 20 сообщений)
                      </span>
                    </div>
                    <div className="ml-8 space-y-1">
                      <p className="text-xs text-gray-400">
                        <span className="text-green-400">✓ Быстрая обработка</span> — минимальное количество токенов для промпта
                      </p>
                      <p className="text-xs text-gray-400">
                        <span className="text-yellow-400">⚠ Разрыв логики</span> — история дробится на случайные куски, разрывая повествование
                      </p>
                    </div>
                  </button>

                  {/* Semantic method */}
                  <button
                    type="button"
                    onClick={() => !compressionMethodLoading && handleCompressionMethodChange('semantic')}
                    disabled={compressionMethodLoading}
                    className={`w-full p-4 rounded-xl border-2 text-left transition-all ${
                      compressionMethod === 'semantic'
                        ? 'border-blue-500 bg-blue-900/20'
                        : 'border-gray-600 bg-gray-700/30 hover:border-gray-500'
                    }`}
                  >
                    <div className="flex items-center gap-3 mb-2">
                      <div className={`w-5 h-5 rounded-full border-2 flex items-center justify-center ${
                        compressionMethod === 'semantic' ? 'border-blue-500' : 'border-gray-500'
                      }`}>
                        {compressionMethod === 'semantic' && (
                          <div className="w-2.5 h-2.5 rounded-full bg-blue-500" />
                        )}
                      </div>
                      <span className={`font-semibold ${
                        compressionMethod === 'semantic' ? 'text-blue-400' : 'text-gray-300'
                      }`}>
                        Смысловые главы (через LLM)
                      </span>
                    </div>
                    <div className="ml-8 space-y-1">
                      <p className="text-xs text-gray-400">
                        <span className="text-green-400">✓ Сохранение смысла</span> — главы соответствуют логическим границам сюжета
                      </p>
                      <p className="text-xs text-gray-400">
                        <span className="text-yellow-400">⚠ Больше токенов</span> — требуется дополнительный запрос LLM для анализа и разбивки
                      </p>
                    </div>
                  </button>
                </div>
              </div>

              {/* Compression Reasoning Toggle */}
              <div className="flex items-center justify-between mb-4 p-4 bg-gray-700/30 rounded-xl border border-gray-600">
                <div>
                  <p className="text-gray-300 font-medium">Reasoning (размышления модели)</p>
                  <p className="text-sm text-gray-400 mt-1">
                    Включить режим размышлений для LLM при сжатии. Модель будет "думать" перед формированием пересказа. Отключение ускоряет сжатие.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleCompressionReasoningToggle}
                  disabled={compressionLlmReasoningLoading}
                  className={`${
                    compressionLlmReasoning ? 'bg-blue-600' : 'bg-gray-400'
                  } relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full p-0.5 transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 focus:ring-offset-gray-900`}
                  role="switch"
                  aria-checked={compressionLlmReasoning}
                >
                  <span
                    className={`${
                      compressionLlmReasoning ? 'translate-x-5' : 'translate-x-0'
                    } inline-block h-6 w-6 transform rounded-full bg-white shadow transition duration-200 ease-in-out`}
                  />
                </button>
              </div>

              <div className="space-y-4">
                <div>
                  <p className="text-sm text-gray-400 mb-3">
                    Настройте инструкции для формирования кратких пересказов при сжатии истории диалога.
                    Эти инструкции будут использованы LLM вместо стандартных. Формат вывода (ЗАГОЛОВОК + ПЕРЕСКАЗ) остаётся неизменным.
                  </p>
                  <textarea
                    value={compressionInstructions}
                    onChange={(e) => setCompressionInstructions(e.target.value)}
                    rows={12}
                    className="w-full px-4 py-3 bg-gray-700/50 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-white placeholder-gray-500 resize-y font-mono text-sm"
                    placeholder={DEFAULT_COMPRESSION_INSTRUCTIONS}
                  />
                  <p className="text-xs text-gray-500 mt-2">
                    Используйте теги [Действия], [Диалоги], [Изменения], [Детали] для структурирования пересказа.
                  </p>
                </div>

                <div className="flex items-center gap-3">
                  <button
                    onClick={handleSaveCompressionInstructions}
                    disabled={compressionLoading}
                    className="py-3 px-6 bg-blue-600 hover:bg-blue-500 disabled:bg-gray-700 disabled:cursor-not-allowed rounded-lg font-semibold text-white transition"
                  >
                    {compressionLoading ? 'Сохранение...' : 'Сохранить'}
                  </button>
                  <button
                    onClick={handleResetCompressionInstructions}
                    disabled={compressionLoading}
                    className="py-3 px-6 bg-gray-700 hover:bg-gray-600 disabled:bg-gray-800 disabled:cursor-not-allowed rounded-lg font-semibold text-gray-300 transition"
                  >
                    Сбросить
                  </button>
                </div>

                {compressionSaved && (
                  <div className="text-green-400 text-sm">✓ Настройки успешно сохранены</div>
                )}
              </div>
            </div>

           {/* Security section */}
          <div className="bg-gray-800/50 rounded-2xl border border-gray-700 p-6">
            <h2 className="text-xl font-bold text-white mb-6">Безопасность</h2>
            
            {passwordMessage && (
              <div className={`mb-6 p-4 rounded-lg ${
                passwordMessage.type === 'success'
                  ? 'bg-green-900/30 border border-green-700'
                  : 'bg-red-900/30 border border-red-700'
              }`}>
                <p className={passwordMessage.type === 'success' ? 'text-green-400' : 'text-red-400'}>
                  {passwordMessage.text}
                </p>
              </div>
            )}
            
            <div className="space-y-4">
              <div>
                <label htmlFor="oldPassword" className="block text-sm font-medium text-gray-300 mb-2">
                  Старый пароль
                </label>
                <input
                  type="password"
                  id="oldPassword"
                  value={oldPassword}
                  onChange={(e) => setOldPassword(e.target.value)}
                  className="w-full px-4 py-3 bg-gray-700/50 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-white placeholder-gray-500"
                  placeholder="Введите старый пароль"
                  disabled={isChangingPassword}
                />
              </div>
              
              <div>
                <label htmlFor="newPassword" className="block text-sm font-medium text-gray-300 mb-2">
                  Новый пароль
                </label>
                <input
                  type="password"
                  id="newPassword"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full px-4 py-3 bg-gray-700/50 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-white placeholder-gray-500"
                  placeholder="Введите новый пароль (минимум 6 символов)"
                  disabled={isChangingPassword}
                />
              </div>
              
              <div>
                <label htmlFor="confirmPassword" className="block text-sm font-medium text-gray-300 mb-2">
                  Повторите новый пароль
                </label>
                <input
                  type="password"
                  id="confirmPassword"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="w-full px-4 py-3 bg-gray-700/50 border border-gray-600 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 text-white placeholder-gray-500"
                  placeholder="Повторите новый пароль"
                  disabled={isChangingPassword}
                />
              </div>
              
              <button
                onClick={handleChangePassword}
                disabled={isChangingPassword}
                className="w-full py-3 px-4 bg-blue-600 hover:bg-blue-500 disabled:bg-gray-700 disabled:cursor-not-allowed rounded-lg font-semibold text-white transition"
              >
                {isChangingPassword ? 'Смена пароля...' : 'Сменить пароль'}
              </button>
            </div>
          </div>

          {/* Danger zone */}
          <div className="bg-gray-800/50 rounded-2xl border border-red-700/50 p-6">
            <h2 className="text-xl font-bold text-red-400 mb-4">Опасная зона</h2>
            
            <p className="text-gray-400 mb-6">
              Эти действия необратимы. Будьте осторожны.
            </p>
            
            <button
              onClick={() => setShowLogoutConfirm(true)}
              className="w-full py-3 px-4 bg-red-600 hover:bg-red-700 rounded-lg font-semibold text-white transition"
            >
              Выйти из аккаунта
            </button>
          </div>
        </div>
      </div>

      {/* Logout confirmation modal */}
      {showLogoutConfirm && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-50">
          <div className="bg-gray-800 rounded-2xl p-6 max-w-sm w-full border border-gray-700">
            <h3 className="text-xl font-bold text-white mb-4">Подтверждение</h3>
            <p className="text-gray-400 mb-6">
              Вы уверены, что хотите выйти из аккаунта?
            </p>
            <div className="flex gap-4">
              <button
                onClick={() => setShowLogoutConfirm(false)}
                className="flex-1 py-3 px-4 bg-gray-700 hover:bg-gray-600 rounded-lg font-semibold text-white transition"
              >
                Отмена
              </button>
              <button
                onClick={handleLogout}
                className="flex-1 py-3 px-4 bg-red-600 hover:bg-red-700 rounded-lg font-semibold text-white transition"
              >
                Выйти
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default SettingsPage;
