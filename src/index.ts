#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GoogleAuth } from "google-auth-library";
import { parseIndexingBatchResponse } from "./indexing-batch.js";
import { getServiceAccountToken, withTimeout } from "./auth.js";

// ── Config ──

const WEBMASTERS_BASE = "https://www.googleapis.com/webmasters/v3";
const INSPECTION_BASE = "https://searchconsole.googleapis.com/v1";
const INDEXING_BASE = "https://indexing.googleapis.com/v3";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SERVER_VERSION = "1.3.6";
const HTTP_TIMEOUT_MS = 30_000;

const SCOPES = [
  "https://www.googleapis.com/auth/webmasters",
  "https://www.googleapis.com/auth/indexing",
];

export interface TokenClientLike {
  getAccessToken(): Promise<{ token?: string | null } | null | undefined>;
}

export interface GoogleAuthLike {
  getClient(): Promise<TokenClientLike>;
}

export interface GscServerOptions {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  createGoogleAuth?: (
    options: ConstructorParameters<typeof GoogleAuth>[0],
  ) => GoogleAuthLike;
  httpTimeoutMs?: number;
}

// ── Helpers ──

function encodeSiteUrl(siteUrl: string): string {
  return encodeURIComponent(siteUrl);
}

function toolResult(result: { ok: boolean; body: string }) {
  return {
    content: [{ type: "text" as const, text: result.body }],
    isError: !result.ok,
  };
}

function errorResult(e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    isError: true,
  };
}

export function assertIndexingEligibility(
  contentType: "JobPosting" | "BroadcastEvent",
): void {
  if (contentType !== "JobPosting" && contentType !== "BroadcastEvent") {
    throw new Error(
      "Google Indexing API supports only JobPosting pages and livestream pages with BroadcastEvent embedded in VideoObject.",
    );
  }
}

export function assertHttpUrl(rawUrl: string): void {
  const protocol = new URL(rawUrl).protocol;
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error("Indexing API URL must use http:// or https://");
  }
}

export function parseSitemapResourceSiteUrl(
  rawSiteUrl: string | string[],
): string {
  if (Array.isArray(rawSiteUrl)) {
    throw new Error("The sitemap resource expects exactly one siteUrl");
  }
  return decodeURIComponent(rawSiteUrl);
}

const nonEmptyString = z.string().min(1);

const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date");

const dimensionEnum = z.enum([
  "country",
  "device",
  "page",
  "query",
  "searchAppearance",
  "date",
  "hour",
]);

const filterOperatorEnum = z.enum([
  "contains",
  "equals",
  "notContains",
  "notEquals",
  "includingRegex",
  "excludingRegex",
]);

const searchTypeEnum = z.enum([
  "web",
  "image",
  "video",
  "news",
  "discover",
  "googleNews",
]);

const dataStateEnum = z.enum(["all", "final", "hourly_all"]);

const dimensionFilterGroupSchema = z.object({
  groupType: z
    .enum(["and"])
    .optional()
    .describe("How filters are combined (only 'and' is supported)"),
  filters: z.array(
    z.object({
      dimension: dimensionEnum.describe("The dimension to filter on"),
      operator: filterOperatorEnum
        .optional()
        .describe("Filter operator (default: 'equals')"),
      expression: nonEmptyString.describe("The value to filter by"),
    }),
  ),
});

const eligibleIndexingContentTypeEnum = z.enum([
  "JobPosting",
  "BroadcastEvent",
]);

const siteUrlGetSchema = {
  siteUrl: nonEmptyString.describe(
    "The site URL (e.g. 'https://example.com/' or 'sc-domain:example.com')",
  ),
};

const siteUrlAddSchema = {
  siteUrl: nonEmptyString.describe(
    "The site URL to add (e.g. 'https://example.com/' or 'sc-domain:example.com')",
  ),
};

const siteUrlDeleteSchema = {
  siteUrl: nonEmptyString.describe("The site URL to remove"),
};

const sitemapsListSchema = {
  siteUrl: nonEmptyString.describe("The site URL"),
  sitemapIndex: nonEmptyString
    .optional()
    .describe(
      "Optional: URL of a sitemap index to list only sitemaps in that index",
    ),
};

const sitemapsGetSchema = {
  siteUrl: nonEmptyString.describe("The site URL"),
  feedpath: nonEmptyString.describe(
    "The URL of the sitemap (e.g. 'https://example.com/sitemap.xml')",
  ),
};

