import React from 'react';

interface BrainIconProps {
  className?: string;
}

/**
 * Иконка «мозг» - маркер режима «Память» (§14, отзыв пользователя).
 * Stroke-only, единый currentColor: наследует цвет кнопки/бейджа.
 * Контур lucide-подобный: две доли + центральная борозда, читаемо на 14-20px.
 */
const BrainIcon: React.FC<BrainIconProps> = ({ className = 'w-5 h-5' }) => (
  <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
    <path
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={1.8}
      d="M12 5a3 3 0 0 0-5.997.142 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"
    />
    <path
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={1.8}
      d="M12 5a3 3 0 0 1 5.997.142 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"
    />
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M15 13a4.5 4.5 0 0 0-3-4 4.5 4.5 0 0 0-3 4" />
  </svg>
);

export default BrainIcon;
