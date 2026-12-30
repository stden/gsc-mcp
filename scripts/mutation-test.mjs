import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONCURRENCY = 6;
const TEST_TIMEOUT_MS = 5_000;

const ALL_TESTS = [
  "test/auth.test.mjs",
  "test/indexing-batch.test.mjs",
  "test/index.test.mjs",
  "test/resources.test.mjs",
];

const MUTANTS = [
  // ── dist/auth.js (8) ──
  {
    id: "AUTH-01",
    file: "dist/auth.js",
    tests: ["test/auth.test.mjs"],
    desc: "withTimeout: disable clearTimeout(timeout) in finally",
    find: "        if (timeout !== undefined)\n            clearTimeout(timeout);",
    replace: "        if (timeout !== undefined)\n            void timeout;",
  },
  {
    id: "AUTH-02",
    file: "dist/auth.js",
    tests: ["test/auth.test.mjs"],
    desc: "getServiceAccountToken: invert premature close retry guard",
    find: "if (!/premature close/i.test(message))",
    replace: "if (/premature close/i.test(message))",
  },
  {
    id: "AUTH-03",
    file: "dist/auth.js",
    tests: ["test/auth.test.mjs"],
    desc: "getServiceAccountToken: drop case-insensitivity on premature close regex",
    find: "if (!/premature close/i.test(message))",
    replace: "if (!/premature close/.test(message))",
  },
  {
    id: "AUTH-04",
    file: "dist/auth.js",
    tests: ["test/auth.test.mjs"],
    desc: "getServiceAccountToken: disable missing token guard",
    find: "if (!result?.token)\n        throw new Error(\"Failed to get service account token\");",
    replace: "if (false)\n        throw new Error(\"Failed to get service account token\");",
  },
  {
    id: "AUTH-05",
    file: "dist/auth.js",
    tests: ["test/auth.test.mjs"],
    desc: "formatErrorChain: drop String(error) fallback",
    find: "    if (!(error instanceof Error))\n        return String(error);",
    replace: "    if (!(error instanceof Error))\n        return \"\";",
  },
  {
    id: "AUTH-06",
    file: "dist/auth.js",
    tests: ["test/auth.test.mjs"],
    desc: "getServiceAccountToken: remove withTimeout on initial token request",
    find: "result = await withTimeout(client.getAccessToken(), \"Service account token request\", timeoutMs);",
    replace: "result = await client.getAccessToken();",
  },
  {
    id: "AUTH-07",
    file: "dist/auth.js",
    tests: ["test/auth.test.mjs"],
    desc: "getServiceAccountToken: remove withTimeout on retry token request",
    find: "result = await withTimeout(client.getAccessToken(), \"Service account token retry\", timeoutMs);",
    replace: "result = await client.getAccessToken();",
  },
  {
    id: "AUTH-08",
    file: "dist/auth.js",
    tests: ["test/auth.test.mjs"],
    desc: "withTimeout: corrupt timeout error message",
    find: "new Error(`${label} timed out after ${timeoutMs}ms`)",
    replace: "new Error(`${label} failed after ${timeoutMs}ms`)",
  },
  {
    id: "AUTH-09",
    file: "dist/auth.js",
    tests: ["test/auth.test.mjs"],
    desc: "getServiceAccountToken: drop optional chaining on nullish result",
    find: "if (!result?.token)",
    replace: "if (!result.token)",
  },
  {
    id: "AUTH-10",
    file: "dist/auth.js",
    tests: ["test/auth.test.mjs"],
    desc: "formatErrorChain: ignore nested error.cause",
    find: "return error.cause !== undefined",
    replace: "return false",
  },

  // ── dist/indexing-batch.js (14) ──
  {
    id: "BATCH-01",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseBody: empty trimmed body returns empty string instead of null",
    find: "    if (!trimmed)\n        return null;",
    replace: "    if (!trimmed)\n        return \"\";",
  },
  {
    id: "BATCH-02",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseBody: invalid JSON returns null instead of trimmed text",
    find: "    catch {\n        return trimmed;\n    }",
    replace: "    catch {\n        return null;\n    }",
  },
  {
    id: "BATCH-03",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: disable missing boundary guard",
    find: "    if (!boundaryMatch) {\n        throw new Error(\"Google batch response did not include a multipart boundary\");\n    }",
    replace: "    if (false) {\n        throw new Error(\"Google batch response did not include a multipart boundary\");\n    }",
  },
  {
    id: "BATCH-04",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: drop unquoted boundary fallback",
    find: "const boundary = boundaryMatch[1] || boundaryMatch[2];",
    replace: "const boundary = boundaryMatch[1];",
  },
  {
    id: "BATCH-05",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: drop quoted boundary match",
    find: "const boundary = boundaryMatch[1] || boundaryMatch[2];",
    replace: "const boundary = boundaryMatch[2];",
  },
  {
    id: "BATCH-06",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: disable missing HTTP status guard",
    find: "        if (!statusMatch) {\n            throw new Error(`Google batch response part ${position + 1} has no HTTP status`);\n        }",
    replace: "        if (false) {\n            throw new Error(`Google batch response part ${position + 1} has no HTTP status`);\n        }",
  },
  {
    id: "BATCH-07",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: off-by-one 1-based Content-ID index",
    find: "? Number(itemMatch[1]) - 1",
    replace: "? Number(itemMatch[1])",
  },
  {
    id: "BATCH-08",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: status >= 200 -> status > 200",
    find: "ok: status >= 200 && status < 300,",
    replace: "ok: status > 200 && status < 300,",
  },
  {
    id: "BATCH-09",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: status < 300 -> status < 500",
    find: "ok: status >= 200 && status < 300,",
    replace: "ok: status >= 200 && status < 500,",
  },
  {
    id: "BATCH-10",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: status >= 200 && status < 300 -> ||",
    find: "ok: status >= 200 && status < 300,",
    replace: "ok: status >= 200 || status < 300,",
  },
  {
    id: "BATCH-11",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: disable unknown notification guard",
    find: "        if (!notification) {\n            throw new Error(`Google batch response referenced unknown item ${notificationIndex + 1}`);\n        }",
    replace: "        if (false) {\n            throw new Error(`Google batch response referenced unknown item ${notificationIndex + 1}`);\n        }",
  },
  {
    id: "BATCH-12",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: omitted subresponse ok: false -> true",
    find: "            status: 0,\n            ok: false,",
    replace: "            status: 0,\n            ok: true,",
  },
  {
    id: "BATCH-13",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: over-slice body after embedded headers",
    find: "? afterStatus.slice(headerEndMatch.index + headerEndMatch[0].length)",
    replace: "? afterStatus.slice(headerEndMatch.index + headerEndMatch[0].length + 2)",
  },
  {
    id: "BATCH-14",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: search outer headers for status-only part",
    find: "const afterStatus = part.slice(statusMatch.index + statusMatch[0].length);",
    replace: "const afterStatus = part;",
  },
  {
    id: "BATCH-15",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: ignore closing boundary epilogue break",
    find: "        if (match[1] === \"--\") {\n            break;\n        }",
    replace: "        if (false) {\n            break;\n        }",
  },
  {
    id: "BATCH-16",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: read Content-ID from body as well as envelope",
    find: "const envelopeHeaders = part.slice(0, statusMatch.index);",
    replace: "const envelopeHeaders = part;",
  },
  {
    id: "BATCH-17",
    file: "dist/indexing-batch.js",
    tests: ["test/indexing-batch.test.mjs"],
    desc: "parseIndexingBatchResponse: include preamble before first boundary",
    find: "if (partStart !== null) {",
    replace: "if (true) {",
  },

  // ── dist/index.js (35) ──
  {
    id: "IDX-01",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "toolResult: invert isError: !result.ok -> result.ok",
    find: "        content: [{ type: \"text\", text: result.body }],\n        isError: !result.ok,",
    replace: "        content: [{ type: \"text\", text: result.body }],\n        isError: result.ok,",
  },
  {
    id: "IDX-02",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "errorResult: drop String(e) fallback",
    find: "const message = e instanceof Error ? e.message : String(e);",
    replace: "const message = e instanceof Error ? e.message : \"\";",
  },
  {
    id: "IDX-03",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "errorResult: set isError: true -> false",
    find: "        content: [{ type: \"text\", text: `Error: ${message}` }],\n        isError: true,",
    replace: "        content: [{ type: \"text\", text: `Error: ${message}` }],\n        isError: false,",
  },
  {
    id: "IDX-04",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "assertIndexingEligibility: && -> ||",
    find: "if (contentType !== \"JobPosting\" && contentType !== \"BroadcastEvent\")",
    replace: "if (contentType !== \"JobPosting\" || contentType !== \"BroadcastEvent\")",
  },
  {
    id: "IDX-05",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "assertIndexingEligibility: disable guard",
    find: "if (contentType !== \"JobPosting\" && contentType !== \"BroadcastEvent\")",
    replace: "if (false)",
  },
  {
    id: "IDX-06",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "parseSitemapResourceSiteUrl: disable Array.isArray guard",
    find: "if (Array.isArray(rawSiteUrl))",
    replace: "if (false)",
  },
  {
    id: "IDX-07",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "parseSitemapResourceSiteUrl: skip decodeURIComponent",
    find: "return decodeURIComponent(rawSiteUrl);",
    replace: "return rawSiteUrl;",
  },
  {
    id: "IDX-08",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "encodeSiteUrl: skip encodeURIComponent",
    find: "return encodeURIComponent(siteUrl);",
    replace: "return siteUrl;",
  },
  {
    id: "IDX-09",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "getAccessToken: disable GoogleAuth client caching",
    find: "if (!googleAuth)",
    replace: "if (true)",
  },
  {
    id: "IDX-10",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "getAccessToken: disable service account auth branch",
    find: "if (serviceAccountKeyPath)",
    replace: "if (false)",
  },
  {
    id: "IDX-11",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "getAccessToken: drop !clientId check",
    find: "if (!clientId || !clientSecret || !refreshToken)",
    replace: "if (!clientSecret || !refreshToken)",
  },
  {
    id: "IDX-12",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "getAccessToken: drop !clientSecret check",
    find: "if (!clientId || !clientSecret || !refreshToken)",
    replace: "if (!clientId || !refreshToken)",
  },
  {
    id: "IDX-13",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "getAccessToken: drop !refreshToken check",
    find: "if (!clientId || !clientSecret || !refreshToken)",
    replace: "if (!clientId || !clientSecret)",
  },
  {
    id: "IDX-14",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "getAccessToken: disable OAuth token cache",
    find: "if (cachedOAuthToken && Date.now() < cachedOAuthToken.expires_at - 60_000)",
    replace: "if (false)",
  },
  {
    id: "IDX-15",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "getAccessToken: drop 60s expiry buffer",
    find: "if (cachedOAuthToken && Date.now() < cachedOAuthToken.expires_at - 60_000)",
    replace: "if (cachedOAuthToken && Date.now() < cachedOAuthToken.expires_at)",
  },
  {
    id: "IDX-16",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "getAccessToken: disable token refresh !res.ok guard",
    find: "                if (!res.ok) {\n                    const text = await res.text();\n                    throw new Error(`Token refresh failed (${res.status}): ${text}`);\n                }",
    replace: "                if (false) {\n                    const text = await res.text();\n                    throw new Error(`Token refresh failed (${res.status}): ${text}`);\n                }",
  },
  {
    id: "IDX-17",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "apiCall: drop Bearer prefix in Authorization header",
    find: "Authorization: `Bearer ${token}`,\n            ...(requestOptions.headers || {}),",
    replace: "Authorization: `${token}`,\n            ...(requestOptions.headers || {}),",
  },
  {
    id: "IDX-18",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "sites_add: HTTP method PUT -> POST",
    find: "const result = await apiCall(`${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}`, { method: \"PUT\" });",
    replace: "const result = await apiCall(`${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}`, { method: \"POST\" });",
  },
  {
    id: "IDX-19",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "sites_delete: HTTP method DELETE -> GET",
    find: "const result = await apiCall(`${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}`, { method: \"DELETE\" });",
    replace: "const result = await apiCall(`${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}`, { method: \"GET\" });",
  },
  {
    id: "IDX-20",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "sitemaps_list: skip sitemapIndex query param",
    find: "if (sitemapIndex) {",
    replace: "if (false) {",
  },
  {
    id: "IDX-21",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "sitemaps_submit: HTTP method PUT -> POST",
    find: "const result = await apiCall(`${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`, { method: \"PUT\" });",
    replace: "const result = await apiCall(`${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`, { method: \"POST\" });",
  },
  {
    id: "IDX-22",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "sitemaps_delete: HTTP method DELETE -> PUT",
    find: "const result = await apiCall(`${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`, { method: \"DELETE\" });",
    replace: "const result = await apiCall(`${WEBMASTERS_BASE}/sites/${encodeSiteUrl(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`, { method: \"PUT\" });",
  },
  {
    id: "IDX-23",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "search_analytics_query: startRow !== undefined -> truthy check",
    find: "if (startRow !== undefined)",
    replace: "if (startRow)",
  },
  {
    id: "IDX-24",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "search_analytics_query: disable rowLimit field",
    find: "if (rowLimit !== undefined)",
    replace: "if (false)",
  },
  {
    id: "IDX-25",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "search_analytics_query: disable dimensionFilterGroups field",
    find: "if (dimensionFilterGroups)",
    replace: "if (false)",
  },
  {
    id: "IDX-26",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "url_inspection_inspect: disable languageCode field",
    find: "if (languageCode)",
    replace: "if (false)",
  },
  {
    id: "IDX-27",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "indexing_publish: omit type from JSON body",
    find: "body: JSON.stringify({ url, type }),",
    replace: "body: JSON.stringify({ url }),",
  },
  {
    id: "IDX-28",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "indexing_get_metadata: skip encodeURIComponent(url)",
    find: "`${INDEXING_BASE}/urlNotifications/metadata?url=${encodeURIComponent(url)}`",
    replace: "`${INDEXING_BASE}/urlNotifications/metadata?url=${url}`",
  },
  {
    id: "IDX-29",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "indexing_batch_publish: disable outer !res.ok guard",
    find: "            if (!res.ok) {\n                return {\n                    content: [\n                        {\n                            type: \"text\",\n                            text: `Batch request failed (${res.status}):\\n${responseText}`,\n                        },\n                    ],\n                    isError: true,\n                };\n            }",
    replace: "            if (false) {\n                return {\n                    content: [\n                        {\n                            type: \"text\",\n                            text: `Batch request failed (${res.status}):\\n${responseText}`,\n                        },\n                    ],\n                    isError: true,\n                };\n            }",
  },
  {
    id: "IDX-30",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "indexing_batch_publish: invert isError: failed > 0 -> failed === 0",
    find: "isError: failed > 0,",
    replace: "isError: failed === 0,",
  },
  {
    id: "IDX-31",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "indexing_batch_publish: succeeded omits subtracting failed",
    find: "succeeded: results.length - failed,",
    replace: "succeeded: results.length,",
  },
  {
    id: "IDX-32",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "indexing_batch_publish: invert failed filter predicate",
    find: "const failed = results.filter((result) => !result.ok).length;",
    replace: "const failed = results.filter((result) => result.ok).length;",
  },
  {
    id: "IDX-33",
    file: "dist/index.js",
    tests: ["test/index.test.mjs", "test/resources.test.mjs"],
    desc: "isCliEntrypoint: invert realpathSync equality check",
    find: "return (realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url)));",
    replace: "return (realpathSync(argv1) !== realpathSync(fileURLToPath(import.meta.url)));",
  },
  {
    id: "IDX-34",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "runCli: process.exit(1) -> process.exit(0)",
    find: "process.exit(1);",
    replace: "process.exit(0);",
  },
  {
    id: "IDX-35",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "runCli: drop String(err) fallback",
    find: "const message = err instanceof Error ? err.message : String(err);",
    replace: "const message = err instanceof Error ? err.message : \"\";",
  },
  {
    id: "IDX-36",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "getAccessToken: skip resetting googleAuth on init failure",
    find: "            catch (err) {\n                googleAuth = null;\n                throw err;\n            }",
    replace: "            catch (err) {\n                throw err;\n            }",
  },
  {
    id: "IDX-37",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "getAccessToken: disable inflightOAuthRefresh deduplication",
    find: "        if (inflightOAuthRefresh) {\n            return inflightOAuthRefresh;\n        }",
    replace: "        if (false) {\n            return inflightOAuthRefresh;\n        }",
  },
  {
    id: "IDX-38",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "getAccessToken: disable missing access_token validation",
    find: "                if (!data.access_token) {\n                    throw new Error(\"Token refresh response did not include an access_token\");\n                }",
    replace: "                if (false) {\n                    throw new Error(\"Token refresh response did not include an access_token\");\n                }",
  },
  {
    id: "IDX-39",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "search_analytics_query: disable startDate > endDate validation",
    find: "            if (startDate > endDate) {\n                throw new Error(\"startDate must be on or before endDate\");\n            }",
    replace: "            if (false) {\n                throw new Error(\"startDate must be on or before endDate\");\n            }",
  },
  {
    id: "IDX-40",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "assertHttpUrl: && -> ||",
    find: "if (protocol !== \"http:\" && protocol !== \"https:\")",
    replace: "if (protocol !== \"http:\" || protocol !== \"https:\")",
  },
  {
    id: "IDX-41",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "assertHttpUrl: disable guard",
    find: "if (protocol !== \"http:\" && protocol !== \"https:\")",
    replace: "if (false)",
  },
  {
    id: "IDX-42",
    file: "dist/index.js",
    tests: ["test/index.test.mjs"],
    desc: "resourceApiCall: disable !result.ok guard",
    find: "        if (!result.ok) {\n            throw new Error(`Google API request failed (${result.status}): ${result.body}`);\n        }",
    replace: "        if (false) {\n            throw new Error(`Google API request failed (${result.status}): ${result.body}`);\n        }",
  },
];