const sitemapsSubmitSchema = {
  siteUrl: nonEmptyString.describe("The site URL"),
  feedpath: nonEmptyString.describe(
    "The URL of the sitemap to submit (e.g. 'https://example.com/sitemap.xml')",
  ),
};

const sitemapsDeleteSchema = {
  siteUrl: nonEmptyString.describe("The site URL"),
  feedpath: nonEmptyString.describe("The URL of the sitemap to delete"),
};

const searchAnalyticsQuerySchema = {
  siteUrl: nonEmptyString.describe("The site URL"),
  startDate: isoDateSchema.describe("Start date in YYYY-MM-DD format"),
  endDate: isoDateSchema.describe("End date in YYYY-MM-DD format"),
  dimensions: z
    .array(dimensionEnum)
    .optional()
    .describe(
      "Dimensions to group by: country, device, page, query, searchAppearance, date, hour (hour requires dataState='hourly_all')",
    ),
  type: searchTypeEnum
    .optional()
    .describe(
      "Search type filter: web, image, video, news, discover, googleNews (default: web)",
    ),
  dimensionFilterGroups: z
    .array(dimensionFilterGroupSchema)
    .optional()
    .describe("Filter groups to apply to the query"),
  aggregationType: z
    .enum(["auto", "byPage", "byProperty", "byNewsShowcasePanel"])
    .optional()
    .describe("How data is aggregated (default: auto)"),
  rowLimit: z
    .number()
    .min(1)
    .max(25000)
    .optional()
    .describe("Maximum number of rows to return (1-25000, default: 1000)"),
  startRow: z
    .number()
    .min(0)
    .optional()
    .describe("Zero-based row offset for pagination"),
  dataState: dataStateEnum
    .optional()
    .describe(
      "'all' includes fresh (possibly incomplete) data, 'final' only finalized data, 'hourly_all' required when using 'hour' dimension",
    ),
};

const urlInspectionSchema = {
  inspectionUrl: nonEmptyString.describe(
    "The fully-qualified URL to inspect (must be under the site)",
  ),
  siteUrl: nonEmptyString.describe(
    "The site URL (property) the inspected URL belongs to",
  ),
  languageCode: nonEmptyString
    .optional()
    .describe(
      "Optional BCP-47 language code for localized results (e.g. 'en-US', 'ko')",
    ),
};

const indexingPublishSchema = {
  url: z.string().url().describe("The fully-qualified URL to notify about"),
  contentType: eligibleIndexingContentTypeEnum.describe(
    "Eligible structured-data type on the page: JobPosting, or BroadcastEvent embedded in VideoObject",
  ),
  type: z
    .enum(["URL_UPDATED", "URL_DELETED"])
    .describe("Notification type: URL_UPDATED or URL_DELETED"),
};

const indexingGetMetadataSchema = {
  url: z
    .string()
    .url()
    .describe("The fully-qualified URL to check notification status for"),
  contentType: eligibleIndexingContentTypeEnum.describe(
    "Eligible structured-data type on the page: JobPosting, or BroadcastEvent embedded in VideoObject",
  ),
};

const indexingBatchPublishSchema = {
  notifications: z
    .array(
      z.object({
        url: z.string().url().describe("The fully-qualified URL"),
        contentType: eligibleIndexingContentTypeEnum.describe(
          "Eligible page type: JobPosting, or BroadcastEvent embedded in VideoObject",
        ),
        type: z
          .enum(["URL_UPDATED", "URL_DELETED"])
          .describe("Notification type: URL_UPDATED or URL_DELETED"),
      }),
    )
    .min(1)
    .max(100)
    .describe(
      "Array of eligible URL notifications (1-100 items). Each item has url, contentType, and type.",
    ),
};

// ── MCP Server ──

