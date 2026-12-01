import { useCallback, useEffect, useState } from 'react';
import { memoryApi } from '../../services/api';
import { MemoryChronologyNode, MemoryEntity, MemoryState, MemorySuggestion } from '../../types';

interface MemoryPanelProps {
  chatId: number;
  onClose: () => void;
}

const KIND_LABEL: Record<string, string> = {
  npc: 'персонажи',
  hero: 'герой',
  location: 'локации',
  item: 'предметы',
  faction: 'фракции',
  event: 'события',
};

const KIND_TONE: Record<string, string> = {
  npc: 'bg-sky-900/40 text-sky-300',
  hero: 'bg-amber-900/40 text-amber-300',
  location: 'bg-emerald-900/40 text-emerald-300',
  item: 'bg-fuchsia-900/40 text-fuchsia-300',
  faction: 'bg-rose-900/40 text-rose-300',
};

export default function MemoryPanel({ chatId, onClose }: MemoryPanelProps) {
  const [state, setState] = useState<MemoryState | null>(null);
  const [entities, setEntities] = useState<MemoryEntity[]>([]);
  const [suggestions, setSuggestions] = useState<MemorySuggestion[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<{ id: number; entity: MemoryEntity; chronology: MemoryChronologyNode[] } | null>(null);

  const load = useCallback(async () => {
    try {
      const [stateRes, entitiesRes, suggestionsRes] = await Promise.all([
        memoryApi.state(chatId),
        memoryApi.entities(chatId),
        memoryApi.suggestions(chatId),
      ]);
      setState(stateRes.data);
      setEntities(entitiesRes.data.entities ?? []);
      setSuggestions(suggestionsRes.data.suggestions ?? []);
      setError(null);
    } catch (e: any) {
      setError(e?.response?.data?.error ?? e?.message ?? 'не удалось загрузить память');
    }
  }, [chatId]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 6000);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (selected) setSelected(null);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, selected]);

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e: any) {
      setError(e?.response?.data?.error ?? e?.message ?? 'действие не выполнено');
    } finally {
      setBusy(null);
    }
  };

  const openEntity = async (id: number) => {
    setError(null);
    try {
      const res = await memoryApi.entity(id);
      setSelected({ id, entity: res.data.entity, chronology: res.data.chronology ?? [] });
    } catch (e: any) {
      setError(e?.response?.data?.error ?? e?.message ?? 'не удалось открыть сущность');
    }
  };

  const seedDraft = state?.seed && state.seed.status !== 'locked';
  const hasLocked = Boolean(state?.lockedSeedId);
  const jobsActive = (state?.counts.jobs.queued ?? 0) + (state?.counts.jobs.running ?? 0) > 0;

  const byKind = entities.reduce<Record<string, MemoryEntity[]>>((acc, e) => {
    (acc[e.kind] ||= []).push(e);
    return acc;
  }, {});

  const plan = state?.lastPlan;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="w-full max-w-2xl max-h-[85vh] overflow-hidden flex flex-col rounded-xl border border-gray-700 bg-gray-900 text-gray-100 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-700/50">
          <div className="flex items-center gap-2">
            {selected ? (
              <button onClick={() => setSelected(null)} className="text-sm text-gray-400 hover:text-gray-200">← назад</button>
            ) : (
              <svg className="w-5 h-5 text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
              </svg>
            )}
            <h2 className="font-semibold">{selected ? selected.entity.name : 'Память чата'}</h2>
            {!selected && state && (
              <span className={`text-xs px-2 py-0.5 rounded-full ${state.ready ? 'bg-emerald-900/40 text-emerald-300' : 'bg-yellow-900/40 text-yellow-300'}`}>
                {state.ready ? 'готова' : 'не готова'}
              </span>
            )}
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-200 text-xl leading-none" title="Закрыть">×</button>
        </div>

        <div className="px-4 py-3 space-y-3 overflow-y-auto">
          {error && <div className="text-sm text-red-300 bg-red-950/40 rounded px-3 py-2">{error}</div>}

          {selected ? (
            <ChronologyView entity={selected.entity} chronology={selected.chronology} />
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-sm">
                <Metric label="сущности" value={state?.counts.entities ?? 0} />
                <Metric label="факты (акт.)" value={`${state?.counts.facts.active ?? 0}/${state?.counts.facts.total ?? 0}`} />
                <Metric label="связи" value={state?.counts.links ?? 0} />
                <Metric label="задания" value={`${state?.counts.jobs.done ?? 0}/${state?.counts.jobs.total ?? 0}`} />
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  onClick={() => run('seed', () => memoryApi.buildSeed(chatId, true))}
                  disabled={busy !== null}
                  className="text-sm px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50"
                >
                  {busy === 'seed' ? 'сею…' : 'Посеять мир'}
                </button>
                {seedDraft && (
                  <button
                    onClick={() => run('lock', () => memoryApi.lockSeed(chatId))}
                    disabled={busy !== null}
                    className="text-sm px-3 py-1.5 rounded-lg bg-cyan-700 hover:bg-cyan-600 disabled:opacity-50"
                    title="Зафиксировать сид и начать заполнение"
                  >
                    {busy === 'lock' ? 'фиксирую…' : 'Зафиксировать сид'}
                  </button>
                )}
                {hasLocked && (
                  <button
                    onClick={() => run('backfill', () => memoryApi.backfill(chatId, 60))}
                    disabled={busy !== null}
                    className="text-sm px-3 py-1.5 rounded-lg bg-indigo-700 hover:bg-indigo-600 disabled:opacity-50"
                    title="Разобрать ещё 60 свежих сообщений в память"
                  >
                    {busy === 'backfill' ? 'читаю…' : 'Дочитать память'}
                  </button>
                )}
                {jobsActive && (
                  <button
                    onClick={() => run('pause', () => memoryApi.pauseJobs(chatId))}
                    disabled={busy !== null}
                    className="text-sm px-3 py-1.5 rounded-lg bg-gray-700 hover:bg-gray-600 disabled:opacity-50"
                  >
                    Пауза заданий
                  </button>
                )}
              </div>

              {suggestions.length > 0 && (
                <div className="border border-amber-700/50 bg-amber-950/30 rounded-lg p-3">
                  <div className="text-sm text-amber-300 mb-2">
                    Похоже на дубли ({suggestions.length}) — подтвердите или скройте
                  </div>
                  <ul className="space-y-2">
                    {suggestions.map((s) => (
                      <li key={s.id} className="text-sm flex items-center justify-between gap-2">
                        <span className="text-gray-200">
                          {s.kind === 'merge' ? (
                            <>«{s.entityName}» и «{s.targetEntityName}» — один персонаж?</>
                          ) : (
                            <>Переименовать «{s.entityName}» → «{s.suggested_name}»?</>
                          )}
                        </span>
                        <span className="flex gap-1 shrink-0">
                          <button
                            onClick={() => run(`sugg-${s.id}`, () => memoryApi.acceptSuggestion(s.id))}
                            disabled={busy !== null}
                            className="text-xs px-2 py-1 rounded bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50"
                          >
                            {busy === `sugg-${s.id}` ? '…' : s.kind === 'merge' ? 'Объединить' : 'Переименовать'}
                          </button>
                          <button
                            onClick={() => run(`dis-${s.id}`, () => memoryApi.dismissSuggestion(s.id))}
                            disabled={busy !== null}
                            className="text-xs px-2 py-1 rounded bg-gray-700 hover:bg-gray-600 disabled:opacity-50"
                          >
                            Скрыть
                          </button>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {plan && (
                <div className="text-sm bg-gray-800/50 rounded-lg px-3 py-2">
                  <div className="text-gray-300">
                    Последний ход: память <b>{plan.tokensMemory}</b> + окно <b>{plan.tokensWindow}</b> токенов
                    {plan.fallbackReason && <span className="text-yellow-300"> · фолбэк: {plan.fallbackReason}</span>}
                  </div>
                  <div className="text-xs text-gray-500 mt-0.5">
                    Это весь контекст, отправленный модели, вместо всей переписки.
                  </div>
                </div>
              )}

              <div>
                <div className="text-xs uppercase tracking-wide text-gray-500 mb-1">Сущности ({entities.length}) · нажмите для хронологии</div>
                {entities.length === 0 && (
                  <div className="text-sm text-gray-500">
                    Пока пусто. Нажмите «Посеять мир», затем «Зафиксировать сид».
                  </div>
                )}
                <div className="space-y-3">
                  {Object.entries(byKind).map(([kind, list]) => (
                    <div key={kind}>
                      <div className={`text-xs px-2 py-0.5 rounded inline-block mb-1 ${KIND_TONE[kind] ?? 'bg-gray-800 text-gray-300'}`}>
                        {KIND_LABEL[kind] ?? kind}
                      </div>
                      <ul className="space-y-1">
                        {list.map((e) => (
                          <li key={e.id}>
                            <button
                              onClick={() => openEntity(e.id)}
                              className="w-full text-left text-sm bg-gray-800/40 hover:bg-gray-800 rounded px-2 py-1 transition"
                            >
                              <span className="font-medium">{e.name}</span>
                              {e.aliases?.length > 0 && (
                                <span className="text-gray-500"> · {e.aliases.join(', ')}</span>
                              )}
                              {e.brief && <div className="text-xs text-gray-400">{e.brief}</div>}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>

        {!selected && (
          <div className="px-4 py-2 border-t border-gray-700/50 text-xs text-gray-500 flex items-center justify-between">
            <span>
              сид: {state?.seed ? `${state.seed.status} v${state.seed.version} · ${state.seed.hash}` : 'нет'}
              {' · '}задания: {state?.counts.jobs.running ?? 0} в работе, {state?.counts.jobs.queued ?? 0} в очереди
            </span>
            <button onClick={load} className="text-gray-400 hover:text-gray-200">обновить</button>
          </div>
        )}
      </div>
    </div>
  );
}

function ChronologyView({ entity, chronology }: { entity: MemoryEntity; chronology: MemoryChronologyNode[] }) {
  if (chronology.length === 0) {
    return <div className="text-sm text-gray-500">Хронологии пока нет.</div>;
  }
  return (
    <div>
      {entity.brief && <div className="text-sm text-gray-400 mb-2">{entity.brief}</div>}
      <ul className="space-y-2 border-l border-gray-700 pl-3">
        {chronology.map((node, index) => (
          <li key={`${node.type}-${node.id}-${index}`} className="relative">
            <span className="absolute -left-[17px] top-1.5 w-2 h-2 rounded-full bg-gray-500" />
            <div className="text-xs text-gray-500">
              {node.type === 'event' ? 'событие' : node.kind}
              {node.asOfMessageId ? ` · сообщ. ${node.asOfMessageId}` : ''}
              {node.refs?.length ? ` [${node.refs.join(', ')}]` : ''}
            </div>
            <div className={node.superseded ? 'text-sm text-gray-500 line-through' : 'text-sm text-gray-100'}>
              {node.text}
              {node.detail ? <span className="text-gray-400"> — {node.detail}</span> : null}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="bg-gray-800/50 rounded-lg px-3 py-2">
      <div className="text-lg font-semibold leading-tight">{value}</div>
      <div className="text-xs text-gray-500">{label}</div>
    </div>
  );
}
