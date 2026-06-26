const DEFAULT_ADDRESS_TTL_SECONDS = 86400;
const DEFAULT_MESSAGE_TTL_SECONDS = 3600;

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders() });
    }

    const url = new URL(request.url);

    try {
      if (request.method === "GET" && url.pathname === "/health_check") {
        return text("OK");
      }

      if (request.method === "GET" && (url.pathname === "/open_api/settings" || url.pathname === "/api/settings")) {
        return json({
          provider: { type: "cloudflare_worker_temp_mail" },
          domains: getDomains(env),
          defaultDomains: getDomains(env),
          needAuth: false,
          minAddressLen: 1,
          maxAddressLen: 30,
          version: "worker-1.0.0",
        });
      }

      if (request.method === "GET" && url.pathname === "/api/domains") {
        return json({
          results: getDomains(env).map((domain) => ({ domain, isVerified: true })),
        });
      }

      if (request.method === "POST" && url.pathname === "/api/new_address") {
        return createAddress(request, env);
      }

      if (request.method === "POST" && url.pathname === "/admin/new_address") {
        requireAdmin(request, env);
        return createAddress(request, env);
      }

      if (request.method === "POST" && url.pathname === "/api/token") {
        return issueExistingAddressToken(request, env);
      }

      if (request.method === "GET" && url.pathname === "/api/mails") {
        return listMessages(request, env);
      }

      if (request.method === "GET" && url.pathname === "/admin/mails") {
        requireAdmin(request, env);
        return adminListMessages(request, env);
      }

      const adminDetailMatch = url.pathname.match(/^\/admin\/(?:mail|mails)\/([^/]+)$/);
      if (request.method === "GET" && adminDetailMatch) {
        requireAdmin(request, env);
        return adminGetMessage(request, env, adminDetailMatch[1]);
      }

      if (request.method === "DELETE" && adminDetailMatch) {
        requireAdmin(request, env);
        return adminDeleteMessage(request, env, adminDetailMatch[1]);
      }

      const detailMatch = url.pathname.match(/^\/api\/(?:mail|mails)\/([^/]+)$/);
      if (request.method === "GET" && detailMatch) {
        return getMessage(request, env, detailMatch[1]);
      }

      return json({ error: "Not Found" }, 404);
    } catch (error) {
      return json({ error: error.message || String(error) }, error.status || 500);
    }
  },

  async email(message, env) {
    const to = String(message.to || "").trim().toLowerCase();
    const domain = to.split("@").pop();

    if (!to || !getDomains(env).includes(domain)) {
      message.setReject("Recipient domain is not configured for this worker.");
      return;
    }

    const raw = await streamToText(message.raw);
    const id = `${Date.now()}-${randomHex(8)}`;
    const subject = decodeMimeHeader(message.headers.get("subject") || findHeader(raw, "subject") || "");
    const from = message.from || findHeader(raw, "from") || "";
    const createdAt = new Date().toISOString();
    const body = extractBody(raw);
    const record = {
      id,
      address: to,
      originalRecipient: to,
      original_recipient: to,
      from: [{ address: from }],
      to: [{ address: to }],
      subject,
      intro: body.slice(0, 240),
      bodyPreview: body.slice(0, 240),
      text: body,
      raw,
      html: [],
      createdAt,
      receivedAt: createdAt,
      receivedDateTime: createdAt,
    };

    await env.MAILBOX.put(messageKey(to, id), JSON.stringify(record), {
      expirationTtl: getNumberEnv(env.MESSAGE_TTL_SECONDS, DEFAULT_MESSAGE_TTL_SECONDS),
    });
  },
};