async function prepareWorkDir(dir, mutatedFile, mutatedContent) {
  await fs.mkdir(dir, { recursive: true });
  await Promise.all([
    fs.cp(path.join(ROOT, "dist"), path.join(dir, "dist"), { recursive: true }),
    fs.cp(path.join(ROOT, "test"), path.join(dir, "test"), { recursive: true }),
    fs.copyFile(
      path.join(ROOT, "package.json"),
      path.join(dir, "package.json"),
    ),
    fs.symlink(path.join(ROOT, "node_modules"), path.join(dir, "node_modules")),
  ]);
  if (mutatedFile !== undefined && mutatedContent !== undefined) {
    await fs.writeFile(path.join(dir, mutatedFile), mutatedContent, "utf8");
  }
}

async function runTestsIn(dir, testFiles) {
  try {
    await execFileAsync(process.execPath, ["--test", ...testFiles], {
      cwd: dir,
      timeout: TEST_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { passed: true, timedOut: false };
  } catch (err) {
    const timedOut = Boolean(err?.killed || err?.signal === "SIGTERM");
    return { passed: false, timedOut };
  }
}

async function main() {
  const uniqueFiles = [...new Set(MUTANTS.map((m) => m.file))];
  const sources = new Map();
  for (const rel of uniqueFiles) {
    sources.set(rel, await fs.readFile(path.join(ROOT, rel), "utf8"));
  }

  const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gsc-mcp-mut-"));
  try {
    const baseDir = path.join(workRoot, "baseline");
    await prepareWorkDir(baseDir);
    const baseline = await runTestsIn(baseDir, ALL_TESTS);
    if (!baseline.passed) {
      console.error(
        "BASELINE FAILED — fix unit tests before running mutation tests",
      );
      process.exitCode = 1;
      return;
    }

    const results = [];
    let idx = 0;

    async function worker() {
      while (idx < MUTANTS.length) {
        const m = MUTANTS[idx++];
        const source = sources.get(m.file);
        const occurrences = source.split(m.find).length - 1;
        if (occurrences !== 1) {
          results.push({ ...m, status: "INVALID_PATTERN", occurrences });
          continue;
        }
        const mutated = source.replace(m.find, m.replace);
        const mDir = path.join(workRoot, m.id);
        await prepareWorkDir(mDir, m.file, mutated);
        const res = await runTestsIn(mDir, m.tests);
        const status = res.passed
          ? "SURVIVED"
          : res.timedOut
            ? "TIMEOUT"
            : "KILLED";
        results.push({ ...m, status });
      }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
    results.sort((a, b) => a.id.localeCompare(b.id));

    let killed = 0;
    let timeout = 0;
    let survived = 0;
    let invalid = 0;
    for (const r of results) {
      if (r.status === "KILLED") killed += 1;
      else if (r.status === "TIMEOUT") timeout += 1;
      else if (r.status === "SURVIVED") survived += 1;
      else invalid += 1;

      const tag = r.status.padEnd(15);
      const extra =
        r.status === "INVALID_PATTERN" ? ` (matches=${r.occurrences})` : "";
      console.log(`${tag} ${r.id.padEnd(9)} ${r.desc}${extra}`);
    }

    const detected = killed + timeout;
    const total = detected + survived;
    const score = total > 0 ? ((detected / total) * 100).toFixed(1) : "0.0";
    console.log(
      `\nMutation score: ${detected}/${total} (${score}%) | killed=${killed} timeout=${timeout} survived=${survived} invalid=${invalid}`,
    );
    if (survived > 0 || invalid > 0) {
      process.exitCode = 1;
    }
  } finally {
    await fs.rm(workRoot, { recursive: true, force: true });
  }
}

await main();
