import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCALES, resolveLocale, directionFor } from "./locales";
import { uiI18n, loadLanguage, getUILocale, tr, uiDate, uiNumber } from "./core";
import { getGuideTopics, guideSections, guideTopic, searchGuide } from "../user-guide";
import { workbenchItems as sidebarItems } from "@/navigation/sidebar/sidebar-items";

test("locale resolution maps supported regions and safely falls back to English", () => {
  for (const [input, expected] of [
    ["zh-TW", "zh-CN"],
    ["ja_JP", "ja"],
    ["ko-KR", "ko"],
    ["ar-SA", "ar"],
    ["es-MX", "es"],
    ["el-GR", "el"],
    ["hi-IN", "hi"],
    ["en-GB", "en"],
    ["de-DE", "en"],
    ["", "en"],
  ])
    assert.equal(resolveLocale(input), expected);
  assert.equal(directionFor("ar"), "rtl");
  for (const lang of LOCALES.filter((v) => v !== "ar")) assert.equal(directionFor(lang), "ltr");
});
test("all bundled locales translate and interpolate without changing source values or guide anchors", async () => {
  await uiI18n.changeLanguage("zh-CN");
  const originalSections = getGuideTopics().map((t) => [t.id, guideSections(t).map((s) => s.id)]);
  const navChinese = JSON.stringify(sidebarItems);
  for (const lang of LOCALES) {
    await Promise.all([loadLanguage(lang), loadLanguage(lang)]);
    await uiI18n.changeLanguage(lang);
    assert.equal(getUILocale(), lang);
    assert.ok(tr("登录"));
    if (lang !== "zh-CN") assert.notEqual(tr("登录"), "登录");
    assert.equal(tr(undefined), undefined);
    assert.equal(tr(null), null);
    assert.equal(tr(0), 0);
    assert.equal(tr("https://原始内容.example/path"), "https://原始内容.example/path");
    assert.equal(tr("Uncatalogued {{name}}", { name: "<keep>&" }), "Uncatalogued <keep>&");
    const topics = getGuideTopics();
    assert.deepEqual(
      topics.map((t) => [t.id, guideSections(t).map((s) => s.id)]),
      originalSections,
    );
    const first = topics[0];
    assert.ok(searchGuide(first.title).some((r) => r.topic === first.id));
    assert.equal(guideTopic(first.id).id, first.id);
    assert.equal(uiNumber(12345.6), new Intl.NumberFormat(lang).format(12345.6));
    assert.equal(
      uiDate(0, { timeZone: "UTC", year: "numeric" }),
      new Date(0).toLocaleString(lang, { timeZone: "UTC", year: "numeric" }),
    );
  }
  await uiI18n.changeLanguage("en");
  assert.notEqual(JSON.stringify(sidebarItems), navChinese);
  // Missing translated keys fall back to the bundled English resource.
  uiI18n.addResource("en", "ui", "__fallback_fixture", "English fallback");
  assert.equal(tr("__fallback_fixture"), "English fallback");
  await uiI18n.changeLanguage("ar");
  assert.equal(tr("__fallback_fixture"), "English fallback");
  await uiI18n.changeLanguage("zh-CN");
});
