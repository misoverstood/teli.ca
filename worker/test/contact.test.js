// Tests for the contact form Worker. Run from the worker folder with: npm test
// Uses Node's built-in test runner. Turnstile and Resend are mocked, so no real
// keys are needed and no email is ever sent.

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const env = {
  ALLOWED_ORIGINS: "https://teli.ca,https://www.teli.ca",
  FROM_ADDRESS: "Test form <form@example.com>",
  TURNSTILE_SECRET: "test-turnstile-secret",
  RESEND_API_KEY: "re_test_not_real",
  CONTACT_TO: "inbox@example.com",
};

const enc = new TextEncoder();

// Builds a request-like object. Headers built this way are not subject to
// browser header restrictions, so tests can set Origin and Content-Length freely.
function makeRequest({
  method = "POST",
  path = "/contact",
  origin = "https://teli.ca",
  contentType = "application/x-www-form-urlencoded",
  body = "",
  chunks,
  headers = {},
} = {}) {
  const parts = chunks ?? [body];
  const stream = new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(typeof part === "string" ? enc.encode(part) : part);
      controller.close();
    },
  });
  const h = new Headers({ Origin: origin, "Content-Type": contentType, ...headers });
  return { url: `https://worker.example${path}`, method, headers: h, body: method === "GET" ? null : stream };
}

function formBody(overrides = {}) {
  const fields = {
    name: "Test Person",
    email: "test@example.com",
    message: "Hello, my printer is broken.",
    website: "",
    "cf-turnstile-response": "valid-token",
    ...overrides,
  };
  return new URLSearchParams(fields).toString();
}

// Mock fetch for Turnstile and Resend. Each test can change the behaviour.
let calls;
let turnstileReply;
let resendReply;
const realFetch = globalThis.fetch;

