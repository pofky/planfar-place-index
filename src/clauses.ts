// Overpass clauses as data: what the sights layers keep is what the planner's
// own Overpass question asks (CATEGORY_QUERY in filters.ts), read from that
// same text so the index and Overpass cannot drift apart.
//
// A clause is `type["key"]`, `type["key"="v"]` or `type["key"~"regex"]`, any
// number of tag tests, type one of node, way, rel, nwr. Overpass's `~` is a
// regular expression that matches anywhere in the value (not anchored), and
// `["key"]` is "has the key"; both are mirrored here.
//
// Pure: used by the builder (scripts/place-index/build.mts) and the tests.

export type ClauseType = "node" | "way" | "rel" | "nwr";

/** One tag test of a clause. */
export type TagTest =
  | { key: string; op: "has" }
  | { key: string; op: "eq"; value: string }
  | { key: string; op: "re"; pattern: string; re: RegExp };

export interface Clause {
  type: ClauseType;
  tests: TagTest[];
}

const CLAUSE = /^(node|way|rel|nwr)((?:\["[^"]+"(?:[=~]"[^"]*")?\])+)$/;
const TEST = /\["([^"]+)"(?:([=~])"([^"]*)")?\]/g;

/** The clauses of a category's query text (`;`-separated). Throws on text it
 *  does not understand, so a new kind of clause in filters.ts fails the
 *  build instead of being silently left out of the index. */
export function parseClauses(query: string): Clause[] {
  return query.split(";").map((raw) => raw.trim()).filter(Boolean).map((raw) => {
    const m = CLAUSE.exec(raw);
    if (!m) throw new Error(`place index: cannot read the Overpass clause ${JSON.stringify(raw)}`);
    const tests: TagTest[] = [];
    for (const t of m[2].matchAll(TEST)) {
      const [, key, op, value] = t;
      if (!op) tests.push({ key, op: "has" });
      else if (op === "=") tests.push({ key, op: "eq", value });
      else tests.push({ key, op: "re", pattern: value, re: new RegExp(value) });
    }
    return { type: m[1] as ClauseType, tests };
  });
}

/** Whether an element of `type` with `tags` is returned by one of the clauses. */
export function clausesMatch(clauses: readonly Clause[], type: "node" | "way" | "relation", tags: Readonly<Record<string, string>>): boolean {
  const code = type === "relation" ? "rel" : type;
  return clauses.some((c) => (c.type === "nwr" || c.type === code) && c.tests.every((t) => {
    const v = tags[t.key];
    if (v === undefined) return false;
    if (t.op === "has") return true;
    return t.op === "eq" ? v === t.value : t.re.test(v);
  }));
}

/** A pattern that is only alternatives of plain words (`a|b|c`), as a list. */
const WORDS = /^[A-Za-z0-9_:]+(?:\|[A-Za-z0-9_:]+)*$/;

/**
 * osmium tags-filter expressions that select a superset of what the clauses
 * match, so the build reads the filtered file and not the whole extract. Each
 * clause is filtered by its first test: a regular expression of plain words
 * becomes one substring expression per word (`n/tourism=*attraction`, osmium's
 * leading asterisk, the same meaning as an unanchored match), anything else
 * the bare key. The exact test is `clausesMatch`.
 */
export function osmiumExpressions(clauses: readonly Clause[]): string[] {
  const out = new Set<string>();
  for (const c of clauses) {
    const t = c.tests[0];
    const prefix = c.type === "node" ? "n" : c.type === "way" ? "w" : c.type === "rel" ? "r" : "nwr";
    if (t.op === "eq") out.add(`${prefix}/${t.key}=${t.value}`);
    else if (t.op === "re" && WORDS.test(t.pattern)) for (const w of t.pattern.split("|")) out.add(`${prefix}/${t.key}=*${w}`);
    else out.add(`${prefix}/${t.key}`);
  }
  return [...out];
}
