// Splitting a policy document into passages: one RULE per passage (book lesson 19.13).
//
// Not every 2,000 characters, and not the whole document: a passage that holds
// one rule makes the match, the citation and the answer all about the same
// thing (practice question 11). The rule's number is its line, so a citation
// "discounts, line 3" points at exactly one rule a person can read and check.
//
// The format is plain text a manager can write:
//
//   # Discounts
//
//   1. A salesperson may give up to 10 percent off the list price.
//   2. Discounts above 10 percent need the sales manager's written approval.
//
// The first "# " line is the title. Every rule starts with its number, a dot and
// a space. A rule may continue on the next lines (they are joined with a space).
// Anything else (blank lines, notes before the first rule) is ignored.
//
// This file imports nothing, so scripts/embed.ts (Node) and add_policy_document
// (the Worker) split documents in exactly the same way.

export interface PolicyRule {
  /** The rule's number in the document: the line a citation points at. */
  line: number;
  content: string;
}

export interface ParsedPolicy {
  title: string;
  rules: PolicyRule[];
}

/** Limits that keep one document cheap to embed and small in a model's context. */
export const POLICY_LIMITS = {
  maxDocumentChars: 20_000,
  maxRules: 100,
  maxRuleChars: 1_000,
  maxTitleChars: 120,
} as const;

export class PolicyFormatError extends Error {}

const TITLE = /^#\s+(.+)$/;
const RULE = /^(\d{1,3})\.\s+(.+)$/;

/** Splits a policy document into its title and one passage per numbered rule. Throws PolicyFormatError with a clear reason. */
export function splitPolicy(text: string): ParsedPolicy {
  if (text.length > POLICY_LIMITS.maxDocumentChars) {
    throw new PolicyFormatError(`The document is ${text.length} characters; the limit is ${POLICY_LIMITS.maxDocumentChars}. Split it into smaller documents.`);
  }
  let title: string | undefined;
  const rules: PolicyRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const heading = title === undefined && rules.length === 0 ? TITLE.exec(line) : null;
    if (heading) {
      title = heading[1]!.trim();
      continue;
    }
    const rule = RULE.exec(line);
    if (rule) {
      rules.push({ line: Number(rule[1]), content: rule[2]!.trim() });
    } else if (rules.length > 0) {
      // A rule that runs over several lines.
      rules[rules.length - 1]!.content += ` ${line}`;
    }
  }

  if (!title) throw new PolicyFormatError('The document needs a title on its first line, such as "# Discounts".');
  if (title.length > POLICY_LIMITS.maxTitleChars) throw new PolicyFormatError(`The title is longer than ${POLICY_LIMITS.maxTitleChars} characters.`);
  if (rules.length === 0) throw new PolicyFormatError('The document has no numbered rules. Start each rule with its number, such as "1. ".');
  if (rules.length > POLICY_LIMITS.maxRules) throw new PolicyFormatError(`The document has ${rules.length} rules; the limit is ${POLICY_LIMITS.maxRules}.`);

  const seen = new Set<number>();
  for (const rule of rules) {
    if (rule.line < 1) throw new PolicyFormatError("Rule numbers start at 1.");
    if (seen.has(rule.line)) throw new PolicyFormatError(`Rule ${rule.line} appears twice. Each rule needs its own number, because the number is its citation.`);
    seen.add(rule.line);
    if (rule.content.length > POLICY_LIMITS.maxRuleChars) {
      throw new PolicyFormatError(`Rule ${rule.line} is longer than ${POLICY_LIMITS.maxRuleChars} characters. Split it into two rules.`);
    }
  }
  return { title, rules };
}
