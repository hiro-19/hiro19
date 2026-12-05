
import { tr } from "@/lib/i18n/core";
// Sidebar Variant
export const SIDEBAR_VARIANT_OPTIONS = [
  { get label() { return tr("Sidebar"); }, value: "sidebar" },
  { get label() { return tr("Inset"); }, value: "inset" },
  { get label() { return tr("Floating"); }, value: "floating" },
] as const;
export const SIDEBAR_VARIANT_VALUES = SIDEBAR_VARIANT_OPTIONS.map((v) => v.value);
export type SidebarVariant = (typeof SIDEBAR_VARIANT_VALUES)[number];

// Sidebar Collapsible
export const SIDEBAR_COLLAPSIBLE_OPTIONS = [
  { get label() { return tr("Icon"); }, value: "icon" },
  { get label() { return tr("Offcanvas"); }, value: "offcanvas" },
] as const;
export const SIDEBAR_COLLAPSIBLE_VALUES = SIDEBAR_COLLAPSIBLE_OPTIONS.map((v) => v.value);
export type SidebarCollapsible = (typeof SIDEBAR_COLLAPSIBLE_VALUES)[number];

// Content Layout
export const CONTENT_LAYOUT_OPTIONS = [
  { get label() { return tr("Centered"); }, value: "centered" },
  { get label() { return tr("Full Width"); }, value: "full-width" },
] as const;
export const CONTENT_LAYOUT_VALUES = CONTENT_LAYOUT_OPTIONS.map((v) => v.value);
export type ContentLayout = (typeof CONTENT_LAYOUT_VALUES)[number];

// Navbar Style
export const NAVBAR_STYLE_OPTIONS = [
  { get label() { return tr("Sticky"); }, value: "sticky" },
  { get label() { return tr("Scroll"); }, value: "scroll" },
] as const;
export const NAVBAR_STYLE_VALUES = NAVBAR_STYLE_OPTIONS.map((v) => v.value);
export type NavbarStyle = (typeof NAVBAR_STYLE_VALUES)[number];