export function createServer(options: GscServerOptions = {}): McpServer {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch ?? fetch;
  const createGoogleAuth =
    options.createGoogleAuth ?? ((authOpts) => new GoogleAuth(authOpts));
  const httpTimeoutMs = options.httpTimeoutMs ?? HTTP_TIMEOUT_MS;

  let cachedOAuthToken: { access_token: string; expires_at: number } | null =
    null;
  let inflightOAuthRefresh: Promise<string> | null = null;
  let googleAuth: GoogleAuthLike | null = null;

  async function getAccessToken(): Promise<string> {
    // Service Account auth (preferred if key path is set)
    const serviceAccountKeyPath = env.GSC_SERVICE_ACCOUNT_KEY_PATH;
    if (serviceAccountKeyPath) {
      if (!googleAuth) {
        googleAuth = createGoogleAuth({
          keyFile: serviceAccountKeyPath,
          scopes: SCOPES,
          clientOptions: {
            transporterOptions: { timeout: httpTimeoutMs },
          },
        });
      }
      try {
        const client = await withTimeout(
          googleAuth.getClient(),
          "Service account client initialization",
          httpTimeoutMs,
        );
        return await getServiceAccountToken(client, {
          timeoutMs: httpTimeoutMs,
        });
      } catch (err) {
        googleAuth = null;
        throw err;
      }
    }

    // OAuth2 refresh token auth
    const clientId = env.GSC_CLIENT_ID;
    const clientSecret = env.GSC_CLIENT_SECRET;
    const refreshToken = env.GSC_REFRESH_TOKEN;
    if (!clientId || !clientSecret || !refreshToken) {
      throw new Error(
        "Missing credentials. Set GSC_SERVICE_ACCOUNT_KEY_PATH for service account auth, " +
          "or GSC_CLIENT_ID + GSC_CLIENT_SECRET + GSC_REFRESH_TOKEN for OAuth2.",
      );
    }

    if (cachedOAuthToken && Date.now() < cachedOAuthToken.expires_at - 60_000) {
      return cachedOAuthToken.access_token;
    }

    if (inflightOAuthRefresh) {
      return inflightOAuthRefresh;
    }

    inflightOAuthRefresh = (async () => {
      try {
        const body = new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
          grant_type: "refresh_token",
        });

        const res = await fetchImpl(TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body.toString(),
          signal: AbortSignal.timeout(httpTimeoutMs),
        });

        if (!res.ok) {
          const text = await res.text();
          throw new Error(`Token refresh failed (${res.status}): ${text}`);
        }

        const data = (await res.json()) as {
          access_token?: string;
          expires_in?: number;
        };
        if (!data.access_token) {
          throw new Error(
            "Token refresh response did not include an access_token",
          );
        }
        const expiresIn =
          typeof data.expires_in === "number" ? data.expires_in : 0;
        cachedOAuthToken = {
          access_token: data.access_token,
          expires_at: Date.now() + expiresIn * 1000,
        };

        return cachedOAuthToken.access_token;
      } finally {
        inflightOAuthRefresh = null;
      }
    })();

    return inflightOAuthRefresh;
  }

  async function apiCall(
    url: string,
    requestOptions: RequestInit,
  ): Promise<{ ok: boolean; status: number; body: string }> {
    const token = await getAccessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      ...((requestOptions.headers as Record<string, string>) || {}),
    };

    const res = await fetchImpl(url, {
      ...requestOptions,
      headers,
      signal: AbortSignal.timeout(httpTimeoutMs),
    });
    const body = await res.text();
    return { ok: res.ok, status: res.status, body };
  }

  async function resourceApiCall(url: string): Promise<string> {
    const result = await apiCall(url, { method: "GET" });
    if (!result.ok) {
      throw new Error(
        `Google API request failed (${result.status}): ${result.body}`,
      );
    }
    return result.body;
  }

  const server = new McpServer({
    name: "gsc-mcp",
    version: SERVER_VERSION,
  });

// ════════════════════════════════════════════
// SITES
// ════════════════════════════════════════════

