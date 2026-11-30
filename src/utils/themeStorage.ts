export type ThemeMode = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'go-ground-theme';
export const CUSTOM_COLORS_STORAGE_KEY = 'go-grand-custom-colors';

export interface CustomThemeColors {
  enabled: boolean;
  presetId: string;
  background: string;
  card: string;
  header: string;
  headerText: string;
  inputBg: string;
  border: string;
  accent: string;
  accentText: string;
  text: string;
  mutedText: string;
}

export interface ThemePreset {
  id: string;
  name: string;
  mode?: ThemeMode;
  background: string;
  card: string;
  header: string;
  headerText: string;
  inputBg: string;
  border: string;
  accent: string;
  accentText: string;
  text: string;
  mutedText: string;
}

export const DEFAULT_CUSTOM_COLORS: CustomThemeColors = {
  enabled: false,
  presetId: 'default',
  background: '#F1F5F9',
  card: '#FFFFFF',
  header: '#FFFFFF',
  headerText: '#0F172A',
  inputBg: '#FFFFFF',
  border: '#CBD5E1',
  accent: '#0F172A',
  accentText: '#FFFFFF',
  text: '#0F172A',
  mutedText: '#64748B',
};

export const THEME_PRESETS: ThemePreset[] = [
  {
    id: 'default',
    name: 'Default',
    background: '#F1F5F9',
    card: '#FFFFFF',
    header: '#FFFFFF',
    headerText: '#0F172A',
    inputBg: '#FFFFFF',
    border: '#CBD5E1',
    accent: '#0F172A',
    accentText: '#FFFFFF',
    text: '#0F172A',
    mutedText: '#64748B',
  },
  {
    id: 'ocean-blue',
    name: 'Ocean Blue',
    mode: 'light',
    background: '#DBEAFE',
    card: '#FFFFFF',
    header: '#1E3A8A',
    headerText: '#FFFFFF',
    inputBg: '#F8FAFC',
    border: '#93C5FD',
    accent: '#2563EB',
    accentText: '#FFFFFF',
    text: '#0F172A',
    mutedText: '#475569',
  },
  {
    id: 'emerald-wash',
    name: 'Emerald',
    mode: 'light',
    background: '#D1FAE5',
    card: '#FFFFFF',
    header: '#064E3B',
    headerText: '#FFFFFF',
    inputBg: '#F0FDF4',
    border: '#6EE7B7',
    accent: '#059669',
    accentText: '#FFFFFF',
    text: '#0F172A',
    mutedText: '#475569',
  },
  {
    id: 'sunset-amber',
    name: 'Warm Gold',
    mode: 'light',
    background: '#FEF3C7',
    card: '#FFFFFF',
    header: '#78350F',
    headerText: '#FFFFFF',
    inputBg: '#FFFDF5',
    border: '#FCD34D',
    accent: '#D97706',
    accentText: '#FFFFFF',
    text: '#1C1917',
    mutedText: '#78716C',
  },
  {
    id: 'midnight-gold',
    name: 'Midnight Gold',
    mode: 'dark',
    background: '#050507',
    card: '#1C1C26',
    header: '#1F1A0E',
    headerText: '#FEF3C7',
    inputBg: '#101016',
    border: '#F59E0B',
    accent: '#F59E0B',
    accentText: '#0F172A',
    text: '#FAFAFA',
    mutedText: '#A1A1AA',
  },
  {
    id: 'royal-navy',
    name: 'Royal Navy',
    mode: 'dark',
    background: '#040814',
    card: '#172554',
    header: '#0F172A',
    headerText: '#F8FAFC',
    inputBg: '#0B132B',
    border: '#38BDF8',
    accent: '#38BDF8',
    accentText: '#0F172A',
    text: '#F8FAFC',
    mutedText: '#94A3B8',
  },
  {
    id: 'crimson-pro',
    name: 'Crimson',
    mode: 'dark',
    background: '#0B0406',
    card: '#2D121B',
    header: '#1C0B10',
    headerText: '#FFF1F2',
    inputBg: '#17080D',
    border: '#FB7185',
    accent: '#F43F5E',
    accentText: '#FFFFFF',
    text: '#FFF1F2',
    mutedText: '#FDA4AF',
  },
];

