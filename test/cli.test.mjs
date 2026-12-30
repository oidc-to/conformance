import assert from "node:assert/strict";
import { test } from "node:test";
import { Clients, suiteConfig, suiteDocuments } from "../src/config.mjs";
import { serveDocuments } from "../src/documents.mjs";
import { parseArgs, resolveTarget, targetOf, UsageError } from "../src/main.mjs";
import { chunks, combinations, formatVariant, matchingVariants, parseVariant, planName } from "../src/plans.mjs";
import { children, request, startAnnouncing, userAgent } from "../src/process.mjs";
import { merge, summarize } from "../src/summary.mjs";
import { Runner, startRenderer } from "../src/run.mjs";
import { composeOverride } from "../src/suite.mjs";

test("options come before the target, which keeps its own flags", () => {
  assert.deepEqual(parseArgs(["--plan", "p", "npm", "run", "dev", "--", "--port", "1"]), {
    plan: "p",
    target: ["npm", "run", "dev", "--", "--port", "1"],
  });
  assert.deepEqual(parseArgs(["--variant=a=b", "https://op.example"]), {
    variant: "a=b",
    target: ["https://op.example"],
  });
  assert.deepEqual(parseArgs(["variants", "--plan", "p"]), { command: "variants", plan: "p", target: [] });
  assert.throws(() => parseArgs(["--nope"]), /unknown option/);
});

test("a lone URL is an issuer, anything else a command", () => {
  assert.deepEqual(targetOf(["https://op.example/"]), { issuer: "https://op.example" });
  assert.deepEqual(targetOf(["https://op.example/tenant"]), { issuer: "https://op.example/tenant" });
  assert.deepEqual(targetOf(["npm", "run", "dev"]), { command: ["npm", "run", "dev"] });
});

const plan = {
  variants: {
    client_auth_type: { variantValues: { none: {}, private_key_jwt: {}, tls_client_auth: {} } },
    response_type: { variantValues: { code: {}, "code id_token": {} } },
  },
};

test("variants expand without mTLS and filter by axis=value", () => {
  assert.equal(combinations({ a: [1, 2], b: [3, 4] }).length, 4);
  assert.equal(matchingVariants(plan, parseVariant("")).length, 4);
  const filtered = matchingVariants(plan, parseVariant("response_type=code id_token"));
  assert.deepEqual(filtered.map(formatVariant), [
    "client_auth_type=none,response_type=code id_token",
    "client_auth_type=private_key_jwt,response_type=code id_token",
  ]);
  assert.equal(planName("p", { a: "b" }, "m1,m2"), "p[a=b]:m1,m2");
  const some = matchingVariants(plan, parseVariant("client_auth_type=none,response_type=code;client_auth_type=private_key_jwt"));
  assert.deepEqual(some.map(formatVariant), [
    "client_auth_type=none,response_type=code",
    "client_auth_type=private_key_jwt,response_type=code",
    "client_auth_type=private_key_jwt,response_type=code id_token",
  ]);
});

test("variants split into jobs of nearly equal size", () => {
  const sizes = (n, k) => chunks(Array.from({ length: n }, (_, i) => i), k).map((c) => c.length);
  assert.deepEqual(sizes(121, 10), [12, 12, 12, 12, 13, 12, 12, 12, 12, 12]);
  assert.deepEqual(sizes(3, 3), [1, 1, 1]);
  assert.deepEqual(chunks([1, 2, 3], 1), [[1, 2, 3]]);
});

const module = (testModule, result, conditions = []) => ({ testModule, result, conditions, shots: [] });

test("runs are labelled by the axes that vary, and merged runs read as one table", () => {
  const one = {
    name: "p",
    tag: "t",
    runs: [{ variant: { a: "x", b: "y" }, modules: [module("m1", "PASSED")] }],
  };
  const two = {
    name: "p",
    tag: "t",
    runs: [
      {
        variant: { a: "z", b: "y" },
        modules: [module("m1", "FAILED", [{ level: "FAILURE", src: "Check", msg: "bad" }])],
      },
    ],
  };
  const summary = summarize({ ...one, runs: [...one.runs, ...two.runs] });
  assert.deepEqual(summary.tables[0].header, ["module", "x", "z"]);
  assert.deepEqual(summary.tables[0].rows, [["m1", "✅", "❌"]]);
  assert.equal(summary.tables[0].note, "every run at y");
  assert.equal(summary.reasons[0].conditions[0].where, "z");
  assert.equal(summarize(one).tables[0].header[1], "x · y");
});

