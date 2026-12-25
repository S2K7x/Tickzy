/**
 * Removes obvious secrets from text before it goes to an AI provider (threat model §8). Best effort: well-known key
 * formats, private keys, `password: …` pairs and payment card numbers. Names, emails and other personal data stay:
 * the model needs them, and the provider terms cover them. Patterns are linear (no nested quantifiers).
 */
const RULES: readonly (readonly [RegExp, string])[] = [
  // To the END line, or to the end of the text when the key was cut off.
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g, "[removed: private key]"],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, "[removed: token]"],
  [/\b(?:sk|pk|rk)[-_][\w-]{16,}/g, "[removed: api key]"],
  [/\btkz_live_[\w.]{16,}/g, "[removed: api key]"],
  [/\bwhsec_[\w+/=]{16,}/g, "[removed: api key]"],
  [/\b(?:gh[pousr]_|github_pat_|glpat-)\w[\w-]{15,}/g, "[removed: api key]"],
  [/\bxox[a-z]-[\w-]{10,}/g, "[removed: api key]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[removed: api key]"],
  [/\bAIza[\w-]{35}/g, "[removed: api key]"],
  // A digit is required, so "basic troubleshooting-steps" stays.
  [/\b(Bearer|Basic) (?=[a-z.~+/=_-]{0,200}\d)[\w.~+/=-]{16,}/gi, "$1 [removed: credential]"],
];
const LABELLED = /\b(password|passwd|passphrase|secret|api[ _-]?key|access[ _-]?token)(["']?\s{0,3}[:=]\s{0,3})("[^"\n]{4,200}"|'[^'\n]{4,200}'|[^\s"',;]{4,200})/gi;
/** Digits with spaces or dashes; `removeCards` looks for a card number inside. */
const DIGIT_RUN = /\b\d[\d -]{11,80}\d\b/g;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const d = Number(digits[digits.length - 1 - i]);
    const v = i % 2 ? d * 2 : d;
    sum += v > 9 ? v - 9 : v;
  }
  return sum % 10 === 0;
}

/**
 * Removes card numbers from a run of digit groups ("4111 1111 1111 1111 12-27"): whole groups only, 13–19 digits,
 * starting 2–6 as the card networks do, with a valid check digit, so order and phone numbers stay readable.
 */
function removeCards(run: string): string {
  const parts = run.split(/([ -]+)/); // group, separator, group, …
  for (let from = 0; from < parts.length; from += 2) {
    if (!parts[from]) continue;
    let digits = "";
    for (let to = from; to < parts.length && digits.length < 19; to += 2) {
      digits += parts[to];
      if (digits.length >= 13 && digits.length <= 19 && /^[2-6]/.test(digits) && luhn(digits)) {
        return [...parts.slice(0, from), "[removed: card number]", removeCards(parts.slice(to + 1).join(""))].join("");
      }
    }
  }
  return run;
}

export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, replacement] of RULES) out = out.replace(re, replacement);
  out = out.replace(LABELLED, (all, label: string, sep: string, value: string) => (value.startsWith("[removed") ? all : `${label}${sep}[removed: secret]`));
  return out.replace(DIGIT_RUN, removeCards);
}
