
import { tr } from "@/lib/i18n/core";
import packageJson from "../../package.json";

const currentYear = new Date().getFullYear();

export const APP_CONFIG = {
  name: "Gatyusha",
  version: packageJson.version,
  copyright: `© ${currentYear}, Gatyusha.`,
  meta: {
    title: "Gatyusha",
    get description() { return tr("LLM 驱动的自主渗透测试系统控制台"); },
  },
};
