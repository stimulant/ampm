// Tests for the Slack transport against a local stub webhook. Run with: npm test
var test = require("node:test");
var assert = require("node:assert");
var http = require("node:http");
var SlackTransport = require("../model/transports.cjs").SlackTransport;

// A fake webhook: records each POST and answers by path (/ok, /fail, /hang).
// Port 0 lets the OS pick a free port, so the test never collides with a running service.
function startStub() {
  var stub = { requests: [] };
  stub.server = http.createServer(function (req, res) {
    var body = "";
    req.on("data", function (c) {
      body += c;
    });
    req.on("end", function () {
      stub.requests.push({ url: req.url, type: req.headers["content-type"], body: body });
      if (req.url.startsWith("/hang")) return;
      res.writeHead(req.url.startsWith("/fail") ? 500 : 200);
      res.end(req.url.startsWith("/fail") ? "invalid_payload" : "ok");
    });
  });
  return new Promise(function (resolve) {
    stub.server.listen(0, "0.0.0.0", function () {
      stub.url = "http://127.0.0.1:" + stub.server.address().port;
      resolve(stub);
    });
  });
}

// Log one entry and collect what the transport printed to stderr once its post settles.
async function logAndCapture(transport, info, settleMs) {
  var errors = [];
  var original = console.error;
  console.error = function (m) {
    errors.push(String(m));
  };
  try {
    await new Promise(function (r) {
      transport.log(Object.assign({ level: "error" }, info), r);
    });
    await new Promise(function (r) {
      setTimeout(r, settleMs || 300);
    });
  } finally {
    console.error = original;
  }
  return errors;
}

test("rejects a missing URL or an unset %ENV_VAR%", function () {
  assert.throws(function () {
    new SlackTransport({});
  }, /missing or is not an http/);
  assert.throws(function () {
    new SlackTransport({ webhookUrl: "undefined" });
  }, /environment variable/);
});

test("posts the subject and the entry, escaped, in one code block", async function () {
  var stub = await startStub();
  try {
    var t = new SlackTransport({ webhookUrl: stub.url + "/ok", subject: "ERROR: host<1>" });
    var errors = await logAndCapture(t, { message: "a < b && c > d\n```x```", code: 42 });
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(stub.requests.length, 1);
    assert.strictEqual(stub.requests[0].type, "application/json");
    assert.strictEqual(
      JSON.parse(stub.requests[0].body).text,
      "*ERROR: host&lt;1&gt;*\n```a &lt; b &amp;&amp; c &gt; d\n`\u200b``x`\u200b``\n\n{ code: 42 }```"
    );
  } finally {
    stub.server.close();
  }
});

test("keeps the newest lines of a long crash alert", async function () {
  var stub = await startStub();
  try {
    var t = new SlackTransport({ webhookUrl: stub.url + "/ok", subject: "s" });
    var lines = [];
    for (var i = 0; i < 300; i++) lines.push("2026-01-01 00:00:00 info: log line " + i + " " + "x".repeat(60));
    await logAndCapture(t, { message: "App went away: 3 times\n\n" + lines.join("\n") });
    var text = JSON.parse(stub.requests[0].body).text;
    assert.match(text, /log line 299 /);
    assert.ok(text.length < 40000);
  } finally {
    stub.server.close();
  }
});

test("a failing webhook is reported without the URL and never throws", async function () {
  var stub = await startStub();
  var closed = http.createServer();
  await new Promise(function (r) {
    closed.listen(0, "0.0.0.0", r);
  });
  var refusedPort = closed.address().port;
  await new Promise(function (r) {
    closed.close(r);
  });
  try {
    var errors = []
      .concat(await logAndCapture(new SlackTransport({ webhookUrl: stub.url + "/fail/SECRET", subject: "s" }), { message: "m" }))
      .concat(
        await logAndCapture(
          new SlackTransport({ webhookUrl: stub.url + "/hang/SECRET", subject: "s", timeout: 200 }),
          { message: "m" },
          600
        )
      )
      .concat(
        await logAndCapture(
          new SlackTransport({ webhookUrl: "http://127.0.0.1:" + refusedPort + "/SECRET", subject: "s" }),
          { message: "m" },
          600
        )
      );
    assert.strictEqual(errors.length, 3, errors.join("\n"));
    assert.match(errors[0], /returned 500: invalid_payload/);
    assert.match(errors[1], /timeout|abort/i);
    assert.match(errors[2], /ECONNREFUSED/);
    assert.ok(!errors.some(function (e) { return e.includes("SECRET"); }), "URL must not be printed");
  } finally {
    stub.server.closeAllConnections();
    stub.server.close();
  }
});
