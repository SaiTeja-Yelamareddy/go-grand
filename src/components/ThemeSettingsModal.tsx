import React, { useState, useEffect } from 'react';
import { X, Palette, Sun, Moon, RotateCcw, Check } from 'lucide-react';
import {
  THEME_PRESETS,
  getStoredTheme,
  applyTheme,
  getStoredCustomColors,
  applyCustomColors,
  resetCustomColors,
  getEffectiveElementValues,
  type ThemeMode,
  type CustomThemeColors,
  type ThemePreset,
  type ColorFieldKey,
} from '../utils/themeStorage';

interface ThemeSettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const COLOR_GROUPS: {
  group: string;
  fields: { key: ColorFieldKey; label: string; hint: string }[];
}[] = [
    {
      group: '1. Layout & Surfaces',
      fields: [
        { key: 'background', label: 'Page Background', hint: 'Outer screen background behind cards' },
        { key: 'card', label: 'Card / Form Box', hint: 'Job Sheet card, tables & modals' },
        { key: 'header', label: 'Header Bar', hint: 'Top GO GRAND navigation bar' },
        { key: 'headerText', label: 'Header Text & Icons', hint: 'Title, subtitle & menu icon in header' },
      ],
    },
    {
      group: '2. Tables',
      fields: [
        { key: 'tableHeadBg', label: 'Table Heading Background', hint: 'Table header bar background' },
        { key: 'tableHeadText', label: 'Table Heading Text', hint: 'Column names in table header' },
        { key: 'tableRowBg', label: 'Table Row Background', hint: 'Background of table data rows' },
        { key: 'tableRowText', label: 'Table Row Text', hint: 'Data text inside table rows' },
      ],
    },
    {
      group: '3. Navigation Drawer',
      fields: [
        { key: 'drawerBg', label: 'Menu Drawer Background', hint: 'Side navigation drawer background' },
        { key: 'drawerText', label: 'Menu Drawer Text', hint: 'Menu item labels inside drawer' },
      ],
    },
    {
      group: '4. Inputs & Borders',
      fields: [
        { key: 'inputBg', label: 'Input & Search Boxes', hint: 'Vehicle, Name, Phone, Search & dropdowns' },
        { key: 'border', label: 'Borders & Lines', hint: 'Card outlines, input borders & dividers' },
      ],
    },
    {
      group: '5. Buttons & Text',
      fields: [
        { key: 'accent', label: 'Primary Button / Accent', hint: 'Save Job, Done & active buttons' },
        { key: 'accentText', label: 'Button Text', hint: 'Text & icons inside primary buttons' },
        { key: 'text', label: 'Headings & Labels', hint: 'Field labels, titles & entered text' },
        { key: 'mutedText', label: 'Placeholders & Subtitles', hint: 'Placeholder hints & secondary text' },
      ],
    },
  ];

