import articles from "@/content/user-guide.json";
import { uiI18n, getUILocale, tr } from "@/lib/i18n/core";
export type GuideTopic = (typeof articles)[number] & { anchorMap?: Record<string, string> };
const cache = new Map<string, GuideTopic[]>();
export function guideAnchor(text: string) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "");
}
export function guideHeadingId(topic: GuideTopic, text: string) {
  return topic.anchorMap?.[text] ?? guideAnchor(text);
}
export function getGuideTopics(): GuideTopic[] {
  const locale = getUILocale();
  const cached = cache.get(locale);
  if (cached) return cached;
  const bundle = uiI18n.getResourceBundle(locale, "guide") as
    | Record<string, { title: string; keywords: string[]; content: string }>
    | undefined;
  const result = articles.map((original) => {
    const translated = bundle?.[original.id];
    if (!translated || locale === "zh-CN") return { ...original, group: tr(original.group) };
    const headings = (body: string) => [...body.matchAll(/^#{2,3} (.+)$/gm)].map((m) => m[1]);
    const from = headings(original.content),
      to = headings(translated.content);
    // Heading count is validated by the catalog check; an invalid document falls back intact.
    if (from.length !== to.length) return original;
    const anchorMap = Object.fromEntries(to.map((heading, index) => [heading, guideAnchor(from[index])]));
    return { ...original, ...translated, group: tr(original.group), anchorMap };
  });
  cache.set(locale, result);
  return result;
}
export function guideTopic(id: string) {
  const topics = getGuideTopics();
  return topics.find((t) => t.id === id) ?? topics[0];
}
export function guideSections(topic: GuideTopic) {
  return [...topic.content.matchAll(/^## (.+)$/gm)].map((m) => ({ title: m[1], id: guideHeadingId(topic, m[1]) }));
}
export function contextualGuide(pathname: string, search = "") {
  if (pathname.startsWith("/function/tasks/detail")) {
    const tab = new URLSearchParams(search).get("tab");
    const tabs: Record<string, string> = {
      browser: "browser",
      modeling: "modeling",
      findings: "findings",
      retests: "findings",
      graph: "findings",
      report: "findings",
      assets: "assets",
      coverage: "assets",
      intercept: "intercept",
    };
    return tabs[tab ?? ""] ?? "tasks";
  }
  return (
    [...getGuideTopics()]
      .sort((a, b) => Math.max(0, ...b.paths.map((p) => p.length)) - Math.max(0, ...a.paths.map((p) => p.length)))
      .find((t) => t.paths.some((p) => pathname === p || pathname.startsWith(p + "/")))?.id ?? "quickstart"
  );
}
export function searchGuide(query: string) {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return getGuideTopics()
    .flatMap((topic) =>
      topic.content.split(/^## /m).flatMap((body, index) => {
        const line = index ? body.split("\n")[0] : topic.title,
          text = (topic.title + " " + topic.keywords.join(" ") + " " + body).toLocaleLowerCase();
        if (!terms.every((t) => text.includes(t))) return [];
        const plain = body.replace(/^#+ /gm, "").replace(/[*`]/g, "").replace(/\s+/g, " ").trim(),
          position = Math.max(0, plain.toLocaleLowerCase().indexOf(terms[0]) - 30);
        return [
          {
            topic: topic.id,
            title: topic.title,
            section: index ? guideHeadingId(topic, line) : "",
            heading: line,
            excerpt: plain.slice(position, position + 110),
          },
        ];
      }),
    )
    .slice(0, 40);
}