// ── sites_list ──
server.tool(
  "sites_list",
  "List all sites (properties) you have access to in Google Search Console.",
  {},
  async () => {
    try {
      const result = await apiCall(`${WEBMASTERS_BASE}/sites`, {
        method: "GET",
      });
      return toolResult(result);
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ── sites_get ──
server.tool(
  "sites_get",
  "Retrieve information about a specific site (property) in Google Search Console.",
  siteUrlGetSchema,
  async ({ siteUrl }) => {
    try {
      const result = await apiCall(
        `${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}`,
        { method: "GET" },
      );
      return toolResult(result);
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ── sites_add ──
server.tool(
  "sites_add",
  "Add a site (property) to Google Search Console. Verification may still be required.",
  siteUrlAddSchema,
  async ({ siteUrl }) => {
    try {
      const result = await apiCall(
        `${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}`,
        { method: "PUT" },
      );
      return {
        content: [
          {
            type: "text" as const,
            text: result.ok
              ? `Site "${siteUrl}" added successfully.`
              : result.body,
          },
        ],
        isError: !result.ok,
      };
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ── sites_delete ──
server.tool(
  "sites_delete",
  "Remove a site (property) from Google Search Console.",
  siteUrlDeleteSchema,
  async ({ siteUrl }) => {
    try {
      const result = await apiCall(
        `${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}`,
        { method: "DELETE" },
      );
      return {
        content: [
          {
            type: "text" as const,
            text: result.ok
              ? `Site "${siteUrl}" removed successfully.`
              : result.body,
          },
        ],
        isError: !result.ok,
      };
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ════════════════════════════════════════════
// SITEMAPS
// ════════════════════════════════════════════

// ── sitemaps_list ──
server.tool(
  "sitemaps_list",
  "List all sitemaps submitted for a site in Google Search Console.",
  sitemapsListSchema,
  async ({ siteUrl, sitemapIndex }) => {
    try {
      let url = `${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}/sitemaps`;
      if (sitemapIndex) {
        url += `?sitemapIndex=${encodeURIComponent(sitemapIndex)}`;
      }
      const result = await apiCall(url, { method: "GET" });
      return toolResult(result);
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ── sitemaps_get ──
server.tool(
  "sitemaps_get",
  "Retrieve information about a specific sitemap.",
  sitemapsGetSchema,
  async ({ siteUrl, feedpath }) => {
    try {
      const result = await apiCall(
        `${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`,
        { method: "GET" },
      );
      return toolResult(result);
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ── sitemaps_submit ──
server.tool(
  "sitemaps_submit",
  "Submit a sitemap for a site to Google Search Console.",
  sitemapsSubmitSchema,
  async ({ siteUrl, feedpath }) => {
    try {
      const result = await apiCall(
        `${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`,
        { method: "PUT" },
      );
      return {
        content: [
          {
            type: "text" as const,
            text: result.ok
              ? `Sitemap "${feedpath}" submitted successfully.`
              : result.body,
          },
        ],
        isError: !result.ok,
      };
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ── sitemaps_delete ──
server.tool(
  "sitemaps_delete",
  "Delete a sitemap from Google Search Console.",
  sitemapsDeleteSchema,
  async ({ siteUrl, feedpath }) => {
    try {
      const result = await apiCall(
        `${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`,
        { method: "DELETE" },
      );
      return {
        content: [
          {
            type: "text" as const,
            text: result.ok
              ? `Sitemap "${feedpath}" deleted successfully.`
              : result.body,
          },
        ],
        isError: !result.ok,
      };
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ════════════════════════════════════════════
// SEARCH ANALYTICS
// ════════════════════════════════════════════

// ── search_analytics_query ──
server.tool(
  "search_analytics_query",
  "Query search traffic data from Google Search Console. Returns clicks, impressions, CTR, and position data with flexible filtering and grouping.",
  searchAnalyticsQuerySchema,
  async ({
    siteUrl,
    startDate,
    endDate,
    dimensions,
    type,
    dimensionFilterGroups,
    aggregationType,
    rowLimit,
    startRow,
    dataState,
  }) => {
    try {
      if (startDate > endDate) {
        throw new Error("startDate must be on or before endDate");
      }
      const body: Record<string, unknown> = { startDate, endDate };
      if (dimensions) body.dimensions = dimensions;
      if (type) body.type = type;
      if (dimensionFilterGroups)
        body.dimensionFilterGroups = dimensionFilterGroups;
      if (aggregationType) body.aggregationType = aggregationType;
      if (rowLimit !== undefined) body.rowLimit = rowLimit;
      if (startRow !== undefined) body.startRow = startRow;
      if (dataState) body.dataState = dataState;

      const result = await apiCall(
        `${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}/searchAnalytics/query`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      return toolResult(result);
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ════════════════════════════════════════════
// URL INSPECTION
// ════════════════════════════════════════════

// ── url_inspection_inspect ──
server.tool(
  "url_inspection_inspect",
  "Inspect a URL in Google's index. Returns the current URL Inspection API result, including indexing status, crawl info, rich results, and AMP status. The deprecated mobileUsabilityResult field may be absent.",
  urlInspectionSchema,
  async ({ inspectionUrl, siteUrl, languageCode }) => {
    try {
      const body: Record<string, string> = { inspectionUrl, siteUrl };
      if (languageCode) body.languageCode = languageCode;

      const result = await apiCall(
        `${INSPECTION_BASE}/urlInspection/index:inspect`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      return toolResult(result);
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ════════════════════════════════════════════
// INDEXING API
// ════════════════════════════════════════════

// ── indexing_publish ──
server.tool(
  "indexing_publish",
  "Notify Google about an eligible URL update or removal via the Indexing API. Google supports only JobPosting pages and livestream pages with BroadcastEvent embedded in VideoObject; this notification does not guarantee indexing.",
  indexingPublishSchema,
  async ({ url, contentType, type }) => {
    try {
      assertHttpUrl(url);
      assertIndexingEligibility(contentType);
      const result = await apiCall(
        `${INDEXING_BASE}/urlNotifications:publish`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, type }),
        },
      );
      return toolResult(result);
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ── indexing_get_metadata ──
server.tool(
  "indexing_get_metadata",
  "Get the latest Indexing API notification metadata for an eligible JobPosting or BroadcastEvent URL. This reports notification history, not whether Google indexed the URL.",
  indexingGetMetadataSchema,
  async ({ url, contentType }) => {
    try {
      assertHttpUrl(url);
      assertIndexingEligibility(contentType);
      const result = await apiCall(
        `${INDEXING_BASE}/urlNotifications/metadata?url=${encodeURIComponent(url)}`,
        { method: "GET" },
      );
      return toolResult(result);
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ── indexing_batch_publish ──
server.tool(
  "indexing_batch_publish",
  "Batch notify Google about up to 100 eligible JobPosting or BroadcastEvent URL updates/removals. Each embedded response is checked independently; a successful notification does not guarantee indexing.",
  indexingBatchPublishSchema,
  async ({ notifications }) => {
    try {
      notifications.forEach(({ url, contentType }) => {
        assertHttpUrl(url);
        assertIndexingEligibility(contentType);
      });
      const token = await getAccessToken();
      const boundary = `batch_gsc_mcp_${randomUUID()}`;

      const parts = notifications.map((n, i) => {
        const body = JSON.stringify({ url: n.url, type: n.type });
        return [
          `--${boundary}`,
          "Content-Type: application/http",
          "Content-Transfer-Encoding: binary",
          `Content-ID: <item-${i + 1}>`,
          "",
          "POST /v3/urlNotifications:publish HTTP/1.1",
          "Content-Type: application/json",
          "accept: application/json",
          `content-length: ${Buffer.byteLength(body)}`,
          "",
          body,
        ].join("\r\n");
      });

      const batchBody = parts.join("\r\n") + `\r\n--${boundary}--`;

      const res = await fetchImpl("https://indexing.googleapis.com/batch", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": `multipart/mixed; boundary=${boundary}`,
        },
        body: batchBody,
        signal: AbortSignal.timeout(httpTimeoutMs),
      });

      const responseText = await res.text();
      if (!res.ok) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Batch request failed (${res.status}):\n${responseText}`,
            },
          ],
          isError: true,
        };
      }

      const results = parseIndexingBatchResponse(
        responseText,
        res.headers.get("content-type") || "",
        notifications,
      );
      const failed = results.filter((result) => !result.ok).length;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                total: results.length,
                succeeded: results.length - failed,
                failed,
                results,
              },
              null,
              2,
            ),
          },
        ],
        isError: failed > 0,
      };
    } catch (e) {
      return errorResult(e);
    }
  },
);

// ════════════════════════════════════════════
// PROMPTS
// ════════════════════════════════════════════

server.prompt(
  "seo_audit",
  "Run an SEO audit for a site — checks indexing status, sitemap health, and recent search performance.",
  {
    siteUrl: z
      .string()
      .describe(
        "The site URL (e.g. 'https://example.com/' or 'sc-domain:example.com')",
      ),
  },
  ({ siteUrl }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: [
            `Perform a comprehensive SEO audit for ${siteUrl}. Follow these steps:`,
            "",
            "1. Use sites_get to check the site's verification status",
            "2. Use sitemaps_list to check submitted sitemaps",
            "3. Use search_analytics_query with dimensions=['date'] for the last 28 days to get traffic trends",
            "4. Use search_analytics_query with dimensions=['page'] and rowLimit=10 to find top pages",
            "5. Use search_analytics_query with dimensions=['query'] and rowLimit=10 to find top queries",
            "",
            "Summarize findings including:",
            "- Site verification status",
            "- Sitemap health (count, errors, last submitted)",
            "- Traffic overview (total clicks, impressions, avg CTR, avg position)",
            "- Traffic trend (up/down over 28 days)",
            "- Top performing pages and queries",
            "- Recommendations for improvement",
          ].join("\n"),
        },
      },
    ],
  }),
);

server.prompt(
  "index_url",
  "Notify Google about an eligible JobPosting or BroadcastEvent URL and inspect its current index status.",
  {
    url: z.string().describe("The fully-qualified URL to index"),
    siteUrl: z
      .string()
      .describe("The site URL this page belongs to"),
    contentType: eligibleIndexingContentTypeEnum.describe(
      "Eligible page type: JobPosting, or BroadcastEvent embedded in VideoObject",
    ),
  },
  ({ url, siteUrl, contentType }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: [
            `Notify Google about the eligible ${contentType} URL ${url} (site: ${siteUrl}). Follow these steps:`,
            "",
            "1. Use url_inspection_inspect to check the current index status",
            `2. Use indexing_publish with type URL_UPDATED and contentType ${contentType}`,
            `3. Use indexing_get_metadata with contentType ${contentType} to confirm the notification was received`,
            "",
            "Report current index status and notification confirmation separately. Explain that notification acceptance does not guarantee indexing.",
          ].join("\n"),
        },
      },
    ],
  }),
);

// ════════════════════════════════════════════
// RESOURCES
// ════════════════════════════════════════════

server.resource(
  "sites",
  "gsc://sites",
  {
    description:
      "List of all verified sites (properties) in Google Search Console",
    mimeType: "application/json",
  },
  async () => {
    const text = await resourceApiCall(`${WEBMASTERS_BASE}/sites`);
    return {
      contents: [
        {
          uri: "gsc://sites",
          mimeType: "application/json",
          text,
        },
      ],
    };
  },
);

server.resource(
  "sitemaps",
  new ResourceTemplate("gsc://sitemaps/{siteUrl}", { list: undefined }),
  {
    description: "List of all sitemaps for a specific site",
    mimeType: "application/json",
  },
  async (uri, variables) => {
    const siteUrl = parseSitemapResourceSiteUrl(variables.siteUrl);
    const text = await resourceApiCall(
      `${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}/sitemaps`,
    );
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text,
        },
      ],
    };
  },
);

  return server;
}

// ── Start ──

export function isCliEntrypoint(
  argv1: string | undefined = process.argv[1],
): boolean {
  if (!argv1) return false;
  try {
    return (
      realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

export async function runCli(
  connectFn: () => Promise<void> = async () => {
    const server = createServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
  },
): Promise<void> {
  try {
    await connectFn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Fatal: ${message}\n`);
    process.exit(1);
  }
}

if (isCliEntrypoint()) {
  void runCli();
}

// ── Smithery Sandbox ──

export function createSandboxServer() {
  const sandbox = new McpServer({
    name: "gsc-mcp",
    version: SERVER_VERSION,
  });

  // Re-register all tools with the same schemas (they will fail at runtime without real credentials, which is fine for scanning)

  sandbox.tool("sites_list", "List all sites (properties) you have access to in Google Search Console.", {}, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  sandbox.tool("sites_get", "Retrieve information about a specific site (property) in Google Search Console.", siteUrlGetSchema, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  sandbox.tool("sites_add", "Add a site (property) to Google Search Console. Verification may still be required.", siteUrlAddSchema, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  sandbox.tool("sites_delete", "Remove a site (property) from Google Search Console.", siteUrlDeleteSchema, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  sandbox.tool("sitemaps_list", "List all sitemaps submitted for a site in Google Search Console.", sitemapsListSchema, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  sandbox.tool("sitemaps_get", "Retrieve information about a specific sitemap.", sitemapsGetSchema, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  sandbox.tool("sitemaps_submit", "Submit a sitemap for a site to Google Search Console.", sitemapsSubmitSchema, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  sandbox.tool("sitemaps_delete", "Delete a sitemap from Google Search Console.", sitemapsDeleteSchema, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  sandbox.tool("search_analytics_query", "Query search traffic data from Google Search Console. Returns clicks, impressions, CTR, and position data with flexible filtering and grouping.", searchAnalyticsQuerySchema, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  sandbox.tool("url_inspection_inspect", "Inspect a URL in Google's index. The deprecated mobile usability field may be absent.", urlInspectionSchema, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  sandbox.tool("indexing_publish", "Notify Google about an eligible JobPosting or BroadcastEvent URL update or removal via the Indexing API.", indexingPublishSchema, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  sandbox.tool("indexing_get_metadata", "Get the latest indexing notification metadata for a URL.", indexingGetMetadataSchema, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  sandbox.tool("indexing_batch_publish", "Batch notify Google about eligible JobPosting or BroadcastEvent URL updates or removals via the Indexing API.", indexingBatchPublishSchema, async () => {
    return { content: [{ type: "text" as const, text: "sandbox" }] };
  });

  return sandbox;
}