test("merge rebases screenshot paths onto the output directory", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(join(tmpdir(), "merge-"));
  mkdirSync(join(root, "job-1"));
  const shot = { src: "s", msg: "m", file: "screenshots/v/m1-s.png" };
  writeFileSync(
    join(root, "job-1", "summary.json"),
    JSON.stringify({ name: "p", tag: "t", runs: [{ variant: {}, modules: [{ ...module("m1", "REVIEW"), shots: [shot] }] }] }),
  );
  const data = merge([join(root, "job-1", "summary.json")], join(root, "out"));
  assert.equal(data.runs[0].modules[0].shots[0].file, "../job-1/screenshots/v/m1-s.png");
});

test("server adds to the suite's server config, under the keys the runner builds", async () => {
  const options = (config, variant = {}) => ({
    config: { client: () => ({}), ...config },
    clients: new Clients(),
    issuer: "https://op.example",
    suite: "https://suite.example",
    discovery: { issuer: "https://op.example" },
    variant,
  });
  const allowed = { allow_unexpected_metadata_fields: ["verified_claims_supported"] };
  assert.deepEqual((await suiteConfig(options({ server: allowed }))).server, {
    ...allowed,
    discoveryUrl: "https://op.example/.well-known/openid-configuration",
  });
  const computed = await suiteConfig(
    options({ server: ({ issuer }) => ({ note: issuer, discoveryUrl: "https://lost.example" }) }),
  );
  assert.deepEqual(computed.server, {
    note: "https://op.example",
    discoveryUrl: "https://op.example/.well-known/openid-configuration",
  });
  const fixed = await suiteConfig(options({ server: allowed }, { server_metadata: "static" }));
  assert.deepEqual(fixed.server.allow_unexpected_metadata_fields, ["verified_claims_supported"]);
  assert.equal(fixed.server.issuer, "https://op.example");
});

test("a screenshot waits for the suite's browser, since filling a slot can end the module", async () => {
  const page = [
    { upload: "slot", src: "ExpectLoginPage" },
    { response_content: "<p>hi</p>", response_content_type: "text/html" },
    { url: "https://op.example/continue" },
  ];
  let browser = { uploadsRequired: 1, runners: [{ url: "https://op.example/authorize" }] };
  let status = "WAITING";
  const uploads = [];
  const suite = {
    get(path) {
      if (path.startsWith("info/")) return { status };
      if (path.startsWith("runner/")) return { browser };
      return page;
    },
    post(path) {
      uploads.push(path);
      status = "FINISHED";
    },
  };
  const runner = Object.assign(Object.create(Runner.prototype), {
    suite,
    issuer: "https://op.example",
    screenshot: async () => Buffer.from("png"),
  });
  const filling = runner.fillScreenshots("id");
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.deepEqual(uploads, []);
  browser = { uploadsRequired: 1, runners: [] };
  await filling;
  assert.deepEqual(uploads, ["log/id/images/slot"]);
});

test("a started command's issuer is the first https origin it prints", async () => {
  const script = `console.log("> app dev"); console.log("https://0tabc.example.test/?0"); setInterval(() => {}, 1000);`;
  const { origin, child } = await startAnnouncing(process.execPath, ["-e", script], { echo: false });
  assert.equal(origin, "https://0tabc.example.test");
  process.kill(-child.pid, "SIGINT");
  children.length = 0;
});

test("a command that exits before printing an origin fails", async () => {
  await assert.rejects(startAnnouncing(process.execPath, ["-e", "process.exit(3)"]), /exited 3/);
  children.length = 0;
});

test("the suite config takes clients, browser tasks and overrides from the config", async () => {
  const seen = [];
  const config = {
    alias: "op",
    client: ({ name, method, secret, key, callback }) => {
      seen.push([name, method, secret]);
      assert.equal(key.kid, name);
      return { client_id: `${name}:${method}`, redirect: callback };
    },
    browser: ({ placeholder }) => [{ match: "x", placeholder }],
    override: { m: {} },
  };
  const discovery = { issuer: "https://op.example", jwks_uri: "https://op.example/jwks" };
  const result = await suiteConfig({
    config,
    clients: new Clients(),
    issuer: "https://op.example",
    suite: "https://suite.example",
    discovery,
    variant: { client_auth_type: "private_key_jwt", server_metadata: "static" },
    rendering: false,
  });
  assert.deepEqual(seen, [
    ["client", "private_key_jwt", false],
    ["client2", "private_key_jwt", false],
    ["client", "client_secret_post", true],
  ]);
  assert.equal(result.client.redirect, "https://suite.example/test/a/op/callback");
  assert.deepEqual(result.browser[0].placeholder, ["update-image-placeholder-optional"]);
  assert.equal(result.server.jwks_uri, "https://op.example/jwks");
  assert.deepEqual(result.override, { m: {} });
});

