export interface IndexingNotification {
  url: string;
  type: "URL_UPDATED" | "URL_DELETED";
  contentType: "JobPosting" | "BroadcastEvent";
}

export interface IndexingBatchResult extends IndexingNotification {
  index: number;
  contentId?: string;
  status: number;
  ok: boolean;
  body: unknown;
}

function parseBody(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

/**
 * Parse Google's multipart/mixed batch response into one result per submitted
 * notification. An outer HTTP 200 only means the batch envelope was accepted;
 * each embedded HTTP response has its own status and must be checked.
 */
export function parseIndexingBatchResponse(
  responseText: string,
  contentType: string,
  notifications: IndexingNotification[],
): IndexingBatchResult[] {
  const boundaryMatch = contentType.match(
    /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i,
  );
  if (!boundaryMatch) {
    throw new Error("Google batch response did not include a multipart boundary");
  }

  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const escapedBoundary = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const delimiterRegex = new RegExp(
    `^--${escapedBoundary}(--)?[ \\t]*(?=\\r?\\n|$)`,
    "gm",
  );
  const parts: string[] = [];
  let partStart: number | null = null;
  for (const match of responseText.matchAll(delimiterRegex)) {
    if (partStart !== null) {
      const rawPart = responseText
        .slice(partStart, match.index)
        .replace(/^\r?\n/, "")
        .replace(/\r?\n$/, "");
      if (rawPart) parts.push(rawPart);
    }
    if (match[1] === "--") {
      break;
    }
    partStart = match.index + match[0].length;
  }

  const parsed = parts.map((part, position) => {
    const statusMatch = /^HTTP\/\d(?:\.\d)?\s+(\d{3})[^\r\n]*/im.exec(part);
    if (!statusMatch) {
      throw new Error(`Google batch response part ${position + 1} has no HTTP status`);
    }

    const envelopeHeaders = part.slice(0, statusMatch.index);
    const contentIdMatch = /^Content-ID:\s*<?([^>\r\n]+)>?/im.exec(envelopeHeaders);
    const rawContentId = contentIdMatch ? contentIdMatch[1].trim() : undefined;
    const itemMatch = rawContentId?.match(/(?:response-)?item-(\d+)/i);
    const notificationIndex = itemMatch
      ? Number(itemMatch[1]) - 1
      : position;

    const afterStatus = part.slice(statusMatch.index + statusMatch[0].length);
    const headerEndMatch = /\r?\n\r?\n/.exec(afterStatus);
    const bodyText = headerEndMatch
      ? afterStatus.slice(headerEndMatch.index + headerEndMatch[0].length)
      : "";
    const status = Number(statusMatch[1]);
    const notification = notifications[notificationIndex];

    if (!notification) {
      throw new Error(
        `Google batch response referenced unknown item ${notificationIndex + 1}`,
      );
    }

    return {
      ...notification,
      index: notificationIndex,
      contentId: rawContentId,
      status,
      ok: status >= 200 && status < 300,
      body: parseBody(bodyText),
    } satisfies IndexingBatchResult;
  });

  const byIndex = new Map(parsed.map((result) => [result.index, result]));
  return notifications.map((notification, index) => {
    return (
      byIndex.get(index) || {
        ...notification,
        index,
        status: 0,
        ok: false,
        body: "Google batch response did not contain a result for this item",
      }
    );
  });
}
