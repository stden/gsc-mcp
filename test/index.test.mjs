import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  assertHttpUrl,
  assertIndexingEligibility,
  createSandboxServer,
  createServer,
  isCliEntrypoint,
  parseSitemapResourceSiteUrl,
  runCli,
} from "../dist/index.js";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const WEBMASTERS_BASE = "https://www.googleapis.com/webmasters/v3";
const INSPECTION_BASE = "https://searchconsole.googleapis.com/v1";
const INDEXING_BASE = "https://indexing.googleapis.com/v3";
const BATCH_URL = "https://indexing.googleapis.com/batch";

const ALL_TOOL_CALLS = [
  { name: "sites_list", arguments: {} },
  { name: "sites_get", arguments: { siteUrl: "sc-domain:example.com" } },
  { name: "sites_add", arguments: { siteUrl: "https://example.com/" } },
  { name: "sites_delete", arguments: { siteUrl: "https://example.com/" } },
  { name: "sitemaps_list", arguments: { siteUrl: "https://example.com/" } },
  {
    name: "sitemaps_get",
    arguments: {
      siteUrl: "https://example.com/",
      feedpath: "https://example.com/sitemap.xml",
    },
  },
  {
    name: "sitemaps_submit",
    arguments: {
      siteUrl: "https://example.com/",
      feedpath: "https://example.com/sitemap.xml",
    },
  },
  {
    name: "sitemaps_delete",
    arguments: {
      siteUrl: "https://example.com/",
      feedpath: "https://example.com/sitemap.xml",
    },
  },
  {
    name: "search_analytics_query",
    arguments: {
      siteUrl: "https://example.com/",
      startDate: "2026-12-01",
      endDate: "2026-12-30",
    },
  },
  {
    name: "url_inspection_inspect",
    arguments: {
      inspectionUrl: "https://example.com/page",
      siteUrl: "https://example.com/",
    },
  },
  {
    name: "indexing_publish",
    arguments: {
      url: "https://example.com/jobs/1",
      contentType: "JobPosting",
      type: "URL_UPDATED",
    },
  },
  {
    name: "indexing_get_metadata",
    arguments: {
      url: "https://example.com/live/1",
      contentType: "BroadcastEvent",
    },
  },
  {
    name: "indexing_batch_publish",
    arguments: {
      notifications: [
        {
          url: "https://example.com/jobs/1",
          contentType: "JobPosting",
          type: "URL_UPDATED",
        },
      ],
    },
  },
];

