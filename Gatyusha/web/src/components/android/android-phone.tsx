"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import {
  ArrowLeft,
  BatteryFull,
  Bell,
  BriefcaseBusiness,
  CalendarDays,
  Check,
  ChevronRight,
  CircleUserRound,
  Clock3,
  FileCheck2,
  FileText,
  Fingerprint,
  House,
  LayoutGrid,
  ListChecks,
  ScanLine,
  Search,
  ShieldCheck,
  Signal,
  Sparkles,
  Wallet,
  Wifi,
} from "lucide-react";

import styles from "./android-workspace.module.css";
import type { Scene } from "./demo-data";

interface PhoneProps {
  scene: Scene;
  interactive: boolean;
  disconnected?: boolean;
  onNavigate: (scene: Scene) => void;
}

export function AndroidPhone({ scene, interactive, disconnected = false, onNavigate }: PhoneProps) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const go = (next: Scene) => {
    if (interactive) onNavigate(next);
  };
  return (
    <section className={styles.phone} data-interactive={interactive} aria-label={tr("栖云办公应用演示画面")}>
      <div className={styles.phoneCamera} />
      <div className={styles.phoneScreen}>
        <div className={styles.phoneStatus}>
          <span>14:35</span>
          <span>
            <Signal size={11} />
            <Wifi size={12} />
            <BatteryFull size={17} />
          </span>
        </div>
        {scene === "workspace" && (
          <>
            <div className={styles.appHero}>
              <div className={styles.appBrand}>
                <span>
                  <span className={styles.brandGlyph}>{tr("栖")}</span>{tr("栖云办公")}</span>
                <Bell size={17} />
              </div>
              <p className={styles.appGreeting}>
                {tr("下午好，陈晓")}<span>☀</span>
              </p>
              <p className={styles.appSubheading}>{tr("让每一份工作，有条不紊。")}</p>
              <div className={styles.appSummary}>
                <div>
                  <strong>03</strong>
                  <span>{tr("待办事项")}</span>
                </div>
                <div>
                  <strong>12</strong>
                  <span>{tr("本周已完成")}</span>
                </div>
                <div>
                  <strong>02</strong>
                  <span>{tr("最新通知")}</span>
                </div>
              </div>
            </div>
            <div className={styles.appBody}>
              <div className={styles.quickActions}>
                {[
                  { icon: FileCheck2, label: tr("审批"), scene: "approvals" },
                  { icon: Wallet, label: tr("报销"), scene: "detail" },
                  { icon: CalendarDays, label: tr("日程"), scene: "approvals" },
                  { icon: LayoutGrid, label: tr("全部"), scene: "profile" },
                ].map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    disabled={!interactive}
                    onClick={() => go(item.scene as Scene)}
                  >
                    <span>
                      <item.icon size={21} />
                    </span>
                    {item.label}
                  </button>
                ))}
              </div>
              <div className={styles.appSectionTitle}>
                <strong>
                  {tr("我的待办")}<span>3</span>
                </strong>
                <button type="button" disabled={!interactive} onClick={() => go("approvals")}>
                  {tr("全部")}<ChevronRight size={12} />
                </button>
              </div>
              <button type="button" className={styles.expenseCard} disabled={!interactive} onClick={() => go("detail")}>
                <div className={styles.expenseTop}>
                  <span>
                    <FileText size={15} />
                    {tr("差旅报销")}</span>
                  <small>{tr("审批中")}</small>
                </div>
                <strong>
                  ¥ 1,280<span>.00</span>
                </strong>
                <p>{tr("上海客户拜访 · 交通及住宿")}</p>
                <div className={styles.expenseBottom}>
                  <span>
                    <span className={styles.tinyAvatar}>{tr("陈")}</span>{tr("陈晓 · 今天 10:24")}</span>
                  <ChevronRight size={15} />
                </div>
              </button>
              <div className={styles.noticeCard}>
                <span className={styles.noticeIcon}>
                  <Bell size={16} />
                </span>
                <div>
                  <strong>{tr("团队公告")}</strong>
                  <p>{tr("十一月团队协作指南已更新")}</p>
                </div>
                <ChevronRight size={14} />
              </div>
            </div>
          </>
        )}
        {scene === "approvals" && (
          <>
            <div className={styles.innerAppHeader}>
              <button type="button" disabled={!interactive} onClick={() => go("workspace")} aria-label={tr("返回工作台")}>
                <ArrowLeft size={18} />
              </button>
              <strong>{tr("待办审批")}</strong>
              <Search size={17} />
            </div>
            <div className={styles.appFilter}>
              <strong>
                {tr("待处理")}<span>3</span>
              </strong>
              <span>{tr("已处理")}</span>
              <span>{tr("我发起的")}</span>
            </div>
            <div className={styles.appBody}>
              <p className={styles.appDate}>{tr("今天，11 月 11 日")}</p>
              {[
                { title: tr("差旅报销"), desc: "上海客户拜访 · 交通及住宿", icon: Wallet, number: "¥ 1,280.00" },
                { title: tr("采购申请"), desc: "研发设备及办公配件", icon: BriefcaseBusiness, number: "¥ 680.00" },
                { title: tr("请假申请"), desc: "年假 · 11月15日", icon: CalendarDays, number: "1 天" },
              ].map((item) => (
                <button
                  key={item.title}
                  type="button"
                  className={styles.approvalCard}
                  disabled={!interactive}
                  onClick={() => go("detail")}
                >
                  <span className={styles.approvalIcon}>
                    <item.icon size={18} />
                  </span>
                  <div>
                    <strong>{item.title}</strong>
                    <p>{item.desc}</p>
                    <b>{item.number}</b>
                  </div>
                  <ChevronRight size={14} />
                </button>
              ))}
            </div>
          </>
        )}
        {scene === "detail" && (
          <>
            <div className={styles.innerAppHeader}>
              <button type="button" disabled={!interactive} onClick={() => go("approvals")} aria-label={tr("返回审批列表")}>
                <ArrowLeft size={18} />
              </button>
              <strong>{tr("报销详情")}</strong>
              <FileText size={17} />
            </div>
            <div className={styles.detailHero}>
              <span>
                <Clock3 size={17} /> {tr("审批中")}</span>
              <h3>{tr("差旅报销")}</h3>
              <strong>¥ 1,280.00</strong>
              <p>{tr("申请编号 EXP-1024")}</p>
            </div>
            <div className={styles.appBody}>
              <div className={styles.detailFields}>
                {[
                  ["申请人", "陈晓"],
                  ["所属部门", "产品研发部"],
                  ["报销类型", "差旅费用"],
                  ["事由", "上海客户拜访"],
                  ["提交时间", "11-11 10:24"],
                ].map(([label, value]) => (
                  <div key={label}>
                    <span>{tr(label)}</span>
                    <strong>{tr(value)}</strong>
                  </div>
                ))}
              </div>
              <div className={styles.approvalProgress}>
                <strong>{tr("审批流程")}</strong>
                <p>
                  <span>
                    <Check size={11} />
                  </span>
                  {tr("陈晓提交申请")}<small>10:24</small>
                </p>
                <p>
                  <span>
                    <Clock3 size={11} />
                  </span>
                  {tr("部门负责人审批中")}</p>
              </div>
            </div>
          </>
        )}
        {scene === "profile" && (
          <>
            <div className={styles.profileHero}>
              <div className={styles.profileAvatar}>{tr("陈")}</div>
              <h3>{tr("陈晓")}</h3>
              <p>{tr("产品研发部 · 普通成员")}</p>
              <span>
                <ShieldCheck size={12} /> {tr("企业身份已认证")}</span>
            </div>
            <div className={styles.appBody}>
              <div className={styles.detailFields}>
                {[
                  { label: tr("个人资料"), value: "demo-user-1024", icon: CircleUserRound },
                  { label: tr("账户安全"), value: "已开启", icon: Fingerprint },
                  { label: tr("我的申请"), value: "12 条", icon: ListChecks },
                ].map((item) => (
                  <div key={item.label}>
                    <span>
                      <item.icon size={15} />
                      {item.label}
                    </span>
                    <strong>{item.value}</strong>
                  </div>
                ))}
              </div>
              <div className={styles.appDemoNote}>
                <Sparkles size={15} />
                <p>{tr("当前内容仅用于安卓调试界面演示。")}</p>
              </div>
            </div>
          </>
        )}
        <div className={styles.appBottomNav}>
          {[
            { id: "workspace", icon: House, label: tr("工作台") },
            { id: "approvals", icon: ListChecks, label: tr("审批") },
            { id: "profile", icon: CircleUserRound, label: tr("我的") },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              disabled={!interactive}
              data-active={scene === item.id || (item.id === "approvals" && scene === "detail")}
              onClick={() => go(item.id as Scene)}
            >
              <item.icon size={18} />
              <span>{item.label}</span>
            </button>
          ))}
        </div>
        <div className={styles.androidGesture}>
          <span />
        </div>
        {disconnected && (
          <div className={styles.phonePaused}>
            <ScanLine size={28} />
            <strong>{tr("画面已暂停")}</strong>
            <span>{tr("演示设备保留当前页面")}</span>
          </div>
        )}
      </div>
      <span className={styles.phoneSideButton} />
    </section>
  );
}
