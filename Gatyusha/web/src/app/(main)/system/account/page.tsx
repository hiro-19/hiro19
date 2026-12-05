"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import { useState } from "react";
import { KeyRound, LogOut, Pencil } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { SettingsPage, SettingsSection, SettingsRow } from "@/components/settings-layout";
import { useCurrentUser } from "@/hooks/use-current-user";
import { auth } from "@/lib/auth";
import { getInitials } from "@/lib/utils";
import { ChangePasswordDialog } from "../../_components/sidebar/change-password-dialog";

import {ChangeUsernameDialog} from "./change-username-dialog";

export default function AccountPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const user = useCurrentUser();
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [usernameOpen,setUsernameOpen]=useState(false);
  return (
    <SettingsPage title={tr("账户")}>
      <SettingsSection title={tr("个人信息")}>
        <SettingsRow title={tr("当前账户")} description={user.email || undefined}>
          <Avatar className="size-8"><AvatarImage src={user.avatar || undefined} alt={user.name} /><AvatarFallback>{getInitials(user.name)}</AvatarFallback></Avatar>
          <span className="text-sm">{user.name}</span>
        </SettingsRow>
        <SettingsRow title={tr("用户名")}><span className="text-sm text-muted-foreground">{user.username}</span><Button size="sm" variant="outline" onClick={()=>setUsernameOpen(true)}><Pencil/>{tr("修改用户名")}</Button></SettingsRow>
      </SettingsSection>
      <SettingsSection title={tr("登录安全")}>
        <SettingsRow title={tr("登录密码")}><Button size="sm" variant="outline" onClick={() => setPasswordOpen(true)}><KeyRound />{tr("修改密码")}</Button></SettingsRow>
        <SettingsRow title={tr("退出登录")} ><Button size="sm" variant="outline" onClick={() => { auth.clearToken(); window.location.href = "/login"; }}><LogOut />{tr("退出登录")}</Button></SettingsRow>
      </SettingsSection>
      <ChangeUsernameDialog open={usernameOpen} onOpenChange={setUsernameOpen} username={user.username}/>
      <ChangePasswordDialog open={passwordOpen} onOpenChange={setPasswordOpen} />
    </SettingsPage>
  );
}