test("extra adds top-level suite config, under the keys the runner builds", async () => {
  const seen = [];
  const config = {
    client: ({ name }) => ({ client_id: name }),
    extra: ({ variant, issuer }) => (seen.push(variant), { ekyc: { userinfo: { iss: issuer } }, alias: "lost", server: {} }),
  };
  const result = await suiteConfig({
    config,
    clients: new Clients(),
    issuer: "https://op.example",
    suite: "https://suite.example",
    discovery: { issuer: "https://op.example" },
    variant: { ekyc_profile: "plain_ekyc" },
  });
  assert.deepEqual(seen, [{ ekyc_profile: "plain_ekyc" }]);
  assert.deepEqual(result.ekyc, { userinfo: { iss: "https://op.example" } });
  assert.equal(result.alias, "conformance");
  assert.deepEqual(result.server, { discoveryUrl: "https://op.example/.well-known/openid-configuration" });
  const fixed = await suiteConfig({
    config: { client: () => ({}), extra: { ekyc: { userinfo: {} } } },
    clients: new Clients(),
    issuer: "https://op.example",
    suite: "https://suite.example",
    discovery: {},
    variant: {},
  });
  assert.deepEqual(fixed.ekyc, { userinfo: {} });
});

test("a client is registered once per run for each name and method", async () => {
  const { createServer } = await import("node:http");
  const bodies = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(JSON.parse(body));
    res.writeHead(201).end(JSON.stringify({ client_id: `id-${bodies.length}` }));
  });
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const discovery = { issuer: "https://op.example", registration_endpoint: `http://127.0.0.1:${server.address().port}/` };
    const options = { config: {}, clients: new Clients(), issuer: "https://op.example", suite: "https://suite.example", discovery };
    const one = await suiteConfig({ ...options, variant: { client_auth_type: "client_secret_post" } });
    const two = await suiteConfig({ ...options, variant: { client_auth_type: "client_secret_post", response_type: "code" } });
    assert.deepEqual(bodies.map(({ client_name, token_endpoint_auth_method }) => [client_name, token_endpoint_auth_method]), [
      ["conformance client", "client_secret_post"],
      ["conformance client2", "client_secret_post"],
    ]);
    assert.equal(one.client_secret_post.client_id, one.client.client_id);
    assert.equal(two.client2.client_id, "id-2");
  } finally {
    server.close();
  }
});

test("deadline hints once, then gives up", async () => {
  const { deadline } = await import("../src/process.mjs");
  const warnings = [];
  const warn = console.warn;
  console.warn = (text) => warnings.push(text);
  try {
    await assert.rejects(
      deadline(new Promise(() => {}), "an origin", 0.2, { hint: "no origin yet", hintAfter: 0.05 }),
      /timed out after 0.2s waiting for an origin/,
    );
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(warnings, ["no origin yet"]);
  assert.equal(await deadline(Promise.resolve(1), "x", 1), 1);
});

test("requests name the runner and its version", async () => {
  const { createServer } = await import("node:http");
  const version = JSON.parse((await import("node:fs")).readFileSync(new URL("../package.json", import.meta.url))).version;
  assert.equal(userAgent, `oidc-conformance/${version} (+https://github.com/oidc-to/conformance)`);
  const server = createServer((req, res) => res.end(req.headers["user-agent"]));
  await new Promise((resolve) => server.listen(0, resolve));
  try {
    const res = await request(`http://127.0.0.1:${server.address().port}/`, { headers: { Accept: "text/plain" } });
    assert.equal(await res.text(), userAgent);
  } finally {
    server.close();
  }
});

test("throttled requests are retried after Retry-After, then given up on", async () => {
  const { createServer } = await import("node:http");
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    if (req.url === "/once" && calls > 1) return res.end("ok");
    res.writeHead(calls % 2 ? 429 : 503, { "Retry-After": "0" }).end();
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const warn = console.warn;
  console.warn = () => {};
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await request(`${base}/once`, { method: "POST", body: "{}" });
    assert.equal(await res.text(), "ok");
    assert.equal(calls, 2);
    calls = 0;
    assert.equal((await request(`${base}/always`, {}, { attempts: 3 })).status, 429);
    assert.equal(calls, 3);
  } finally {
    console.warn = warn;
    server.close();
  }
});