beforeEach(() => {
  calls = { turnstile: 0, resend: 0, resendBody: null };
  turnstileReply = async () => Response.json({ success: true, hostname: "teli.ca" });
  resendReply = async () => Response.json({ id: "test" }, { status: 200 });
  globalThis.fetch = async (input, init) => {
    const target = typeof input === "string" ? input : input.url;
    if (target.includes("challenges.cloudflare.com")) {
      calls.turnstile++;
      return turnstileReply();
    }
    if (target.includes("api.resend.com")) {
      calls.resend++;
      calls.resendBody = JSON.parse(init.body);
      return resendReply();
    }
    throw new Error(`Unexpected fetch to ${target}`);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const location = (res) => res.headers.get("Location");

// Happy path

test("valid submission sends once and redirects to thanks", async () => {
  const res = await worker.fetch(makeRequest({ body: formBody() }), env);
  assert.equal(res.status, 303);
  assert.equal(location(res), "https://teli.ca/contact/thanks/");
  assert.equal(calls.turnstile, 1);
  assert.equal(calls.resend, 1);
  assert.equal(calls.resendBody.reply_to, "test@example.com");
  assert.deepEqual(calls.resendBody.to, ["inbox@example.com"]);
});

test("redirects are not cacheable", async () => {
  const res = await worker.fetch(makeRequest({ body: formBody() }), env);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
});

test("www origin redirects back to www", async () => {
  const res = await worker.fetch(makeRequest({ origin: "https://www.teli.ca", body: formBody() }), env);
  assert.equal(location(res), "https://www.teli.ca/contact/thanks/");
});

test("long non-ASCII message within maxlength is accepted (over the old 20 KB cap)", async () => {
  const res = await worker.fetch(makeRequest({ body: formBody({ message: "é".repeat(5000) }) }), env);
  assert.equal(location(res), "https://teli.ca/contact/thanks/");
  assert.equal(calls.resend, 1);
});

test("CRLF line breaks are normalized before the length check", async () => {
  // 4,999 visible characters with 2,499 line breaks: fits maxlength in the browser,
  // but is 7,497 characters as CRLF on the wire.
  const message = "a\r\n".repeat(2499) + "a";
  const res = await worker.fetch(makeRequest({ body: formBody({ message }) }), env);
  assert.equal(location(res), "https://teli.ca/contact/thanks/");
});

// Request boundary (finding S01)

test("wrong path is 404 and sends nothing", async () => {
  const res = await worker.fetch(makeRequest({ path: "/other", body: formBody() }), env);
  assert.equal(res.status, 404);
  assert.equal(calls.turnstile + calls.resend, 0);
});

test("GET is 405", async () => {
  const res = await worker.fetch(makeRequest({ method: "GET" }), env);
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("Allow"), "POST");
});

test("foreign origin is 403 and sends nothing", async () => {
  const res = await worker.fetch(makeRequest({ origin: "https://evil.example", body: formBody() }), env);
  assert.equal(res.status, 403);
  assert.equal(calls.turnstile + calls.resend, 0);
});

test("missing origin is 403", async () => {
  const res = await worker.fetch(makeRequest({ origin: "", body: formBody() }), env);
  assert.equal(res.status, 403);
});

test("multipart body is 415 and sends nothing", async () => {
  const res = await worker.fetch(makeRequest({ contentType: "multipart/form-data; boundary=x", body: formBody() }), env);
  assert.equal(res.status, 415);
  assert.equal(calls.turnstile + calls.resend, 0);
});

test("JSON body is 415", async () => {
  const res = await worker.fetch(makeRequest({ contentType: "application/json", body: "{}" }), env);
  assert.equal(res.status, 415);
});

test("charset parameter on the form type is accepted", async () => {
  const res = await worker.fetch(
    makeRequest({ contentType: "application/x-www-form-urlencoded; charset=UTF-8", body: formBody() }),
    env,
  );
  assert.equal(location(res), "https://teli.ca/contact/thanks/");
});

test("declared Content-Length over the limit is rejected before reading", async () => {
  const res = await worker.fetch(makeRequest({ body: formBody(), headers: { "Content-Length": "999999" } }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.turnstile + calls.resend, 0);
});

test("non-numeric Content-Length is rejected", async () => {
  const res = await worker.fetch(makeRequest({ body: formBody(), headers: { "Content-Length": "abc" } }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.turnstile + calls.resend, 0);
});

test("oversized body with NO Content-Length is stopped while reading (the S01 bug)", async () => {
  // 100 chunks of 1 KB = 100 KB, sent without a length header, like a chunked upload.
  const chunk = "x".repeat(1024);
  const chunks = [formBody() + "&pad=", ...Array(100).fill(chunk)];
  const res = await worker.fetch(makeRequest({ chunks }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.turnstile + calls.resend, 0);
});

test("oversized body that lies with a small Content-Length is still stopped", async () => {
  const chunks = [formBody() + "&pad=", "x".repeat(100 * 1024)];
  const res = await worker.fetch(makeRequest({ chunks, headers: { "Content-Length": "100" } }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.turnstile + calls.resend, 0);
});

test("invalid UTF-8 is rejected", async () => {
  const bad = new Uint8Array([0x6e, 0x61, 0x6d, 0x65, 0x3d, 0xff, 0xfe]); // "name=" + invalid bytes
  const res = await worker.fetch(makeRequest({ chunks: [bad] }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.turnstile + calls.resend, 0);
});

// Field validation

test("duplicate email field is rejected", async () => {
  const body = formBody() + "&email=" + encodeURIComponent("second@example.com");
  const res = await worker.fetch(makeRequest({ body }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.turnstile + calls.resend, 0);
});

test("too many fields is rejected", async () => {
  let body = formBody();
  for (let i = 0; i < 10; i++) body += `&extra${i}=1`;
  const res = await worker.fetch(makeRequest({ body }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.turnstile + calls.resend, 0);
});

test("honeypot pretends success and sends nothing", async () => {
  const res = await worker.fetch(makeRequest({ body: formBody({ website: "http://spam.example" }) }), env);
  assert.equal(location(res), "https://teli.ca/contact/thanks/");
  assert.equal(calls.turnstile + calls.resend, 0);
});

test("message over 5,000 characters is rejected, not truncated", async () => {
  const res = await worker.fetch(makeRequest({ body: formBody({ message: "a".repeat(5001) }) }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.resend, 0);
});

test("name over 100 characters is rejected", async () => {
  const res = await worker.fetch(makeRequest({ body: formBody({ name: "n".repeat(101) }) }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
});

test("malformed email is rejected", async () => {
  const res = await worker.fetch(makeRequest({ body: formBody({ email: "not-an-email" }) }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.resend, 0);
});

test("empty required fields are rejected", async () => {
  for (const field of ["name", "email", "message"]) {
    const res = await worker.fetch(makeRequest({ body: formBody({ [field]: "   " }) }), env);
    assert.equal(location(res), "https://teli.ca/contact/error/", `empty ${field}`);
  }
  assert.equal(calls.resend, 0);
});

test("line breaks in the name cannot inject into the subject", async () => {
  const res = await worker.fetch(makeRequest({ body: formBody({ name: "Eve\r\nBcc: x@example.com" }) }), env);
  assert.equal(location(res), "https://teli.ca/contact/thanks/");
  assert.ok(!calls.resendBody.subject.includes("\n"));
});

// Turnstile (finding S02)

test("missing Turnstile token sends nothing", async () => {
  const res = await worker.fetch(makeRequest({ body: formBody({ "cf-turnstile-response": "" }) }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.turnstile + calls.resend, 0);
});

test("oversized Turnstile token is rejected without calling Turnstile", async () => {
  const res = await worker.fetch(makeRequest({ body: formBody({ "cf-turnstile-response": "t".repeat(2049) }) }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.turnstile + calls.resend, 0);
});

test("failed Turnstile check (expired or replayed token) does not send", async () => {
  turnstileReply = async () => Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] });
  const res = await worker.fetch(makeRequest({ body: formBody() }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.turnstile, 1);
  assert.equal(calls.resend, 0);
});

test("Turnstile pass from a foreign hostname does not send", async () => {
  turnstileReply = async () => Response.json({ success: true, hostname: "evil.example" });
  const res = await worker.fetch(makeRequest({ body: formBody() }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.resend, 0);
});

test("Turnstile network failure or timeout does not send", async () => {
  turnstileReply = async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  };
  const res = await worker.fetch(makeRequest({ body: formBody() }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.resend, 0);
});

// Resend failures

test("Resend rejection redirects to error", async () => {
  resendReply = async () => new Response("server error", { status: 500 });
  const res = await worker.fetch(makeRequest({ body: formBody() }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
  assert.equal(calls.resend, 1);
});

test("Resend timeout redirects to error", async () => {
  resendReply = async () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  };
  const res = await worker.fetch(makeRequest({ body: formBody() }), env);
  assert.equal(location(res), "https://teli.ca/contact/error/");
});
