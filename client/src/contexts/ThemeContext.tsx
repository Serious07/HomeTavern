import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';

/**
 * Тема интерфейса.
 *
 * «classic» — исходное оформление (VS Code Dark+ / нейтральный серый, скруглённые
 * углы). «modern» — наложенный слой (themes/modern.css), который переопределяет
 * палитру, акцент и радиусы под [data-theme="modern"], не меняя разметку и
 * расположение элементов. Выбор хранится в localStorage и применяется атрибутом
 * на <html>, поэтому переключение мгновенно и не требует перезагрузки.
 */

export type ThemeName = 'classic' | 'modern';

interface ThemeContextType {
  theme: ThemeName;
  setTheme: (theme: ThemeName) => void;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

const STORAGE_KEY = 'uiTheme';
const DEFAULT_THEME: ThemeName = 'classic';

const isThemeName = (value: string | null): value is ThemeName =>
  value === 'classic' || value === 'modern';

export const ThemeProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [theme, setThemeState] = useState<ThemeName>(() => {
    const saved = localStorage.getItem(STORAGE_KEY);
    return isThemeName(saved) ? saved : DEFAULT_THEME;
  });

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, theme);
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const setTheme = (next: ThemeName) => setThemeState(next);
  const toggleTheme = () => setThemeState((prev) => (prev === 'classic' ? 'modern' : 'classic'));

  return (
    <ThemeContext.Provider value={{ theme, setTheme, toggleTheme }}>
      {children}
    </ThemeContext.Provider>
  );
};

export const useTheme = (): ThemeContextType => {
  const context = useContext(ThemeContext);
  if (context === undefined) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
};
