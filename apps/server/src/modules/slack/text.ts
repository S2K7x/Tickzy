/**
 * Slack message markup → plain text (ADR-039). Slack escapes `&`, `<`, `>` in text and wraps special tokens in
 * angle brackets: `<https://x|label>`, `<mailto:a@b|label>`, `<@U123>` (user), `<#C123|name>` (channel), `<!here>`,
 * `<!subteam^S123|@team>`. The formatted tree (ADR-035) comes later; this keeps the meaning in plain text.
 * Linear: one pass with a bounded token pattern over input capped at 40k characters.
 */
export const MAX_SLACK_TEXT = 40_000;

const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

export function slackToPlain(input: string, names: (userId: string) => string | undefined = () => undefined): string {
  const text = input.slice(0, MAX_SLACK_TEXT);
  return decode(text.replace(/<([^<>\n]{1,600})>/g, (_all, inner: string) => {
    const bar = inner.indexOf("|");
    const target = bar >= 0 ? inner.slice(0, bar) : inner;
    const label = bar >= 0 ? inner.slice(bar + 1) : "";
    if (target.startsWith("@")) return `@${label || names(target.slice(1)) || target.slice(1)}`;
    if (target.startsWith("#")) return `#${label || target.slice(1)}`;
    if (target.startsWith("!")) {
      const special = target.slice(1);
      if (special === "here" || special === "channel" || special === "everyone") return `@${special}`;
      return label || (special.startsWith("subteam^") ? "@team" : `@${special.split("^")[0]}`);
    }
    if (target.startsWith("mailto:")) return label || target.slice(7);
    if (/^https?:\/\//.test(target)) return label && label !== target ? `${label} (${target})` : target;
    return `<${inner}>`;
  })).trim();
}

/** User ids mentioned in a message (to resolve names before converting). */
export function mentionedUsers(input: string): string[] {
  return [...new Set([...input.slice(0, MAX_SLACK_TEXT).matchAll(/<@([UW][A-Z0-9]{2,30})[|>]/g)].map((m) => m[1]!))].slice(0, 20);
}