async function createAddress(request, env) {
  requireSecret(env);

  const body = await readJson(request);
  const domains = getDomains(env);
  const requestedDomain = String(body.domain || "").trim().toLowerCase();
  const domain = requestedDomain && domains.includes(requestedDomain) ? requestedDomain : domains[0];
  const localPart = sanitizeLocalPart(body.name || body.localPart || body.address || randomLocalPart());
  const address = `${localPart}@${domain}`.toLowerCase();
  const expiresAt = Math.floor(Date.now() / 1000) + getNumberEnv(env.ADDRESS_TTL_SECONDS, DEFAULT_ADDRESS_TTL_SECONDS);
  const jwt = await signToken({ address, exp: expiresAt }, env.JWT_SECRET);

  await env.MAILBOX.put(addressKey(address), JSON.stringify({ address, createdAt: new Date().toISOString() }), {
    expirationTtl: getNumberEnv(env.ADDRESS_TTL_SECONDS, DEFAULT_ADDRESS_TTL_SECONDS),
  });

  return json({ address, jwt });
}

async function issueExistingAddressToken(request, env) {
  requireSecret(env);

  const body = await readJson(request);
  const address = String(body.address || "").trim().toLowerCase();
  if (!address || !(await env.MAILBOX.get(addressKey(address)))) {
    return json({ error: "Address not found" }, 404);
  }

  const expiresAt = Math.floor(Date.now() / 1000) + getNumberEnv(env.ADDRESS_TTL_SECONDS, DEFAULT_ADDRESS_TTL_SECONDS);
  const token = await signToken({ address, exp: expiresAt }, env.JWT_SECRET);
  return json({ token, data: { token } });
}

async function listMessages(request, env) {
  const token = bearerToken(request);
  const payload = await verifyToken(token, env.JWT_SECRET);
  const prefix = messageKey(payload.address, "");
  const listed = await env.MAILBOX.list({ prefix, limit: 50 });
  const messages = [];

  for (const key of listed.keys) {
    const item = await env.MAILBOX.get(key.name, "json");
    if (item) messages.push(item);
  }

  messages.sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
  return json({ results: messages });
}

async function getMessage(request, env, id) {
  const token = bearerToken(request);
  const payload = await verifyToken(token, env.JWT_SECRET);
  const item = await env.MAILBOX.get(messageKey(payload.address, id), "json");

  if (!item) {
    return json({ error: "Message not found" }, 404);
  }

  return json(item);
}

async function adminListMessages(request, env) {
  const url = new URL(request.url);
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 20, 1), 100);
  const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);
  const address = normalizeAddress(url.searchParams.get("address"));
  const originalRecipient = normalizeAddress(
    url.searchParams.get("original_recipient") || url.searchParams.get("originalRecipient")
  );
  const listed = await env.MAILBOX.list({ prefix: "message:", limit: 1000 });
  const messages = [];

  for (const key of listed.keys) {
    const item = await env.MAILBOX.get(key.name, "json");
    if (!item) continue;
    if (address && normalizeAddress(item.address) !== address) continue;
    if (originalRecipient && normalizeAddress(item.originalRecipient || item.original_recipient || item.address) !== originalRecipient) continue;
    messages.push(item);
  }

  messages.sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
  const page = messages.slice(offset, offset + limit);
  return json({ results: page, messages: page, total: messages.length });
}

async function adminGetMessage(request, env, id) {
  const item = await findMessageById(request, env, id);
  if (!item) {
    return json({ error: "Message not found" }, 404);
  }
  return json(item);
}

async function adminDeleteMessage(request, env, id) {
  const item = await findMessageById(request, env, id);
  if (!item) {
    return json({ error: "Message not found" }, 404);
  }
  await env.MAILBOX.delete(messageKey(item.address, item.id));
  return json({ ok: true, id: item.id });
}

async function findMessageById(request, env, id) {
  const url = new URL(request.url);
  const address = normalizeAddress(url.searchParams.get("address"));
  if (address) {
    return await env.MAILBOX.get(messageKey(address, id), "json");
  }

  const listed = await env.MAILBOX.list({ prefix: "message:", limit: 1000 });
  for (const key of listed.keys) {
    if (!key.name.endsWith(`:${id}`)) continue;
    const item = await env.MAILBOX.get(key.name, "json");
    if (item) return item;
  }
  return null;
}

