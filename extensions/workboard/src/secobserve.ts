import { createHash } from "node:crypto";
import type {
  WorkboardSecurityGate,
  WorkboardSecuritySeverity,
} from "@openclaw/workboard-contract";
import { isWorkboardSecuritySeverity } from "@openclaw/workboard-contract";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { z } from "zod";

const SECOBSERVE_TIMEOUT_MS = 30_000;
const SECOBSERVE_MAX_BYTES = 4 * 1024 * 1024;
const SECOBSERVE_MAX_PAGES = 50;

/** `plugins.entries.workboard.config.security.secobserve` without its token. */
export type SecObserveConfig = {
  apiUrl: string;
  uiUrl: string;
  /** Board id to product name; a board without an entry maps to the product named like it. */
  productOverrides: Record<string, string>;
};

export function parseSecObserveConfig(pluginConfig: unknown): SecObserveConfig | undefined {
  const security = isRecord(pluginConfig) ? pluginConfig.security : undefined;
  const secobserve = isRecord(security) ? security.secobserve : undefined;
  if (!isRecord(secobserve)) {
    return undefined;
  }
  const { apiUrl, uiUrl, productOverrides } = secobserve;
  if (typeof apiUrl !== "string" || typeof uiUrl !== "string") {
    return undefined;
  }
  return {
    apiUrl: apiUrl.replace(/\/+$/, ""),
    uiUrl: uiUrl.replace(/\/+$/, ""),
    productOverrides: isRecord(productOverrides)
      ? Object.fromEntries(
          Object.entries(productOverrides).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : {},
  };
}

const countField = z.number().int().nonnegative();

const productSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  security_gate_passed: z.boolean().nullable(),
  repository_default_branch_name: z.string().nullable().optional(),
  active_critical_observation_count: countField,
  active_high_observation_count: countField,
  active_medium_observation_count: countField,
  active_low_observation_count: countField,
  active_none_observation_count: countField,
  active_unknown_observation_count: countField,
});

const observationSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  current_severity: z.string(),
  current_status: z.string(),
  scanner_name: z.string().nullable().optional(),
  scanner: z.string(),
  origin_source_file: z.string().nullable().optional(),
  origin_source_line_start: z.number().int().nullable().optional(),
  origin_source_file_url: z.string().nullable().optional(),
  origin_component_name_version: z.string().nullable().optional(),
  created: z.string(),
  import_last_seen: z.string(),
});

const pageSchema = <T extends z.ZodType>(item: T) =>
  z.object({ next: z.string().nullable(), results: z.array(item) });

/** A SecObserve product as the poll reads it. */
export type SecObserveProduct = {
  id: number;
  name: string;
  gate: WorkboardSecurityGate;
  branch: string;
  counts: Record<WorkboardSecuritySeverity, number>;
};

/** One observation on the default branch that fails the product's security gate. */
export type SecObserveObservation = {
  id: number;
  rule: string;
  /** The scanner without its version: `Semgrep OSS`, not `Semgrep OSS / 1.186.0`. */
  scanner: string;
  severity: WorkboardSecuritySeverity;
  status: string;
  location: string;
  sourceUrl?: string;
  firstSeen: string;
  lastSeen: string;
};

function severityOf(value: string): WorkboardSecuritySeverity {
  const severity = value.toLowerCase();
  return isWorkboardSecuritySeverity(severity) ? severity : "unknown";
}

function toProduct(raw: z.infer<typeof productSchema>): SecObserveProduct {
  return {
    id: raw.id,
    name: raw.name,
    gate:
      raw.security_gate_passed === null
        ? "disabled"
        : raw.security_gate_passed
          ? "passed"
          : "failed",
    branch: raw.repository_default_branch_name || "main",
    counts: {
      critical: raw.active_critical_observation_count,
      high: raw.active_high_observation_count,
      medium: raw.active_medium_observation_count,
      low: raw.active_low_observation_count,
      none: raw.active_none_observation_count,
      unknown: raw.active_unknown_observation_count,
    },
  };
}

function locationOf(raw: z.infer<typeof observationSchema>): string {
  if (raw.origin_source_file) {
    return raw.origin_source_line_start
      ? `${raw.origin_source_file}:${raw.origin_source_line_start}`
      : raw.origin_source_file;
  }
  return raw.origin_component_name_version || `observation ${raw.id}`;
}

function toObservation(raw: z.infer<typeof observationSchema>): SecObserveObservation {
  return {
    id: raw.id,
    rule: raw.title,
    scanner: (raw.scanner_name || raw.scanner.split(" / ")[0] || raw.scanner).trim(),
    severity: severityOf(raw.current_severity),
    status: raw.current_status,
    location: locationOf(raw),
    ...(raw.origin_source_file_url ? { sourceUrl: raw.origin_source_file_url } : {}),
    firstSeen: raw.created,
    lastSeen: raw.import_last_seen,
  };
}