async function withClient(server, fn) {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "gsc-mcp-unit-test", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    return await fn(client);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function buildBatchMultipartResponse(boundary, items) {
  const parts = items.map((item, idx) =>
    [
      `--${boundary}`,
      "Content-Type: application/http",
      `Content-ID: <response-item-${idx + 1}>`,
      "",
      `HTTP/1.1 ${item.status} ${item.statusText}`,
      "Content-Type: application/json",
      "",
      JSON.stringify(item.body),
    ].join("\r\n"),
  );
  return `${parts.join("\r\n")}\r\n--${boundary}--\r\n`;
}

function createOAuthFetch(handler) {
  let tokenCount = 0;
  return {
    get tokenCount() {
      return tokenCount;
    },
    fetch: async (url, init = {}) => {
      if (url === TOKEN_URL) {
        tokenCount += 1;
        return jsonResponse({
          access_token: `oauth-token-${tokenCount}`,
          expires_in: 3600,
        });
      }
      return handler(url, init);
    },
  };
}

test("service account auth initializes GoogleAuth once and covers default options", async () => {
  const defaultServer = createServer({
    env: { GSC_SERVICE_ACCOUNT_KEY_PATH: "/nonexistent/sa-key.json" },
  });
  await withClient(defaultServer, async (client) => {
    const res = await client.callTool({ name: "sites_list", arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /^Error: /);
  });

  let createCalls = 0;
  let clientCalls = 0;
  const seenAuthHeaders = [];
  const server = createServer({
    env: { GSC_SERVICE_ACCOUNT_KEY_PATH: "/fake/sa-key.json" },
    httpTimeoutMs: 5000,
    createGoogleAuth: (authOpts) => {
      createCalls += 1;
      assert.equal(authOpts.keyFile, "/fake/sa-key.json");
      return {
        async getClient() {
          clientCalls += 1;
          return {
            async getAccessToken() {
              return { token: "sa-token" };
            },
          };
        },
      };
    },
    fetch: async (url, init) => {
      assert.equal(url, `${WEBMASTERS_BASE}/sites`);
      seenAuthHeaders.push(init.headers.Authorization);
      return jsonResponse({ siteEntry: [] });
    },
  });

  await withClient(server, async (client) => {
    const first = await client.callTool({ name: "sites_list", arguments: {} });
    const second = await client.callTool({ name: "sites_list", arguments: {} });
    assert.equal(first.isError, false);
    assert.equal(second.isError, false);
  });

  assert.equal(createCalls, 1);
  assert.equal(clientCalls, 2);
  assert.deepEqual(seenAuthHeaders, ["Bearer sa-token", "Bearer sa-token"]);

  let recoveryCreates = 0;
  const recoveringSaServer = createServer({
    env: { GSC_SERVICE_ACCOUNT_KEY_PATH: "/fake/sa-key.json" },
    createGoogleAuth: () => {
      recoveryCreates += 1;
      const attempt = recoveryCreates;
      return {
        async getClient() {
          if (attempt === 1) throw new Error("key mount pending");
          return {
            async getAccessToken() {
              return { token: "sa-recovered" };
            },
          };
        },
      };
    },
    fetch: async () => jsonResponse({ siteEntry: [] }),
  });

  await withClient(recoveringSaServer, async (client) => {
    const failed = await client.callTool({ name: "sites_list", arguments: {} });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /key mount pending/);

    const recovered = await client.callTool({ name: "sites_list", arguments: {} });
    assert.equal(recovered.isError, false);
  });
  assert.equal(recoveryCreates, 2);
});

test("OAuth2 handles missing credentials, token caching, expiry refresh, token errors, and non-Error throws", async () => {
  for (const env of [
    {},
    { GSC_CLIENT_ID: "id" },
    { GSC_CLIENT_ID: "id", GSC_CLIENT_SECRET: "secret" },
    { GSC_CLIENT_SECRET: "secret", GSC_REFRESH_TOKEN: "refresh" },
    { GSC_CLIENT_ID: "id", GSC_REFRESH_TOKEN: "refresh" },
  ]) {
    const server = createServer({ env });
    await withClient(server, async (client) => {
      const res = await client.callTool({ name: "sites_list", arguments: {} });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /Missing credentials/);
    });
  }

  // Fresh token cache hit
  const cachedFetch = createOAuthFetch(async () => jsonResponse({ ok: true }));
  const cachedServer = createServer({
    env: {
      GSC_CLIENT_ID: "id",
      GSC_CLIENT_SECRET: "secret",
      GSC_REFRESH_TOKEN: "refresh",
    },
    fetch: cachedFetch.fetch,
  });
  await withClient(cachedServer, async (client) => {
    await client.callTool({ name: "sites_list", arguments: {} });
    await client.callTool({ name: "sites_list", arguments: {} });
  });
  assert.equal(cachedFetch.tokenCount, 1);

  // Expiring token triggers refresh
  let expiringTokenCalls = 0;
  const apiAuthHeaders = [];
  const expiringServer = createServer({
    env: {
      GSC_CLIENT_ID: "id",
      GSC_CLIENT_SECRET: "secret",
      GSC_REFRESH_TOKEN: "refresh",
    },
    fetch: async (url, init) => {
      if (url === TOKEN_URL) {
        expiringTokenCalls += 1;
        return jsonResponse({
          access_token: `oauth-${expiringTokenCalls}`,
          expires_in: expiringTokenCalls === 1 ? 30 : 3600,
        });
      }
      apiAuthHeaders.push(init.headers.Authorization);
      return jsonResponse({ siteEntry: [] });
    },
  });
  await withClient(expiringServer, async (client) => {
    await client.callTool({ name: "sites_list", arguments: {} });
    await client.callTool({ name: "sites_list", arguments: {} });
  });
  assert.equal(expiringTokenCalls, 2);
  assert.deepEqual(apiAuthHeaders, ["Bearer oauth-1", "Bearer oauth-2"]);

  // Token refresh HTTP error
  const failedTokenServer = createServer({
    env: {
      GSC_CLIENT_ID: "id",
      GSC_CLIENT_SECRET: "secret",
      GSC_REFRESH_TOKEN: "refresh",
    },
    fetch: async () => new Response("invalid_grant", { status: 401 }),
  });
  await withClient(failedTokenServer, async (client) => {
    const res = await client.callTool({ name: "sites_list", arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Token refresh failed \(401\): invalid_grant/);
  });

  // Non-Error rejection in errorResult
  const stringRejectServer = createServer({
    env: {
      GSC_CLIENT_ID: "id",
      GSC_CLIENT_SECRET: "secret",
      GSC_REFRESH_TOKEN: "refresh",
    },
    fetch: async (url) => {
      if (url === TOKEN_URL) {
        return jsonResponse({ access_token: "ok", expires_in: 3600 });
      }
      throw "socket hangup string";
    },
  });
  await withClient(stringRejectServer, async (client) => {
    const res = await client.callTool({ name: "sites_list", arguments: {} });
    assert.equal(res.isError, true);
    assert.equal(res.content[0].text, "Error: socket hangup string");
  });

  // Concurrent OAuth2 refresh deduplication
  let concurrentTokenCalls = 0;
  const concurrentServer = createServer({
    env: {
      GSC_CLIENT_ID: "id",
      GSC_CLIENT_SECRET: "secret",
      GSC_REFRESH_TOKEN: "refresh",
    },
    fetch: async (url) => {
      if (url === TOKEN_URL) {
        concurrentTokenCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return jsonResponse({ access_token: "shared-token", expires_in: 3600 });
      }
      return jsonResponse({ siteEntry: [] });
    },
  });
  await withClient(concurrentServer, async (client) => {
    const [r1, r2] = await Promise.all([
      client.callTool({ name: "sites_list", arguments: {} }),
      client.callTool({ name: "sites_list", arguments: {} }),
    ]);
    assert.equal(r1.isError, false);
    assert.equal(r2.isError, false);
  });
  assert.equal(concurrentTokenCalls, 1);

  // Token payload missing access_token
  const missingTokenServer = createServer({
    env: {
      GSC_CLIENT_ID: "id",
      GSC_CLIENT_SECRET: "secret",
      GSC_REFRESH_TOKEN: "refresh",
    },
    fetch: async () => jsonResponse({}),
  });
  await withClient(missingTokenServer, async (client) => {
    const res = await client.callTool({ name: "sites_list", arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /did not include an access_token/);
  });

  // Token payload without expires_in defaults expiresIn to 0 and refreshes next call
  let noExpTokenCalls = 0;
  const noExpServer = createServer({
    env: {
      GSC_CLIENT_ID: "id",
      GSC_CLIENT_SECRET: "secret",
      GSC_REFRESH_TOKEN: "refresh",
    },
    fetch: async (url) => {
      if (url === TOKEN_URL) {
        noExpTokenCalls += 1;
        return jsonResponse(
          noExpTokenCalls === 1
            ? { access_token: "no-exp" }
            : { access_token: "with-exp", expires_in: 3600 },
        );
      }
      return jsonResponse({ siteEntry: [] });
    },
  });
  await withClient(noExpServer, async (client) => {
    const first = await client.callTool({ name: "sites_list", arguments: {} });
    const second = await client.callTool({ name: "sites_list", arguments: {} });
    assert.equal(first.isError, false);
    assert.equal(second.isError, false);
  });
  assert.equal(noExpTokenCalls, 2);
});

test("all 13 tools catch and surface credential or runtime errors", async () => {
  const server = createServer({ env: {} });
  await withClient(server, async (client) => {
    for (const toolCall of ALL_TOOL_CALLS) {
      const res = await client.callTool(toolCall);
      assert.equal(res.isError, true, `${toolCall.name} should report error`);
      assert.match(res.content[0].text, /Missing credentials/);
    }
  });
});

test("sites, sitemaps, search analytics, and url inspection tools handle success, errors, and optional parameters", async () => {
  const requests = [];
  let failNext = false;

  const oauth = createOAuthFetch(async (url, init) => {
    requests.push({
      url,
      method: init.method,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (failNext) {
      failNext = false;
      return new Response("upstream error", { status: 403 });
    }
    if (url.startsWith(`${WEBMASTERS_BASE}/sites/`) && (init.method === "PUT" || init.method === "DELETE")) {
      return new Response(null, { status: 204 });
    }
    return jsonResponse({ ok: true, url });
  });

  const server = createServer({
    env: {
      GSC_CLIENT_ID: "id",
      GSC_CLIENT_SECRET: "secret",
      GSC_REFRESH_TOKEN: "refresh",
    },
    fetch: oauth.fetch,
  });

  await withClient(server, async (client) => {
    // sites_list: 200 and 403
    const listOk = await client.callTool({ name: "sites_list", arguments: {} });
    assert.equal(listOk.isError, false);
    failNext = true;
    const listErr = await client.callTool({ name: "sites_list", arguments: {} });
    assert.equal(listErr.isError, true);
    assert.equal(listErr.content[0].text, "upstream error");

    // sites_get
    const siteGet = await client.callTool({
      name: "sites_get",
      arguments: { siteUrl: "sc-domain:example.com" },
    });
    assert.equal(siteGet.isError, false);
    assert.match(requests.at(-1).url, /sc-domain%3Aexample\.com$/);

    // sites_add: 204 and 403
    const addOk = await client.callTool({
      name: "sites_add",
      arguments: { siteUrl: "https://example.com/" },
    });
    assert.equal(addOk.isError, false);
    assert.equal(requests.at(-1).method, "PUT");
    assert.equal(addOk.content[0].text, 'Site "https://example.com/" added successfully.');
    failNext = true;
    const addErr = await client.callTool({
      name: "sites_add",
      arguments: { siteUrl: "https://example.com/" },
    });
    assert.equal(addErr.isError, true);
    assert.equal(addErr.content[0].text, "upstream error");

    // sites_delete: 204 and 403
    const delOk = await client.callTool({
      name: "sites_delete",
      arguments: { siteUrl: "https://example.com/" },
    });
    assert.equal(delOk.isError, false);
    assert.equal(requests.at(-1).method, "DELETE");
    assert.equal(delOk.content[0].text, 'Site "https://example.com/" removed successfully.');
    failNext = true;
    const delErr = await client.callTool({
      name: "sites_delete",
      arguments: { siteUrl: "https://example.com/" },
    });
    assert.equal(delErr.isError, true);
    assert.equal(delErr.content[0].text, "upstream error");

    // sitemaps_list without and with sitemapIndex
    await client.callTool({
      name: "sitemaps_list",
      arguments: { siteUrl: "https://example.com/" },
    });
    assert.equal(
      requests.at(-1).url,
      `${WEBMASTERS_BASE}/sites/https%3A%2F%2Fexample.com%2F/sitemaps`,
    );

    await client.callTool({
      name: "sitemaps_list",
      arguments: {
        siteUrl: "https://example.com/",
        sitemapIndex: "https://example.com/sitemap_index.xml",
      },
    });
    assert.equal(
      requests.at(-1).url,
      `${WEBMASTERS_BASE}/sites/https%3A%2F%2Fexample.com%2F/sitemaps?sitemapIndex=https%3A%2F%2Fexample.com%2Fsitemap_index.xml`,
    );

    // sitemaps_get
    const smGet = await client.callTool({
      name: "sitemaps_get",
      arguments: {
        siteUrl: "https://example.com/",
        feedpath: "https://example.com/sitemap.xml",
      },
    });
    assert.equal(smGet.isError, false);
    assert.equal(
      requests.at(-1).url,
      `${WEBMASTERS_BASE}/sites/https%3A%2F%2Fexample.com%2F/sitemaps/https%3A%2F%2Fexample.com%2Fsitemap.xml`,
    );

    // sitemaps_submit: 204 and 403
    const smSubmitOk = await client.callTool({
      name: "sitemaps_submit",
      arguments: {
        siteUrl: "https://example.com/",
        feedpath: "https://example.com/sitemap.xml",
      },
    });
    assert.equal(smSubmitOk.isError, false);
    assert.equal(requests.at(-1).method, "PUT");
    assert.equal(
      smSubmitOk.content[0].text,
      'Sitemap "https://example.com/sitemap.xml" submitted successfully.',
    );
    failNext = true;
    const smSubmitErr = await client.callTool({
      name: "sitemaps_submit",
      arguments: {
        siteUrl: "https://example.com/",
        feedpath: "https://example.com/sitemap.xml",
      },
    });
    assert.equal(smSubmitErr.isError, true);
    assert.equal(smSubmitErr.content[0].text, "upstream error");

    // sitemaps_delete: 204 and 403
    const smDelOk = await client.callTool({
      name: "sitemaps_delete",
      arguments: {
        siteUrl: "https://example.com/",
        feedpath: "https://example.com/sitemap.xml",
      },
    });
    assert.equal(smDelOk.isError, false);
    assert.equal(requests.at(-1).method, "DELETE");
    assert.equal(
      smDelOk.content[0].text,
      'Sitemap "https://example.com/sitemap.xml" deleted successfully.',
    );
    failNext = true;
    const smDelErr = await client.callTool({
      name: "sitemaps_delete",
      arguments: {
        siteUrl: "https://example.com/",
        feedpath: "https://example.com/sitemap.xml",
      },
    });
    assert.equal(smDelErr.isError, true);
    assert.equal(smDelErr.content[0].text, "upstream error");

    // search_analytics_query: minimal and full options
    await client.callTool({
      name: "search_analytics_query",
      arguments: {
        siteUrl: "sc-domain:example.com",
        startDate: "2026-12-01",
        endDate: "2026-12-30",
      },
    });
    assert.deepEqual(requests.at(-1).body, {
      startDate: "2026-12-01",
      endDate: "2026-12-30",
    });

    await client.callTool({
      name: "search_analytics_query",
      arguments: {
        siteUrl: "sc-domain:example.com",
        startDate: "2026-12-01",
        endDate: "2026-12-30",
        dimensions: ["query", "page"],
        type: "web",
        dimensionFilterGroups: [
          {
            groupType: "and",
            filters: [
              { dimension: "country", operator: "equals", expression: "est" },
            ],
          },
        ],
        aggregationType: "byPage",
        rowLimit: 50,
        startRow: 0,
        dataState: "all",
      },
    });
    assert.deepEqual(requests.at(-1).body, {
      startDate: "2026-12-01",
      endDate: "2026-12-30",
      dimensions: ["query", "page"],
      type: "web",
      dimensionFilterGroups: [
        {
          groupType: "and",
          filters: [
            { dimension: "country", operator: "equals", expression: "est" },
          ],
        },
      ],
      aggregationType: "byPage",
      rowLimit: 50,
      startRow: 0,
      dataState: "all",
    });

    // url_inspection_inspect: without and with languageCode
    await client.callTool({
      name: "url_inspection_inspect",
      arguments: {
        inspectionUrl: "https://example.com/",
        siteUrl: "sc-domain:example.com",
      },
    });
    assert.equal(requests.at(-1).url, `${INSPECTION_BASE}/urlInspection/index:inspect`);
    assert.deepEqual(requests.at(-1).body, {
      inspectionUrl: "https://example.com/",
      siteUrl: "sc-domain:example.com",
    });

    await client.callTool({
      name: "url_inspection_inspect",
      arguments: {
        inspectionUrl: "https://example.com/",
        siteUrl: "sc-domain:example.com",
        languageCode: "en-US",
      },
    });
    assert.deepEqual(requests.at(-1).body, {
      inspectionUrl: "https://example.com/",
      siteUrl: "sc-domain:example.com",
      languageCode: "en-US",
    });

    const invertedDates = await client.callTool({
      name: "search_analytics_query",
      arguments: {
        siteUrl: "sc-domain:example.com",
        startDate: "2026-12-30",
        endDate: "2026-12-01",
      },
    });
    assert.equal(invertedDates.isError, true);
    assert.match(
      invertedDates.content[0].text,
      /startDate must be on or before endDate/,
    );
  });
});

test("indexing tools handle single publish, metadata, and all batch publish outcomes", async () => {
  let batchMode = "ok";
  const requests = [];
  const oauth = createOAuthFetch(async (url, init) => {
    requests.push({
      url,
      method: init.method,
      body:
        url === `${INDEXING_BASE}/urlNotifications:publish` && init.body
          ? JSON.parse(String(init.body))
          : undefined,
    });
    if (url === `${INDEXING_BASE}/urlNotifications:publish`) {
      return jsonResponse({ urlNotificationMetadata: { url: "https://example.com/jobs/1" } });
    }
    if (url.startsWith(`${INDEXING_BASE}/urlNotifications/metadata`)) {
      return jsonResponse({ url: "https://example.com/live/1" });
    }
    assert.equal(url, BATCH_URL);
    if (batchMode === "http-error") {
      return new Response("Batch error", { status: 500 });
    }
    if (batchMode === "missing-content-type") {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => "",
      };
    }
    const boundary = "batch_resp";
    const items =
      batchMode === "partial"
        ? [
            { status: 200, statusText: "OK", body: { ok: true } },
            { status: 403, statusText: "Forbidden", body: { error: "denied" } },
          ]
        : [
            { status: 200, statusText: "OK", body: { ok: true } },
            { status: 200, statusText: "OK", body: { ok: true } },
          ];
    return new Response(buildBatchMultipartResponse(boundary, items), {
      status: 200,
      headers: { "Content-Type": `multipart/mixed; boundary=${boundary}` },
    });
  });

  const server = createServer({
    env: {
      GSC_CLIENT_ID: "id",
      GSC_CLIENT_SECRET: "secret",
      GSC_REFRESH_TOKEN: "refresh",
    },
    fetch: oauth.fetch,
  });

  const twoNotifications = [
    {
      url: "https://example.com/jobs/1",
      contentType: "JobPosting",
      type: "URL_UPDATED",
    },
    {
      url: "https://example.com/live/1",
      contentType: "BroadcastEvent",
      type: "URL_DELETED",
    },
  ];

  await withClient(server, async (client) => {
    const pub = await client.callTool({
      name: "indexing_publish",
      arguments: twoNotifications[0],
    });
    assert.equal(pub.isError, false);
    assert.equal(requests.at(-1).method, "POST");
    assert.deepEqual(requests.at(-1).body, {
      url: "https://example.com/jobs/1",
      type: "URL_UPDATED",
    });

    const pubHttp = await client.callTool({
      name: "indexing_publish",
      arguments: {
        url: "http://example.com/jobs/1",
        contentType: "JobPosting",
        type: "URL_UPDATED",
      },
    });
    assert.equal(pubHttp.isError, false);

    const pubFtp = await client.callTool({
      name: "indexing_publish",
      arguments: {
        url: "ftp://example.com/jobs/1",
        contentType: "JobPosting",
        type: "URL_UPDATED",
      },
    });
    assert.equal(pubFtp.isError, true);
    assert.match(pubFtp.content[0].text, /must use http:\/\/ or https:\/\//);

    const meta = await client.callTool({
      name: "indexing_get_metadata",
      arguments: {
        url: "https://example.com/live/1",
        contentType: "BroadcastEvent",
      },
    });
    assert.equal(meta.isError, false);
    assert.equal(requests.at(-1).method, "GET");
    assert.equal(
      requests.at(-1).url,
      `${INDEXING_BASE}/urlNotifications/metadata?url=https%3A%2F%2Fexample.com%2Flive%2F1`,
    );

    batchMode = "ok";
    const batchOk = await client.callTool({
      name: "indexing_batch_publish",
      arguments: { notifications: twoNotifications },
    });
    assert.equal(batchOk.isError, false);
    const parsedOk = JSON.parse(batchOk.content[0].text);
    assert.equal(parsedOk.succeeded, 2);
    assert.equal(parsedOk.failed, 0);

    batchMode = "partial";
    const batchPartial = await client.callTool({
      name: "indexing_batch_publish",
      arguments: { notifications: twoNotifications },
    });
    assert.equal(batchPartial.isError, true);
    const parsedPartial = JSON.parse(batchPartial.content[0].text);
    assert.equal(parsedPartial.succeeded, 1);
    assert.equal(parsedPartial.failed, 1);

    batchMode = "http-error";
    const batchHttpErr = await client.callTool({
      name: "indexing_batch_publish",
      arguments: { notifications: twoNotifications },
    });
    assert.equal(batchHttpErr.isError, true);
    assert.equal(
      batchHttpErr.content[0].text,
      "Batch request failed (500):\nBatch error",
    );

    batchMode = "missing-content-type";
    const batchMissingCt = await client.callTool({
      name: "indexing_batch_publish",
      arguments: { notifications: twoNotifications },
    });
    assert.equal(batchMissingCt.isError, true);
    assert.match(batchMissingCt.content[0].text, /multipart boundary/);
  });
});

test("prompts and resources return expected payloads", async () => {
  const oauth = createOAuthFetch(async (url) => jsonResponse({ requested: url }));
  const server = createServer({
    env: {
      GSC_CLIENT_ID: "id",
      GSC_CLIENT_SECRET: "secret",
      GSC_REFRESH_TOKEN: "refresh",
    },
    fetch: oauth.fetch,
  });

  await withClient(server, async (client) => {
    const auditPrompt = await client.getPrompt({
      name: "seo_audit",
      arguments: { siteUrl: "sc-domain:example.com" },
    });
    assert.match(auditPrompt.messages[0].content.text, /sc-domain:example\.com/);

    const indexPrompt = await client.getPrompt({
      name: "index_url",
      arguments: {
        url: "https://example.com/jobs/1",
        siteUrl: "https://example.com/",
        contentType: "JobPosting",
      },
    });
    assert.match(indexPrompt.messages[0].content.text, /JobPosting/);

    const sitesResource = await client.readResource({ uri: "gsc://sites" });
    assert.deepEqual(JSON.parse(sitesResource.contents[0].text), {
      requested: `${WEBMASTERS_BASE}/sites`,
    });

    const sitemapsResource = await client.readResource({
      uri: "gsc://sitemaps/sc-domain%3Aexample.com",
    });
    assert.deepEqual(JSON.parse(sitemapsResource.contents[0].text), {
      requested: `${WEBMASTERS_BASE}/sites/sc-domain%3Aexample.com/sitemaps`,
    });
  });

  const errorOAuth = createOAuthFetch(
    async () => new Response("forbidden", { status: 403 }),
  );
  const errorServer = createServer({
    env: {
      GSC_CLIENT_ID: "id",
      GSC_CLIENT_SECRET: "secret",
      GSC_REFRESH_TOKEN: "refresh",
    },
    fetch: errorOAuth.fetch,
  });
  await withClient(errorServer, async (client) => {
    await assert.rejects(
      client.readResource({ uri: "gsc://sites" }),
      /Google API request failed \(403\): forbidden/,
    );
    await assert.rejects(
      client.readResource({ uri: "gsc://sitemaps/sc-domain%3Aexample.com" }),
      /Google API request failed \(403\): forbidden/,
    );
  });
});

test("exported guard helpers validate indexing eligibility, HTTP(S) URLs, and sitemap resource variables", () => {
  assert.doesNotThrow(() => assertHttpUrl("http://example.com/a"));
  assert.doesNotThrow(() => assertHttpUrl("https://example.com/a"));
  assert.throws(
    () => assertHttpUrl("ftp://example.com/a"),
    /must use http:\/\/ or https:\/\//,
  );

  assert.doesNotThrow(() => assertIndexingEligibility("JobPosting"));
  assert.doesNotThrow(() => assertIndexingEligibility("BroadcastEvent"));
  assert.throws(
    () => assertIndexingEligibility("Article"),
    /Google Indexing API supports only JobPosting/,
  );

  assert.equal(
    parseSitemapResourceSiteUrl("sc-domain%3Aexample.com"),
    "sc-domain:example.com",
  );
  assert.throws(
    () => parseSitemapResourceSiteUrl(["a", "b"]),
    /expects exactly one siteUrl/,
  );
});

test("createSandboxServer exposes and executes all 13 tool stubs", async () => {
  const sandbox = createSandboxServer();
  await withClient(sandbox, async (client) => {
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 13);
    for (const toolCall of ALL_TOOL_CALLS) {
      const res = await client.callTool(toolCall);
      assert.equal(res.content[0].text, "sandbox");
    }
  });
});

test("CLI entrypoint detection and fatal error handling", async (t) => {
  assert.equal(isCliEntrypoint(""), false);
  assert.equal(isCliEntrypoint(undefined), false);
  assert.equal(isCliEntrypoint("/nonexistent/gsc-mcp-entry.js"), false);
  assert.equal(
    isCliEntrypoint(fileURLToPath(new URL("../dist/index.js", import.meta.url))),
    true,
  );

  await runCli(async () => {});

  const stderrChunks = [];
  const exitCodes = [];
  t.mock.method(process.stderr, "write", (chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  });
  t.mock.method(process, "exit", (code) => {
    exitCodes.push(code);
  });

  await runCli(async () => {
    throw new Error("connect failed");
  });
  await runCli(async () => {
    throw "raw failure";
  });

  assert.deepEqual(stderrChunks, [
    "Fatal: connect failed\n",
    "Fatal: raw failure\n",
  ]);
  assert.deepEqual(exitCodes, [1, 1]);
});
