export type ThemeMode = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'go-ground-theme';
export const CUSTOM_COLORS_STORAGE_KEY = 'go-grand-custom-colors';

export type ColorFieldKey =
  | 'background'
  | 'card'
  | 'header'
  | 'headerText'
  | 'tableHeadBg'
  | 'tableHeadText'
  | 'tableRowBg'
  | 'tableRowText'
  | 'drawerBg'
  | 'drawerText'
  | 'inputBg'
  | 'border'
  | 'accent'
  | 'accentText'
  | 'text'
  | 'mutedText';

export type CustomElementOverrides = Partial<Record<ColorFieldKey, string>>;

export interface CustomThemeColors {
  enabled: boolean;
  presetId: string;
  background: string;
  card: string;
  header: string;
  headerText: string;
  tableHeadBg?: string;
  tableHeadText?: string;
  tableRowBg?: string;
  tableRowText?: string;
  drawerBg?: string;
  drawerText?: string;
  inputBg: string;
  border: string;
  accent: string;
  accentText: string;
  text: string;
  mutedText: string;
  overrides?: CustomElementOverrides;
}

export const DARK_BASE_COLORS: Record<ColorFieldKey, string> = {
  background: '#000000',
  card: '#0A0A0A',
  header: '#0A0A0A',
  headerText: '#FFFFFF',
  tableHeadBg: '#0F0F0F',
  tableHeadText: '#A3A3A3',
  tableRowBg: '#0A0A0A',
  tableRowText: '#FFFFFF',
  drawerBg: '#0A0A0A',
  drawerText: '#FFFFFF',
  inputBg: '#121212',
  border: '#1F1F1F',
  accent: '#FFFFFF',
  accentText: '#000000',
  text: '#FFFFFF',
  mutedText: '#A3A3A3',
};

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
  tableHeadBg: '#F8FAFC',
  tableHeadText: '#475569',
  tableRowBg: '#FFFFFF',
  tableRowText: '#0F172A',
  drawerBg: '#FFFFFF',
  drawerText: '#111111',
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
          overrides: parsed.overrides,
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

const ELEMENT_DOM_MAP: Record<ColorFieldKey, { attr: string; cssVar: string }> = {
  background: { attr: 'data-ct-bg', cssVar: '--custom-bg' },
  card: { attr: 'data-ct-card', cssVar: '--custom-card' },
  header: { attr: 'data-ct-header', cssVar: '--custom-header' },
  headerText: { attr: 'data-ct-header-text', cssVar: '--custom-header-text' },
  tableHeadBg: { attr: 'data-ct-th-bg', cssVar: '--custom-th-bg' },
  tableHeadText: { attr: 'data-ct-th-text', cssVar: '--custom-th-text' },
  tableRowBg: { attr: 'data-ct-tr-bg', cssVar: '--custom-tr-bg' },
  tableRowText: { attr: 'data-ct-tr-text', cssVar: '--custom-tr-text' },
  drawerBg: { attr: 'data-ct-drawer-bg', cssVar: '--custom-drawer-bg' },
  drawerText: { attr: 'data-ct-drawer-text', cssVar: '--custom-drawer-text' },
  inputBg: { attr: 'data-ct-input-bg', cssVar: '--custom-input-bg' },
  border: { attr: 'data-ct-border', cssVar: '--custom-border' },
  accent: { attr: 'data-ct-accent', cssVar: '--custom-accent' },
  accentText: { attr: 'data-ct-accent-text', cssVar: '--custom-accent-text' },
  text: { attr: 'data-ct-text', cssVar: '--custom-text' },
  mutedText: { attr: 'data-ct-muted-text', cssVar: '--custom-muted-text' },
};

export function getEffectiveElementValues(
  colors: CustomThemeColors,
  mode: ThemeMode
): Record<ColorFieldKey, string> {
  const base =
    colors.presetId !== 'default' && colors.presetId !== 'custom'
      ? colors
      : mode === 'dark'
        ? DARK_BASE_COLORS
        : DEFAULT_CUSTOM_COLORS;

  return {
    background: colors.overrides?.background ?? base.background,
    card: colors.overrides?.card ?? base.card,
    header: colors.overrides?.header ?? base.header,
    headerText: colors.overrides?.headerText ?? base.headerText,
    tableHeadBg: colors.overrides?.tableHeadBg ?? base.tableHeadBg ?? base.inputBg,
    tableHeadText: colors.overrides?.tableHeadText ?? base.tableHeadText ?? base.text,
    tableRowBg: colors.overrides?.tableRowBg ?? base.tableRowBg ?? base.card,
    tableRowText: colors.overrides?.tableRowText ?? base.tableRowText ?? base.text,
    drawerBg: colors.overrides?.drawerBg ?? base.drawerBg ?? base.card,
    drawerText: colors.overrides?.drawerText ?? base.drawerText ?? base.text,
    inputBg: colors.overrides?.inputBg ?? base.inputBg,
    border: colors.overrides?.border ?? base.border,
    accent: colors.overrides?.accent ?? base.accent,
    accentText: colors.overrides?.accentText ?? base.accentText,
    text: colors.overrides?.text ?? base.text,
    mutedText: colors.overrides?.mutedText ?? base.mutedText,
  };
}

export function applyCustomColors(colors: CustomThemeColors): void {
  try {
    localStorage.setItem(CUSTOM_COLORS_STORAGE_KEY, JSON.stringify(colors));
    const root = document.documentElement;
    const hasPreset = colors.enabled && colors.presetId !== 'default' && colors.presetId !== 'custom';
    const overrides = colors.overrides || {};

    if (!colors.enabled && Object.keys(overrides).length === 0) {
      root.removeAttribute('data-custom-theme');
      for (const { attr, cssVar } of Object.values(ELEMENT_DOM_MAP)) {
        root.removeAttribute(attr);
        root.style.removeProperty(cssVar);
      }
    } else {
      root.setAttribute('data-custom-theme', 'true');
      (Object.keys(ELEMENT_DOM_MAP) as ColorFieldKey[]).forEach((key) => {
        const { attr, cssVar } = ELEMENT_DOM_MAP[key];
        const overrideVal = overrides[key];
        const val = overrideVal ?? (hasPreset ? colors[key] : undefined);
        if (val) {
          root.setAttribute(attr, 'true');
          root.style.setProperty(cssVar, val);
        } else {
          root.removeAttribute(attr);
          root.style.removeProperty(cssVar);
        }
      });

      // Keep button/header text contrast readable if only header or accent was overridden
      if ((overrides.header || hasPreset) && !overrides.headerText && !hasPreset) {
        root.setAttribute('data-ct-header-text', 'true');
        root.style.setProperty('--custom-header-text', getContrastTextColor(overrides.header!));
      }
      if ((overrides.accent || hasPreset) && !overrides.accentText && !hasPreset) {
        root.setAttribute('data-ct-accent-text', 'true');
        root.style.setProperty('--custom-accent-text', getContrastTextColor(overrides.accent!));
      }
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