export const ThemeSettingsModal: React.FC<ThemeSettingsModalProps> = ({ isOpen, onClose }) => {
  const [mode, setMode] = useState<ThemeMode>(getStoredTheme());
  const [colors, setColors] = useState<CustomThemeColors>(getStoredCustomColors());

  useEffect(() => {
    if (!isOpen) return;
    setMode(getStoredTheme());
    setColors(getStoredCustomColors());
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const effectiveValues = getEffectiveElementValues(colors, mode);

  const handleModeChange = (nextMode: ThemeMode) => {
    setMode(nextMode);
    applyTheme(nextMode);
  };

  const handlePresetSelect = (preset: ThemePreset) => {
    if (preset.id === 'default') {
      const reset = resetCustomColors();
      setColors(reset);
      return;
    }
    if (preset.mode) {
      setMode(preset.mode);
      applyTheme(preset.mode);
    }
    const next: CustomThemeColors = {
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
      overrides: {},
    };
    setColors(next);
    applyCustomColors(next);
  };

  const handleColorChange = (key: ColorFieldKey, value: string) => {
    const nextOverrides = { ...(colors.overrides || {}), [key]: value };
    const next: CustomThemeColors = {
      ...colors,
      enabled: true,
      [key]: value,
      overrides: nextOverrides,
    };
    setColors(next);
    if (/^#[0-9A-Fa-f]{6}$/.test(value)) {
      applyCustomColors(next);
    }
  };

  const handleClearElement = (key: ColorFieldKey) => {
    const nextOverrides = { ...(colors.overrides || {}) };
    delete nextOverrides[key];
    const hasPreset = colors.presetId !== 'default' && colors.presetId !== 'custom';
    const hasAnyOverride = Object.keys(nextOverrides).length > 0;
    const next: CustomThemeColors = {
      ...colors,
      enabled: hasPreset || hasAnyOverride,
      overrides: nextOverrides,
    };
    setColors(next);
    applyCustomColors(next);
  };

  const handleReset = () => {
    const reset = resetCustomColors();
    setColors(reset);
    setMode('light');
    applyTheme('light');
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Theme & Colors"
    >
      <div className="w-full max-w-lg bg-white dark:bg-[#0A0A0A] border border-slate-200 dark:border-[#1F1F1F] rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-[#1F1F1F] flex items-center justify-between bg-slate-50 dark:bg-[#121212]">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-black flex items-center justify-center">
              <Palette size={18} />
            </div>
            <div>
              <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                Theme &amp; Colors
              </h3>
              <p className="text-[11px] font-semibold text-slate-500 dark:text-neutral-400">
                Pick a preset or customize any single element independently
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl text-slate-500 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-white hover:bg-slate-200/60 dark:hover:bg-[#1E1E1E] cursor-pointer"
            aria-label="Close theme settings"
          >
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-5">
          {/* Light / Dark Mode */}
          <div>
            <p className="text-[11px] font-extrabold text-slate-500 dark:text-neutral-400 uppercase tracking-wider mb-2">
              Base Mode
            </p>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => handleModeChange('light')}
                className={`min-h-[42px] px-3 rounded-xl border text-xs font-extrabold uppercase tracking-wider flex items-center justify-center gap-2 cursor-pointer transition-all ${mode === 'light'
                  ? 'bg-slate-900 text-white border-slate-900 dark:bg-white dark:text-black dark:border-white'
                  : 'bg-white dark:bg-[#121212] text-slate-700 dark:text-neutral-300 border-slate-200 dark:border-[#262626]'
                  }`}
              >
                <Sun size={16} />
                <span>Light</span>
              </button>
              <button
                type="button"
                onClick={() => handleModeChange('dark')}
                className={`min-h-[42px] px-3 rounded-xl border text-xs font-extrabold uppercase tracking-wider flex items-center justify-center gap-2 cursor-pointer transition-all ${mode === 'dark'
                  ? 'bg-slate-900 text-white border-slate-900 dark:bg-white dark:text-black dark:border-white'
                  : 'bg-white dark:bg-[#121212] text-slate-700 dark:text-neutral-300 border-slate-200 dark:border-[#262626]'
                  }`}
              >
                <Moon size={16} />
                <span>Dark</span>
              </button>
            </div>
          </div>

          {/* Preset Palettes */}
          <div>
            <p className="text-[11px] font-extrabold text-slate-500 dark:text-neutral-400 uppercase tracking-wider mb-2">
              Quick Color Themes
            </p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {THEME_PRESETS.map((preset) => {
                const isSelected =
                  (!colors.enabled && preset.id === 'default') ||
                  (colors.enabled && colors.presetId === preset.id);
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => handlePresetSelect(preset)}
                    className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${isSelected
                      ? 'border-slate-900 dark:border-white ring-1 ring-slate-900 dark:ring-white bg-slate-50 dark:bg-[#161616]'
                      : 'border-slate-200 dark:border-[#262626] bg-white dark:bg-[#121212] hover:border-slate-400'
                      }`}
                  >
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-xs font-extrabold text-slate-900 dark:text-white truncate">
                        {preset.name}
                      </span>
                      {isSelected && <Check size={14} className="text-slate-900 dark:text-white shrink-0" />}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span
                        className="w-4 h-4 rounded-full border border-slate-800 dark:border-neutral-400"
                        style={{ backgroundColor: preset.background }}
                        title="Page Background"
                      />
                      <span
                        className="w-4 h-4 rounded-full border border-slate-800 dark:border-neutral-400"
                        style={{ backgroundColor: preset.card }}
                        title="Card Surface"
                      />
                      <span
                        className="w-4 h-4 rounded-full border border-slate-800 dark:border-neutral-400"
                        style={{ backgroundColor: preset.inputBg }}
                        title="Input Box"
                      />
                      <span
                        className="w-4 h-4 rounded-full border border-slate-800 dark:border-neutral-400"
                        style={{ backgroundColor: preset.accent }}
                        title="Button / Accent"
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Separate Manual Element Color Pickers */}
          <div className="space-y-4">
            {COLOR_GROUPS.map((section) => (
              <div key={section.group}>
                <p className="text-[11px] font-extrabold text-slate-500 dark:text-neutral-400 uppercase tracking-wider mb-2">
                  {section.group}
                </p>
                <div className="space-y-2">
                  {section.fields.map((field) => {
                    const isOverridden = Boolean(colors.overrides?.[field.key]);
                    const value = effectiveValues[field.key];
                    const safePickerValue = /^#[0-9A-Fa-f]{6}$/.test(value) ? value : '#000000';
                    return (
                      <div
                        key={field.key}
                        className="flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl border border-slate-300 dark:border-[#333333] bg-slate-100/80 dark:bg-[#121212]"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <p className="text-xs font-extrabold text-slate-900 dark:text-white">
                              {field.label}
                            </p>
                            {isOverridden && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-extrabold uppercase bg-slate-900 text-white dark:bg-white dark:text-black">
                                Custom
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] font-medium text-slate-500 dark:text-neutral-400 truncate">
                            {field.hint}
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {isOverridden && (
                            <button
                              type="button"
                              onClick={() => handleClearElement(field.key)}
                              title={`Reset ${field.label}`}
                              aria-label={`Reset ${field.label}`}
                              className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-white hover:bg-slate-200 dark:hover:bg-[#222] cursor-pointer"
                            >
                              <RotateCcw size={13} />
                            </button>
                          )}
                          <input
                            type="text"
                            value={value}
                            onChange={(e) => handleColorChange(field.key, e.target.value)}
                            maxLength={7}
                            spellCheck={false}
                            aria-label={`${field.label} hex color`}
                            className="w-[78px] px-2 py-1 text-[11px] font-mono font-bold uppercase rounded-lg border border-slate-700 dark:border-neutral-500 bg-white dark:bg-[#1A1A1A] text-slate-900 dark:text-white focus:outline-none"
                          />
                          <input
                            type="color"
                            value={safePickerValue}
                            onChange={(e) => handleColorChange(field.key, e.target.value)}
                            className="w-9 h-9 rounded-lg border-2 border-slate-800 dark:border-neutral-400 bg-transparent cursor-pointer p-0.5"
                            aria-label={`Choose ${field.label}`}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-200 dark:border-[#1F1F1F] bg-slate-50 dark:bg-[#121212] flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={handleReset}
            className="px-3.5 min-h-[40px] rounded-xl border border-slate-300 dark:border-[#262626] bg-white dark:bg-[#1A1A1A] text-xs font-bold text-slate-700 dark:text-neutral-300 flex items-center gap-1.5 cursor-pointer hover:bg-slate-100 dark:hover:bg-[#222]"
          >
            <RotateCcw size={14} />
            <span>Reset All</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="px-5 min-h-[40px] rounded-xl bg-slate-900 dark:bg-white text-white dark:text-black text-xs font-extrabold uppercase tracking-wider cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