function getContrastTextColor(hex: string): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return '#FFFFFF';
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.6 ? '#0F172A' : '#FFFFFF';
}

export function getStoredCustomColors(): CustomThemeColors {
  try {
    const raw = localStorage.getItem(CUSTOM_COLORS_STORAGE_KEY);
    if (!raw) return DEFAULT_CUSTOM_COLORS;
    const parsed = JSON.parse(raw) as Partial<CustomThemeColors>;
    if (parsed.enabled && parsed.presetId && parsed.presetId !== 'custom' && parsed.presetId !== 'default') {
      const preset = THEME_PRESETS.find((p) => p.id === parsed.presetId);
      if (preset) {
        return {
          enabled: true,
          presetId: preset.id,
          background: preset.background,
          card: preset.card,
          header: preset.header,
          headerText: preset.headerText,
          inputBg: preset.inputBg,
          border: preset.border,
          accent: preset.accent,
          accentText: preset.accentText,
          text: preset.text,
          mutedText: preset.mutedText,
        };
      }
    }
    return {
      ...DEFAULT_CUSTOM_COLORS,
      ...parsed,
    };
  } catch {
    return DEFAULT_CUSTOM_COLORS;
  }
}

export function applyCustomColors(colors: CustomThemeColors): void {
  try {
    localStorage.setItem(CUSTOM_COLORS_STORAGE_KEY, JSON.stringify(colors));
    const root = document.documentElement;
    if (!colors.enabled) {
      root.removeAttribute('data-custom-theme');
      root.style.removeProperty('--custom-bg');
      root.style.removeProperty('--custom-card');
      root.style.removeProperty('--custom-header');
      root.style.removeProperty('--custom-header-text');
      root.style.removeProperty('--custom-input-bg');
      root.style.removeProperty('--custom-border');
      root.style.removeProperty('--custom-accent');
      root.style.removeProperty('--custom-accent-text');
      root.style.removeProperty('--custom-text');
      root.style.removeProperty('--custom-muted-text');
    } else {
      root.setAttribute('data-custom-theme', 'true');
      root.style.setProperty('--custom-bg', colors.background);
      root.style.setProperty('--custom-card', colors.card);
      root.style.setProperty('--custom-header', colors.header);
      root.style.setProperty('--custom-header-text', colors.headerText || getContrastTextColor(colors.header));
      root.style.setProperty('--custom-input-bg', colors.inputBg);
      root.style.setProperty('--custom-border', colors.border);
      root.style.setProperty('--custom-accent', colors.accent);
      root.style.setProperty('--custom-accent-text', colors.accentText || getContrastTextColor(colors.accent));
      root.style.setProperty('--custom-text', colors.text);
      root.style.setProperty('--custom-muted-text', colors.mutedText);
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('customthemechange', { detail: colors }));
    }
  } catch (e) {
    console.error('Failed to apply custom colors:', e);
  }
}

export function resetCustomColors(): CustomThemeColors {
  applyCustomColors(DEFAULT_CUSTOM_COLORS);
  return DEFAULT_CUSTOM_COLORS;
}

export function getStoredTheme(): ThemeMode {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY) as ThemeMode | null;
    if (stored === 'dark' || stored === 'light') {
      return stored;
    }
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
  } catch {
    // default light
  }
  return 'light';
}

export function applyTheme(theme: ThemeMode = 'light'): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
    if (theme === 'dark') {
      document.documentElement.classList.add('dark');
      document.documentElement.style.colorScheme = 'dark';
    } else {
      document.documentElement.classList.remove('dark');
      document.documentElement.style.colorScheme = 'light';
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('themechange', { detail: theme }));
    }
  } catch (e) {
    console.error('Failed to apply theme:', e);
  }
}

export function initTheme(): ThemeMode {
  const theme = getStoredTheme();
  applyTheme(theme);
  const customColors = getStoredCustomColors();
  applyCustomColors(customColors);
  return theme;
}

export function toggleTheme(): ThemeMode {
  const current = getStoredTheme();
  const next: ThemeMode = current === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  return next;
}