export type SecObserveClient = {
  /** The product named exactly `name`, or undefined when SecObserve has none. */
  product(name: string): Promise<SecObserveProduct | undefined>;
  failingObservations(product: SecObserveProduct): Promise<SecObserveObservation[]>;
};

export function createSecObserveClient(params: {
  apiUrl: string;
  token: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}): SecObserveClient {
  const get = async <T extends z.ZodType>(
    path: string,
    query: Record<string, string>,
    schema: T,
  ): Promise<z.infer<T>> => {
    const url = `${params.apiUrl}/api/${path}?${new URLSearchParams(query)}`;
    const timeout = AbortSignal.timeout(SECOBSERVE_TIMEOUT_MS);
    const response = await (params.fetch ?? fetch)(url, {
      headers: { accept: "application/json", authorization: `APIToken ${params.token}` },
      signal: params.signal ? AbortSignal.any([params.signal, timeout]) : timeout,
    });
    const text = (await readResponseWithLimit(response, SECOBSERVE_MAX_BYTES)).toString("utf8");
    if (!response.ok) {
      throw new Error(`SecObserve GET /api/${path} failed: HTTP ${response.status}`);
    }
    return schema.parse(JSON.parse(text));
  };
  const pages = async <T extends z.ZodType>(
    path: string,
    query: Record<string, string>,
    item: T,
  ): Promise<Array<z.infer<T>>> => {
    const results: Array<z.infer<T>> = [];
    for (let page = 1; page <= SECOBSERVE_MAX_PAGES; page += 1) {
      const read = await get(
        path,
        { ...query, page_size: "100", page: String(page) },
        pageSchema(item),
      );
      results.push(...read.results);
      if (!read.next) {
        return results;
      }
    }
    throw new Error(`SecObserve /api/${path} has more than ${SECOBSERVE_MAX_PAGES} pages.`);
  };
  return {
    async product(name) {
      // The name filter matches substrings.
      const products = await pages("products/", { name }, productSchema);
      const exact = products.find((product) => product.name === name);
      return exact ? toProduct(exact) : undefined;
    },
    async failingObservations(product) {
      const observations = await pages(
        "observations/",
        {
          product: String(product.id),
          branch_name: product.branch,
          fails_security_gate: "true",
        },
        observationSchema,
      );
      return observations.map(toObservation);
    },
  };
}

/** What one gate-failing group's card follows: a product, a scanner, and a rule. */
export type SecurityGroup = {
  key: string;
  scanner: string;
  rule: string;
  severity: WorkboardSecuritySeverity;
  /** Sorted by location. */
  observations: SecObserveObservation[];
  locationsDigest: string;
};

function digest(value: string, length: number): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

export function securityGroupKey(productName: string, scanner: string, rule: string): string {
  return `sec:${productName}:${digest(`${scanner}|${rule}`, 12)}`;
}

const SEVERITY_RANK: Record<WorkboardSecuritySeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4,
  unknown: 5,
};

export function worstSeverity(
  severities: Iterable<WorkboardSecuritySeverity>,
): WorkboardSecuritySeverity {
  let worst: WorkboardSecuritySeverity = "unknown";
  for (const severity of severities) {
    if (SEVERITY_RANK[severity] < SEVERITY_RANK[worst]) {
      worst = severity;
    }
  }
  return worst;
}

/** Groups a product's gate-failing observations by scanner and rule, worst first, then by rule. */
export function groupSecurityObservations(
  productName: string,
  observations: readonly SecObserveObservation[],
): SecurityGroup[] {
  const groups = new Map<
    string,
    { scanner: string; rule: string; members: SecObserveObservation[] }
  >();
  for (const observation of observations) {
    const key = securityGroupKey(productName, observation.scanner, observation.rule);
    const group = groups.get(key);
    if (group) {
      group.members.push(observation);
    } else {
      groups.set(key, {
        scanner: observation.scanner,
        rule: observation.rule,
        members: [observation],
      });
    }
  }
  return [...groups]
    .map(([key, { scanner, rule, members }]) => {
      const sorted = members.toSorted(
        (left, right) => left.location.localeCompare(right.location) || left.id - right.id,
      );
      return {
        key,
        scanner,
        rule,
        severity: worstSeverity(sorted.map((entry) => entry.severity)),
        observations: sorted,
        locationsDigest: digest(sorted.map((entry) => entry.location).join("\n"), 16),
      };
    })
    .toSorted(
      (left, right) =>
        SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity] ||
        left.rule.localeCompare(right.rule) ||
        left.scanner.localeCompare(right.scanner),
    );
}
