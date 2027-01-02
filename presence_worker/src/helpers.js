const CLIENT_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

export function sanitizeClientId(raw) {
  const val = String(raw || "").trim();
  return CLIENT_ID_RE.test(val) ? val : null;
}

export function isOriginAllowed(origin, allowedListRaw) {
  if (!origin) return true;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const allowed = String(allowedListRaw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed.some((entry) => {
    if (entry === origin) return true;
    try {
      const aUrl = new URL(entry);
      if (
        (aUrl.hostname === "localhost" || aUrl.hostname === "127.0.0.1") &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") &&
        aUrl.protocol === parsed.protocol
      ) {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  });
}

export function countUniqueClients(sockets, openReadyState = 1, connectingReadyState = 0) {
  const unique = new Set();
  for (const ws of sockets) {
    if (ws.readyState !== openReadyState && ws.readyState !== connectingReadyState) continue;
    try {
      const meta = ws.deserializeAttachment();
      if (meta && meta.clientId) {
        unique.add(meta.clientId);
      }
    } catch {
      // Ignore sockets without valid attachment metadata.
    }
  }
  return unique.size;
}
