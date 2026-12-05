"use client";

import { useSyncExternalStore } from "react";

export interface AndroidDevice {
  id: string;
  name: string;
  kind: "virtual" | "phone";
  model: string;
  android: string;
  abi: string;
  status: "available" | "busy" | "offline";
  connection: "platform" | "usb" | "wifi";
  owner: string;
  serial: string;
  root: boolean;
  frida: boolean;
  capture: boolean;
  task?: string;
}

export const virtualProfiles = [
  { id: "aosp14", model: "Pixel 8", android: "14", abi: "x86_64", root: true, frida: true, capture: true },
  { id: "aosp13", model: "Pixel 6", android: "13", abi: "x86_64", root: true, frida: true, capture: true },
  { id: "aosp15", model: "Pixel 9", android: "15", abi: "x86_64", root: true, frida: true, capture: true },
];

const initialDevices: AndroidDevice[] = [
  {
    ...virtualProfiles[0],
    id: "virtual-pixel8",
    name: "Pixel 8 分析环境",
    kind: "virtual",
    status: "available",
    connection: "platform",
    owner: "平台设备池",
    serial: "emulator-5554",
  },
  {
    ...virtualProfiles[1],
    id: "virtual-pixel6",
    name: "Android 13 兼容环境",
    kind: "virtual",
    status: "available",
    connection: "platform",
    owner: "平台设备池",
    serial: "emulator-5556",
  },
  {
    id: "phone-xiaomi14",
    name: "我的小米 14",
    kind: "phone",
    model: "Xiaomi 14",
    android: "14",
    abi: "arm64-v8a",
    status: "available",
    connection: "usb",
    owner: "我的设备",
    serial: "demo-xiaomi-14",
    root: false,
    frida: false,
    capture: false,
  },
  {
    ...virtualProfiles[0],
    id: "virtual-busy",
    name: "团队测试环境",
    kind: "virtual",
    status: "busy",
    connection: "platform",
    owner: "团队设备池",
    serial: "emulator-5558",
    task: "移动端接口验证 · worker-03",
  },
  {
    id: "phone-samsung",
    name: "三星兼容测试机",
    kind: "phone",
    model: "Galaxy S23",
    android: "13",
    abi: "arm64-v8a",
    status: "offline",
    connection: "wifi",
    owner: "我的设备",
    serial: "demo-galaxy-s23",
    root: false,
    frida: false,
    capture: false,
  },
];

interface Inventory {
  devices: AndroidDevice[];
  selectedId: string | null;
}

export const deviceStorageKey = "gatyusha-android-device-preview-v1";
const initialInventory: Inventory = { devices: initialDevices, selectedId: null };
let inventory = initialInventory;
let serialized: string | null | undefined;
let memoryOnly = false;
const listeners = new Set<() => void>();

function isDevice(value: unknown): value is AndroidDevice {
  if (!value || typeof value !== "object") return false;
  const d = value as Record<string, unknown>;
  return (
    ["id", "name", "model", "android", "abi", "owner", "serial"].every((k) => typeof d[k] === "string") &&
    ["virtual", "phone"].includes(String(d.kind)) &&
    ["available", "busy", "offline"].includes(String(d.status)) &&
    ["platform", "usb", "wifi"].includes(String(d.connection)) &&
    ["root", "frida", "capture"].every((k) => typeof d[k] === "boolean")
  );
}

function readInventory(): Inventory {
  if (memoryOnly) return inventory;
  try {
    const raw = localStorage.getItem(deviceStorageKey);
    if (raw !== serialized) {
      serialized = raw;
      const saved: unknown = raw ? JSON.parse(raw) : null;
      if (
        saved &&
        typeof saved === "object" &&
        "devices" in saved &&
        Array.isArray(saved.devices) &&
        saved.devices.every(isDevice)
      ) {
        const selectedId = "selectedId" in saved && typeof saved.selectedId === "string" ? saved.selectedId : null;
        inventory = {
          devices: saved.devices,
          selectedId,
        };
      } else inventory = initialInventory;
    }
  } catch {
    /* The preview remains usable when browser storage is unavailable. */
  }
  return inventory;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const storageChanged = (event: StorageEvent) => {
    if (event.key === deviceStorageKey || event.key === null) listener();
  };
  window.addEventListener("storage", storageChanged);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", storageChanged);
  };
}

function writeInventory(update: (current: Inventory) => Inventory) {
  inventory = update(readInventory());
  serialized = JSON.stringify(inventory);
  try {
    localStorage.setItem(deviceStorageKey, serialized);
  } catch {
    memoryOnly = true;
  }
  for (const listener of listeners) listener();
}

export function useDeviceInventory() {
  const current = useSyncExternalStore(subscribe, readInventory, () => initialInventory);
  return {
    ...current,
    selectDevice(id: string | null) {
      writeInventory((state) => {
        if (id === null) return { ...state, selectedId: null };
        return state.devices.some((d) => d.id === id && d.status === "available")
          ? { ...state, selectedId: id }
          : state;
      });
    },
    addDevice(device: AndroidDevice) {
      writeInventory((state) => ({ ...state, devices: [...state.devices, device] }));
    },
    updateDevice(id: string, patch: Partial<AndroidDevice>) {
      writeInventory((state) => ({
        ...state,
        devices: state.devices.map((d) => (d.id === id ? { ...d, ...patch } : d)),
      }));
    },
    removeDevice(id: string) {
      // Retain the configured ID so an unavailable device never falls back to another.
      writeInventory((state) => ({ ...state, devices: state.devices.filter((d) => d.id !== id) }));
    },
  };
}

// Runtime views consume only the configured identity. They cannot select a
// different device or treat route parameters as configuration.
export function useConfiguredAndroidDevice() {
  const current = useSyncExternalStore(subscribe, readInventory, () => initialInventory);
  const device = current.devices.find((d) => d.id === current.selectedId);
  return { deviceId: current.selectedId, device };
}
