// teli.ca contact form Worker.
// Receives the form post, checks the honeypot and Turnstile, validates the fields,
// and sends the message through Resend. Never logs names, emails or message content.

const LIMITS = { name: 100, email: 254, message: 5000, token: 2048 };

// Hard cap on the bytes we will read, counted while reading, not taken from headers.
// Budget: a 5,000-character message is at most about 45 KB once UTF-8 and URL-encoded
// (3 bytes per character, then %XX for each byte). Plus name, email and the Turnstile
// token, a legitimate post stays under roughly 50 KB.
const MAX_BODY_BYTES = 64 * 1024;

const FORM_TYPE = "application/x-www-form-urlencoded";
const FORM_FIELDS = ["name", "email", "message", "website", "cf-turnstile-response"];
const MAX_PAIRS = 10; // The form sends 5 fields.

const TURNSTILE_TIMEOUT_MS = 5000;
const RESEND_TIMEOUT_MS = 10000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const SAFE_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function plain(text, status, extra = {}) {
  return new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", ...SAFE_HEADERS, ...extra },
  });
}

// Single-line fields: collapse line breaks and tabs so they can't break headers.
function cleanLine(value) {
  return value.replace(/[\r\n\t]+/g, " ").trim();
}

// Reads the body as a stream and stops as soon as it passes the limit,
// so an oversized or chunked request is never buffered or parsed in full.
// Returns null when the body is too big.
async function readBounded(request, max) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      try {
        await reader.cancel();
      } catch {
        // Nothing useful to do if cancelling fails.
      }
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

// Verifies the Turnstile token and that the check ran on one of our own hostnames.
// Turnstile itself rejects expired and already-used tokens.
async function verifyTurnstile(token, ip, secret, allowedHosts) {
  if (!token || !secret) return false;
  const body = new FormData();
  body.append("secret", secret);
  body.append("response", token);
  if (ip) body.append("remoteip", ip);
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    });
    const data = await res.json();
    return data.success === true && allowedHosts.includes(data.hostname);
  } catch {
    return false;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname !== "/contact") {
      return plain("Not found", 404);
    }
    if (request.method !== "POST") {
      return plain("Method not allowed", 405, { Allow: "POST" });
    }

    // Only accept posts from our own site. Redirects go back to that same origin.
    const origin = request.headers.get("Origin") ?? "";
    const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!allowed.includes(origin)) {
      return plain("Forbidden", 403);
    }
    const allowedHosts = allowed.map((o) => new URL(o).hostname);
    const back = (path) =>
      new Response(null, { status: 303, headers: { Location: `${origin}${path}`, ...SAFE_HEADERS } });

    // The form only ever sends URL-encoded data. Anything else is not our form.
    const contentType = (request.headers.get("Content-Type") ?? "").toLowerCase();
    if (contentType.split(";")[0].trim() !== FORM_TYPE) {
      return plain("Unsupported media type", 415);
    }

    // Quick rejection when the declared size is already too big or nonsense.
    // This is only a shortcut: the real limit is enforced while reading below.
    const declaredHeader = request.headers.get("Content-Length");
    if (declaredHeader !== null) {
      if (!/^\d+$/.test(declaredHeader) || Number(declaredHeader) > MAX_BODY_BYTES) {
        return back("/contact/error/");
      }
    }

    const bytes = await readBounded(request, MAX_BODY_BYTES);
    if (bytes === null) {
      return back("/contact/error/");
    }

    let params;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      params = new URLSearchParams(text);
    } catch {
      return back("/contact/error/");
    }

    // Reject padded or tampered posts: too many pairs, or any field sent twice.
    let pairs = 0;
    for (const _ of params) pairs++;
    if (pairs > MAX_PAIRS) {
      return back("/contact/error/");
    }
    for (const field of FORM_FIELDS) {
      if (params.getAll(field).length > 1) {
        return back("/contact/error/");
      }
    }

    const raw = (field) => params.get(field) ?? "";

    // Honeypot: real people never fill this in. Pretend success so bots learn nothing.
    if (raw("website").trim() !== "") {
      return back("/contact/thanks/");
    }

    // Browsers send textarea line breaks as CRLF, which the page's maxlength counts
    // as one character. Normalize first so a full-length message isn't rejected.
    const rawName = raw("name");
    const rawEmail = raw("email");
    const message = raw("message").replace(/\r\n?/g, "\n").trim();

    // Check lengths before cleaning, and reject rather than silently cut a message short.
    if (rawName.length > LIMITS.name || rawEmail.length > LIMITS.email || message.length > LIMITS.message) {
      return back("/contact/error/");
    }

    const name = cleanLine(rawName);
    const email = cleanLine(rawEmail);

    if (!name || !email || !message || !EMAIL_RE.test(email)) {
      return back("/contact/error/");
    }

    const token = raw("cf-turnstile-response");
    if (!token || token.length > LIMITS.token) {
      return back("/contact/error/");
    }

    const human = await verifyTurnstile(token, request.headers.get("CF-Connecting-IP"), env.TURNSTILE_SECRET, allowedHosts);
    if (!human) {
      return back("/contact/error/");
    }

    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: env.FROM_ADDRESS,
          to: [env.CONTACT_TO],
          reply_to: email,
          subject: `New message from ${name} via teli.ca`,
          text: `Name: ${name}\nEmail: ${email}\n\n${message}\n`,
        }),
        signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
      });
      if (!res.ok) {
        console.error("Resend rejected the message", res.status);
        return back("/contact/error/");
      }
    } catch {
      console.error("Could not reach Resend");
      return back("/contact/error/");
    }

    return back("/contact/thanks/");
  },
};