function normalizeAddress(value) {
  return String(value || "").trim().toLowerCase();
}

function getDomains(env) {
  const domains = String(env.MAIL_DOMAINS || "")
    .split(",")
    .map((domain) => domain.trim().toLowerCase())
    .filter(Boolean);

  if (!domains.length) {
    throw httpError("MAIL_DOMAINS is not configured", 500);
  }

  return domains;
}

function requireSecret(env) {
  if (!env.JWT_SECRET) {
    throw httpError("JWT_SECRET secret is not configured", 500);
  }
}

function requireAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) {
    throw httpError("ADMIN_PASSWORD secret is not configured", 500);
  }

  const provided = request.headers.get("x-admin-auth") || "";
  if (provided !== env.ADMIN_PASSWORD) {
    throw httpError("Invalid admin password", 401);
  }
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function bearerToken(request) {
  const authorization = request.headers.get("authorization") || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw httpError("Missing bearer token", 401);
  }
  return match[1];
}

async function signToken(payload, secret) {
  const body = base64UrlEncode(JSON.stringify(payload));
  const signature = await hmac(body, secret);
  return `${body}.${signature}`;
}

async function verifyToken(token, secret) {
  requireSecret({ JWT_SECRET: secret });

  const [body, signature] = String(token || "").split(".");
  if (!body || !signature) {
    throw httpError("Invalid token", 401);
  }

  const expected = await hmac(body, secret);
  if (!timingSafeEqual(signature, expected)) {
    throw httpError("Invalid token signature", 401);
  }

  let payload;
  try {
    payload = JSON.parse(base64UrlDecode(body));
  } catch {
    throw httpError("Invalid token payload", 401);
  }

  if (!payload.address || Number(payload.exp || 0) < Math.floor(Date.now() / 1000)) {
    throw httpError("Expired token", 401);
  }

  return payload;
}

async function hmac(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return base64UrlEncodeBytes(new Uint8Array(signature));
}

function timingSafeEqual(left, right) {
  if (left.length !== right.length) return false;
  let result = 0;
  for (let index = 0; index < left.length; index += 1) {
    result |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return result === 0;
}

function sanitizeLocalPart(value) {
  const sanitized = String(value).toLowerCase().replace(/[^a-z0-9._-]/g, "").slice(0, 30);
  return sanitized || randomLocalPart();
}

function randomLocalPart() {
  return `grok-${randomHex(10)}`;
}

function randomHex(length) {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, length);
}

function addressKey(address) {
  return `address:${address}`;
}

function messageKey(address, id) {
  return `message:${address}:${id}`;
}

async function streamToText(stream) {
  if (!stream) return "";
  if (typeof stream === "string") return stream;
  return await new Response(stream).text();
}

function findHeader(raw, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = String(raw).match(new RegExp(`^${escaped}:\\s*(.+(?:\\r?\\n[ \\t].+)*)`, "im"));
  return match ? match[1].replace(/\r?\n[ \t]/g, " ").trim() : "";
}

function decodeMimeHeader(value) {
  return String(value).replace(/=\?utf-8\?b\?([^?]+)\?=/gi, (_, encoded) => {
    try {
      return new TextDecoder().decode(Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)));
    } catch {
      return encoded;
    }
  });
}

function extractBody(raw) {
  const text = String(raw || "");
  const separator = text.includes("\r\n\r\n") ? "\r\n\r\n" : "\n\n";
  const index = text.indexOf(separator);
  if (index < 0) return text;
  return text.slice(index + separator.length).replace(/<[^>]+>/g, " ");
}

function getNumberEnv(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function text(data, status = 200) {
  return new Response(data, {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Authorization,Content-Type,X-API-Key,X-Admin-Auth,X-Custom-Auth",
  };
}

function httpError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function base64UrlEncode(value) {
  return base64UrlEncodeBytes(new TextEncoder().encode(value));
}

function base64UrlEncodeBytes(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
