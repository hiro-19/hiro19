"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { SettingsPage, SettingsSection, SettingsRow } from "@/components/settings-layout";
import {LanguageSwitcher} from "@/components/language-switcher";
import { AppearancePreferences } from "../../_components/sidebar/layout-controls";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CHAT_SEND_MODE_OPTIONS, type ChatSendMode, setChatSendMode, useChatSendMode } from "@/lib/chat-send-mode";
export default function AppearancePage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const sendMode = useChatSendMode();
  return (
    <SettingsPage title={tr("交互与外观")}>
      <p className="settings-context">{tr("这些偏好立即应用于当前浏览器。")}</p>
      <SettingsSection title={tr("语言")}><SettingsRow title={tr("界面语言")} description={tr("界面语言立即应用，刷新后保留。") }><LanguageSwitcher/></SettingsRow></SettingsSection>
      <SettingsSection title={tr("消息交互")}>
        <SettingsRow title={tr("消息发送方式")} htmlFor="chat-send-mode">
          <Select value={sendMode} onValueChange={(value) => setChatSendMode(value as ChatSendMode)}>
            <SelectTrigger id="chat-send-mode">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {CHAT_SEND_MODE_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingsRow>
      </SettingsSection>
      <AppearancePreferences />
    </SettingsPage>
  );
}