test("the config's command is the target only when the command line gives none", async () => {
  const remotes = [];
  const loaded = ({ remote }) => (remotes.push(remote), { command: "npm run dev", rotateKeys: remote ? undefined : () => {} });
  assert.deepEqual((await resolveTarget([], loaded)).target, { command: ["npm run dev"] });
  assert.ok((await resolveTarget([], loaded)).config.rotateKeys);
  assert.deepEqual((await resolveTarget(["https://op.example"], loaded)).target, { issuer: "https://op.example" });
  assert.deepEqual((await resolveTarget(["next", "dev"], loaded)).target, { command: ["next", "dev"] });
  assert.deepEqual(remotes, [false, false, true, false]);
  assert.deepEqual((await resolveTarget([], { command: ["npm", "run", "dev"] })).target, { command: ["npm", "run", "dev"] });
  await assert.rejects(resolveTarget([], {}), UsageError);
});

test("documents are served at the suite's address by path and query, and everything else is the suite's", async () => {
  const { createServer } = await import("node:http");
  const suite = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.writeHead(201, { "x-suite": "yes" }).end(`${req.method} ${req.url} ${req.headers["x-forwarded-proto"]} ${body}`);
  });
  await new Promise((resolve) => suite.listen(0, "127.0.0.1", resolve));
  const documents = {};
  const server = await serveDocuments(documents, suite.address().port);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const path = "/.well-known/oauth-protected-resource/callback";
    assert.equal((await fetch(`${base}${path}`)).status, 201);
    documents[path] = { resource: "https://suite.example/callback" };
    documents[`${path}?a=1`] = { resource: "https://suite.example/callback?a=1" };
    for (const url of [path, `${path}?a=1`]) {
      const res = await fetch(`${base}${url}`);
      assert.equal(res.headers.get("content-type"), "application/json");
      assert.deepEqual(await res.json(), documents[url]);
    }
    const posted = await fetch(`${base}/test/a/op?x=1`, {
      method: "POST",
      body: "form",
      headers: { "x-forwarded-proto": "https" },
    });
    assert.equal(posted.status, 201);
    assert.equal(posted.headers.get("x-suite"), "yes");
    assert.equal(await posted.text(), "POST /test/a/op?x=1 https form");
    suite.close();
    suite.closeAllConnections();
    assert.equal((await fetch(`${base}/api/runner/available`)).status, 502);
  } finally {
    server.close();
    suite.close();
  }
});

test("the config's documents know the issuer and the suite's callback", () => {
  const run = { issuer: "https://op.example", suite: "https://suite.example", discovery: {}, remote: false };
  const documents = ({ issuer, callback }) => ({ [new URL(callback).pathname]: { authorization_servers: [issuer] } });
  assert.deepEqual(suiteDocuments({ config: { alias: "op", documents }, ...run }), {
    "/test/a/op/callback": { authorization_servers: ["https://op.example"] },
  });
  assert.deepEqual(suiteDocuments({ config: {}, ...run }), {});
});

test("localHosts are this machine to the suite's server", () => {
  const ports = { server: 1, nginx: 2 };
  assert.doesNotMatch(composeOverride({ ports }), /extra_hosts/);
  assert.match(
    composeOverride({ ports, localHosts: ["idp.localhost", "other.localhost"] }),
    /  server:\n    extra_hosts:\n      - "idp\.localhost:host-gateway"\n      - "other\.localhost:host-gateway"\n    ports:\n/,
  );
});

test("the renderer leaves signals to the runner, which has the suite to stop first", async (t) => {
  const listeners = () => ["SIGINT", "SIGTERM"].map((signal) => process.listenerCount(signal));
  const before = listeners();
  const renderer = await startRenderer();
  if (!renderer) return t.skip("Chromium did not start");
  try {
    assert.deepEqual(listeners(), before);
  } finally {
    await renderer.browser().close();
  }
});
