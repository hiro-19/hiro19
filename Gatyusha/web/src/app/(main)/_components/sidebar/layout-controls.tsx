"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import { Button } from "@/components/ui/button";
import { SettingsRow, SettingsSection } from "@/components/settings-layout";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { type FontKey, fontOptions } from "@/lib/fonts/registry";
import type { ContentLayout, NavbarStyle } from "@/lib/preferences/layout";
import {
  applyContentLayout,
  applyFont,
  applyNavbarStyle,
} from "@/lib/preferences/layout-utils";
import { PREFERENCE_DEFAULTS } from "@/lib/preferences/preferences-config";
import { persistPreference } from "@/lib/preferences/preferences-storage";
import { THEME_PRESET_OPTIONS, type ThemeMode, type ThemePreset } from "@/lib/preferences/theme";
import { applyThemePreset } from "@/lib/preferences/theme-utils";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

export function AppearancePreferences() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const themeMode = usePreferencesStore((s) => s.themeMode);
  const resolvedThemeMode = usePreferencesStore((s) => s.resolvedThemeMode);
  const setThemeMode = usePreferencesStore((s) => s.setThemeMode);
  const themePreset = usePreferencesStore((s) => s.themePreset);
  const setThemePreset = usePreferencesStore((s) => s.setThemePreset);
  const contentLayout = usePreferencesStore((s) => s.contentLayout);
  const setContentLayout = usePreferencesStore((s) => s.setContentLayout);
  const navbarStyle = usePreferencesStore((s) => s.navbarStyle);
  const setNavbarStyle = usePreferencesStore((s) => s.setNavbarStyle);
  const font = usePreferencesStore((s) => s.font);
  const setFont = usePreferencesStore((s) => s.setFont);

  const onThemePresetChange = (preset: ThemePreset) => {
    applyThemePreset(preset);
    setThemePreset(preset);
    void persistPreference("theme_preset", preset);
  };

  const onThemeModeChange = (mode: ThemeMode | "") => {
    if (!mode) return;
    setThemeMode(mode);
    void persistPreference("theme_mode", mode);
  };

  const onContentLayoutChange = (layout: ContentLayout | "") => {
    if (!layout) return;
    applyContentLayout(layout);
    setContentLayout(layout);
    void persistPreference("content_layout", layout);
  };

  const onNavbarStyleChange = (style: NavbarStyle | "") => {
    if (!style) return;
    applyNavbarStyle(style);
    setNavbarStyle(style);
    void persistPreference("navbar_style", style);
  };

  const onFontChange = (value: FontKey | "") => {
    if (!value) return;
    applyFont(value);
    setFont(value);
    void persistPreference("font", value);
  };

  const handleRestore = () => {
    onThemePresetChange(PREFERENCE_DEFAULTS.theme_preset);
    onThemeModeChange(PREFERENCE_DEFAULTS.theme_mode);
    onContentLayoutChange(PREFERENCE_DEFAULTS.content_layout);
    onNavbarStyleChange(PREFERENCE_DEFAULTS.navbar_style);
    onFontChange(PREFERENCE_DEFAULTS.font);
  };

  return (
    <SettingsSection title={tr("显示与布局")}>
        <SettingsRow title={tr("主题风格")} htmlFor="appearance-theme">
          <Select value={themePreset} onValueChange={onThemePresetChange}>
            <SelectTrigger id="appearance-theme" size="sm" className="w-full text-xs">
              <SelectValue placeholder={tr("选择风格")} />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {THEME_PRESET_OPTIONS.map((preset) => (
                  <SelectItem key={preset.value} className="text-xs" value={preset.value}>
                    <span
                      className="size-2.5 rounded-full"
                      style={{
                        backgroundColor:
                          (resolvedThemeMode ?? "light") === "dark" ? preset.primary.dark : preset.primary.light,
                      }}
                    />
                    {tr({ default: "默认", brutalist: "鲜明", "soft-pop": "柔和", tangerine: "暖橙" }[preset.value])}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </SettingsRow>

        <SettingsRow title={tr("字体")} htmlFor="appearance-font">
          <Select value={font} onValueChange={onFontChange}>
            <SelectTrigger id="appearance-font" size="sm" className="w-full text-xs">
              <SelectValue placeholder={tr("选择字体")} />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {fontOptions.map((font) => (
                  <SelectItem key={font.key} className="text-xs" value={font.key}>
                    {font.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </SettingsRow>

        <SettingsRow title={tr("显示模式")}>
          <ToggleGroup
            size="sm"
            spacing={0}
            variant="outline"
            type="single"
            value={themeMode}
            onValueChange={onThemeModeChange}
          >
            <ToggleGroupItem value="light" aria-label={tr("浅色")}>
              {tr("浅色")}</ToggleGroupItem>
            <ToggleGroupItem value="dark" aria-label={tr("深色")}>
              {tr("深色")}</ToggleGroupItem>
            <ToggleGroupItem value="system" aria-label={tr("跟随系统")}>
              {tr("跟随系统")}</ToggleGroupItem>
          </ToggleGroup>
        </SettingsRow>

        <SettingsRow title={tr("内容宽度")}>
          <ToggleGroup
            size="sm"
            spacing={0}
            variant="outline"
            type="single"
            value={contentLayout}
            onValueChange={onContentLayoutChange}
          >
            <ToggleGroupItem value="centered" aria-label={tr("居中")}>
              {tr("居中")}</ToggleGroupItem>
            <ToggleGroupItem value="full-width" aria-label={tr("铺满")}>
              {tr("铺满")}</ToggleGroupItem>
          </ToggleGroup>
        </SettingsRow>

        <SettingsRow title={tr("顶部栏")}>
          <ToggleGroup
            size="sm"
            spacing={0}
            variant="outline"
            type="single"
            value={navbarStyle}
            onValueChange={onNavbarStyleChange}
          >
            <ToggleGroupItem value="sticky" aria-label={tr("固定")}>
              {tr("固定")}</ToggleGroupItem>
            <ToggleGroupItem value="scroll" aria-label={tr("随页面滚动")}>
              {tr("随页面滚动")}</ToggleGroupItem>
          </ToggleGroup>
        </SettingsRow>

      <SettingsRow title={tr("恢复默认")} >
        <Button type="button" size="sm" variant="outline" onClick={handleRestore}>
          {tr("恢复默认外观")}</Button>
      </SettingsRow>
    </SettingsSection>
  );
}
