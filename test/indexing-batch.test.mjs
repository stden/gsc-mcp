import assert from "node:assert/strict";
import test from "node:test";
import { parseIndexingBatchResponse } from "../dist/indexing-batch.js";

const notifications = [
  { url: "https://example.com/job/1", type: "URL_UPDATED", contentType: "JobPosting" },
  { url: "https://example.com/job/2", type: "URL_DELETED", contentType: "JobPosting" },
];

test("parses every embedded Indexing API batch response", () => {
  const boundary = "batch_response_123";
  const body = [
    `--${boundary}`,
    "Content-Type: application/http",
    "Content-ID: <response-item-1>",
    "",
    "HTTP/1.1 200 OK",
    "Content-Type: application/json",
    "",
    '{"urlNotificationMetadata":{"url":"https://example.com/job/1"}}',
    `--${boundary}`,
    "Content-Type: application/http",
    "Content-ID: <response-item-2>",
    "",
    "HTTP/1.1 403 Forbidden",
    "Content-Type: application/json",
    "",
    '{"error":{"code":403,"message":"Permission denied"}}',
    `--${boundary}--`,
    "",
  ].join("\r\n");

  const results = parseIndexingBatchResponse(
    body,
    `multipart/mixed; boundary="${boundary}"`,
    notifications,
  );

  assert.equal(results.length, 2);
  assert.deepEqual(
    results.map(({ status, ok }) => ({ status, ok })),
    [
      { status: 200, ok: true },
      { status: 403, ok: false },
    ],
  );
  assert.deepEqual(results[1].body, {
    error: { code: 403, message: "Permission denied" },
  });
});

test("marks an omitted subresponse as failed", () => {
  const boundary = "batch_response_missing";
  const body = [
    `--${boundary}`,
    "Content-Type: application/http",
    "Content-ID: <response-item-1>",
    "",
    "HTTP/1.1 200 OK",
    "",
    "{}",
    `--${boundary}--`,
    "",
  ].join("\r\n");

  const results = parseIndexingBatchResponse(
    body,
    `multipart/mixed; boundary=${boundary}`,
    notifications,
  );

  assert.deepEqual(results[0].body, {});
  assert.equal(results[1].ok, false);
  assert.equal(results[1].status, 0);
});

test("rejects a non-multipart response", () => {
  assert.throws(
    () => parseIndexingBatchResponse("{}", "application/json", notifications),
    /multipart boundary/,
  );
});

test("handles plain-text bodies, LF headers, missing blank lines, and custom Content-IDs", () => {
  const boundary = "batch_variants";
  const lfBody = [
    `--${boundary}`,
    "Content-Type: application/http",
    "Content-ID: <custom-id>",
    "",
    "HTTP/1.1 504 Gateway Timeout",
    "Content-Type: text/plain",
    "",
    "Gateway Timeout",
    `--${boundary}`,
    "Content-Type: application/http",
    "",
    "HTTP/1.1 204 No Content",
    `--${boundary}--`,
    "",
  ].join("\n");

  const results = parseIndexingBatchResponse(
    lfBody,
    `multipart/mixed; boundary=${boundary}`,
    notifications,
  );

  assert.equal(results.length, 2);
  assert.deepEqual(results[0], {
    ...notifications[0],
    index: 0,
    contentId: "custom-id",
    status: 504,
    ok: false,
    body: "Gateway Timeout",
  });
  assert.deepEqual(results[1], {
    ...notifications[1],
    index: 1,
    contentId: undefined,
    status: 204,
    ok: true,
    body: null,
  });
});

test("rejects embedded parts missing HTTP status or referencing unknown items", () => {
  const boundary = "batch_invalid";
  const missingStatusBody = [
    `--${boundary}`,
    "Content-Type: application/http",
    "",
    "Not an HTTP response",
    `--${boundary}--`,
  ].join("\r\n");

  assert.throws(
    () =>
      parseIndexingBatchResponse(
        missingStatusBody,
        `multipart/mixed; boundary=${boundary}`,
        notifications,
      ),
    /Google batch response part 1 has no HTTP status/,
  );

  const unknownItemBody = [
    `--${boundary}`,
    "Content-Type: application/http",
    "Content-ID: <response-item-99>",
    "",
    "HTTP/1.1 200 OK",
    "",
    "{}",
    `--${boundary}--`,
  ].join("\r\n");

  assert.throws(
    () =>
      parseIndexingBatchResponse(
        unknownItemBody,
        `multipart/mixed; boundary=${boundary}`,
        notifications,
      ),
    /Google batch response referenced unknown item 99/,
  );
});

test("handles MIME preamble/epilogue, empty parts, boundary prefixes, LF headers with CRLF bodies, and spoofed Content-IDs", () => {
  const boundary = "batch+reg.1";
  const body = [
    "This is a multipart preamble before the first boundary.",
    `--${boundary}`,
    "",
    `--${boundary}`,
    "Content-Type: application/http",
    "",
    "HTTP/1.1 200 OK",
    "Content-Type: text/plain",
    "",
    `line1\r\n\r\n--${boundary}_extra\r\nContent-ID: <response-item-99>\r\nline2`,
    `--${boundary}--`,
    "Epilogue text after final boundary",
    `--${boundary}--`,
    "",
  ].join("\n");

  const results = parseIndexingBatchResponse(
    body,
    `multipart/mixed; boundary="${boundary}"`,
    notifications,
  );

  assert.equal(results.length, 2);
  assert.equal(results[0].ok, true);
  assert.equal(
    results[0].body,
    `line1\r\n\r\n--${boundary}_extra\r\nContent-ID: <response-item-99>\r\nline2`,
  );
  assert.equal(results[1].ok, false);
  assert.equal(results[1].status, 0);

  const noDelimiters = parseIndexingBatchResponse(
    "no delimiters here",
    "multipart/mixed; boundary=b",
    notifications,
  );
  assert.deepEqual(
    noDelimiters.map(({ status, ok }) => ({ status, ok })),
    [
      { status: 0, ok: false },
      { status: 0, ok: false },
    ],
  );
});
