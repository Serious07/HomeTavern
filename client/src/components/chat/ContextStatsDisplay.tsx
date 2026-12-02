/**
 * ContextStatsDisplay - Компонент отображения статистики использования токенов
 * 
 * Отображает:
 * - Прогресс-бар заполнения контекста
 * - Текст с количеством использованных/доступных токенов и процентом
 * 
 * Компонент интегрируется в верхнюю панель (header) и скрывается вместе с ней
 * на мобильных устройствах при нажатии на кнопку с глазом.
 */

import React from 'react';
import { ContextStats } from '../../services/api';

interface ContextStatsDisplayProps {
  stats: ContextStats | null;
  isLoading?: boolean;
  className?: string;
}

/**
 * Форматирование числа с разделителями тысяч
 */
function formatNumber(num: number): string {
  return num.toLocaleString('ru-RU');
}

/**
 * Определение цвета прогресс-бара на основе процента
 */
function getProgressColor(percentage: number): string {
  if (percentage < 50) {
    return 'bg-green-500';
  } else if (percentage < 75) {
    return 'bg-yellow-500';
  } else if (percentage < 90) {
    return 'bg-orange-500';
  } else {
    return 'bg-red-500';
  }
}

export const ContextStatsDisplay: React.FC<ContextStatsDisplayProps> = ({
  stats,
  isLoading = false,
  className = '',
}) => {
  // Если нет данных или загружаем - показываем заглушку
  if (isLoading) {
    return (
      <div className={`context-stats-loading ${className}`}>
        <div className="w-full h-4 bg-gray-700 rounded overflow-hidden">
          <div className="h-full bg-gray-600 animate-pulse" style={{ width: '30%' }} />
        </div>
        <p className="text-gray-500 text-xs mt-1">Загрузка...</p>
      </div>
    );
  }

  if (!stats) {
    return null;
  }

  const { tokensUsed: used, contextLimit: total, percentage, limitSource, limitNote } = stats;
  // Лимит может быть неизвестен - тогда врать про процент нельзя
  const isUnknown = total <= 0 || limitSource === 'unknown';
  // Оценка «не меньше израсходованного» - не точное окно модели, показываем ~
  const isEstimated = limitSource === 'observed';
  const progressColor = getProgressColor(percentage);
  const displayPercentage = Math.min(percentage, 100).toFixed(2);

  // Режим «Память»: полоса заполнена ФАКТИЧЕСКИМ входом запроса, а полупрозрачной
  // полосой сверху показано, сколько заняла бы вся переписка в обычном режиме -
  // разница и есть видимая экономия режима.
  const isMemory = stats.contextMode === 'memory';
  const fullChat = stats.tokensFullChat ?? null;
  const fullPercentage = isMemory && fullChat && total > 0 ? Math.min(100, (fullChat / total) * 100) : 0;
  const savedTokens = isMemory && fullChat && fullChat > used ? fullChat - used : 0;
  const savedPercentage = savedTokens > 0 && fullChat ? Math.round((savedTokens / fullChat) * 100) : 0;

  const sourceLabel: Record<string, string> = {
    connection: 'лимит задан вручную в настройках подключения',
    'llama.cpp': 'получен с эндпоинта llama.cpp (/props)',
    tabbyapi: 'получен с эндпоинта TabbyAPI (/v1/model)',
    observed: 'точный лимит неизвестен - показано округлённое значение по факту расхода',
    unknown: 'эндпоинт не сообщает размер контекста',
  };
  const tooltip = limitNote
    || (limitSource ? sourceLabel[limitSource] : `Использовано ${formatNumber(used)} из ${formatNumber(total)} токенов`);

  return (
    <div className={`context-stats-display w-full ${className}`}>
      {/* Прогресс-бар: плотная часть - реально отправлено, светлая - была бы
          при всей истории (только режим «Память») */}
      <div className="w-full h-3 bg-gray-700/50 rounded-full overflow-hidden mb-1 relative">
        {isMemory && fullPercentage > parseFloat(displayPercentage) && (
          <div
            className="absolute top-0 h-full bg-sky-500/30 transition-all duration-500 ease-out"
            style={{ left: `${displayPercentage}%`, width: `${fullPercentage - parseFloat(displayPercentage)}%` }}
            title={`Вся переписка: ${formatNumber(fullChat ?? 0)} токенов. В обычном режиме столько ушло бы в контекст.`}
          />
        )}
        <div
          className={`relative h-full ${progressColor} transition-all duration-500 ease-out`}
          style={{ width: isUnknown ? '0%' : `${displayPercentage}%` }}
          title={`Использовано: ${formatNumber(used)} токенов. ${tooltip}`}
        />
      </div>

      {/* Текст со статистикой */}
      <p className="text-gray-400 text-xs text-center" title={tooltip}>
        {isUnknown ? (
          <>
            {formatNumber(used)} t / {' '}
            <span className="text-gray-500">контекст неизвестен - заполните его в настройках подключения</span>
          </>
        ) : (
          <>
            {isMemory && <span className="text-emerald-400">память:</span>} {formatNumber(used)} t / {isEstimated ? '~' : ''}{formatNumber(total)} t ({displayPercentage}%)
          </>
        )}
      </p>

      {/* Режим «Память»: суммарный размер переписки и видимая экономия */}
      {isMemory && fullChat !== null && (
        <p className="text-gray-500 text-[10px] text-center leading-tight">
          вся переписка ~{formatNumber(fullChat)} t
          {savedTokens > 0 ? (
            <>
              {' · '}
              <span className="text-sky-400">экономия {formatNumber(savedTokens)} t (−{savedPercentage}%)</span>
            </>
          ) : (
            <> · экономии пока нет</>
          )}
        </p>
      )}
    </div>
  );
};

export default ContextStatsDisplay;
