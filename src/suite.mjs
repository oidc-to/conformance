import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { serveDocuments } from "./documents.mjs";
import { alive, deadline, poll, request, run, step, tunnel } from "./process.mjs";

export const tag = process.env.CONFORMANCE_IMAGE_TAG || "release-v5.3.3";
// Kept between runs, as GitHub's cache does: the plan catalogue and the images, per tag.
const cacheDir = process.env.CONFORMANCE_CACHE;
// The suite's default base URL: its nginx, which resolves to 127.0.0.1 and is not published here.
const unpublished = "https://localhost.emobix.co.uk:8443";
// A project per run, named for the runner's pid so a later run can tell a crashed one's leftovers.
const projectPattern = /^oidc-conformance-(\d+)-[0-9a-f]+$/;

// A port on 127.0.0.1 that nothing is listening on.
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// The compose file over the suite's own. localHosts are this machine to the server, whose browser signs in.
export function composeOverride({ ports, localHosts = [] }) {
  const lines = [
    "services:",
    // Mongo's bind-mounted data dir fails to reopen on macOS; each run starts empty.
    "  mongodb:",
    "    volumes: !reset []",
    // Fixed host ports would collide with another run's.
    "  nginx:",
    "    ports: !override",
    `      - "127.0.0.1:${ports.nginx}:8443"`,
    "  server:",
    ...(localHosts.length ? ["    extra_hosts:", ...localHosts.map((host) => `      - "${host}:host-gateway"`)] : []),
    "    ports:",
    `      - "127.0.0.1:${ports.server}:8080"`,
  ];
  return `${lines.join("\n")}\n`;
}

export class Suite {
  constructor(work) {
    this.work = work;
    this.dir = join(work, "suite");
    this.venv = join(work, "venv");
    this.project = `oidc-conformance-${process.pid}-${randomBytes(3).toString("hex")}`;
    this.public = undefined;
    // JSON to serve at the public address beside the suite, by path and query, when open is told to.
    this.documents = {};
  }

  // The base URL the suite writes into everything it hosts and hands the OP.
  get url() {
    return this.public ?? unpublished;
  }

  // The suite's nginx on this machine, for the runner. The suite refuses plain http that no proxy
  // marked as https; localhost.emobix.co.uk resolves to 127.0.0.1, under a self-signed certificate.
  get api() {
    return `https://localhost.emobix.co.uk:${this.ports.nginx}`;
  }

  // Projects of runs whose runner is gone.
  async removeLeftovers() {
    const projects = JSON.parse(
      execFileSync("docker", ["compose", "ls", "-a", "--format", "json"], { encoding: "utf8" }) || "[]",
    );
    for (const { Name } of projects) {
      const pid = Number(Name.match(projectPattern)?.[1]);
      if (!pid || alive(pid)) continue;
      step(`Removing ${Name}, left by a run that is gone…`);
      await run("docker", ["compose", "-p", Name, "down", "-v"]).catch(() => {});
    }
  }

  async download() {
    // run-test-plan.py loads client certificates from here and fails if it is missing.
    mkdirSync(join(this.dir, "certs-keys"), { recursive: true });
    step(`Downloading suite ${tag}…`);
    const raw = `https://gitlab.com/openid/conformance-suite/-/raw/${tag}`;
    const files = {
      "docker-compose-prebuilt.yml": `${raw}/docker-compose-prebuilt.yml`,
      "run-test-plan.py": `${raw}/scripts/run-test-plan.py`,
      "conformance.py": `${raw}/scripts/conformance.py`,
      "test_plan_parser.py": `${raw}/scripts/test_plan_parser.py`,
      "requirements.txt": `${raw}/scripts/requirements.txt`,
    };
    for (const [name, url] of Object.entries(files)) {
      await run("curl", ["-fsSLo", join(this.dir, name), url]);
    }
  }

  async install() {
    step("Installing runner requirements…");
    if (!existsSync(this.venv)) await run("python3", ["-m", "venv", this.venv]);
    await run(join(this.venv, "bin/pip"), [
      "install",
      "-q",
      "--disable-pip-version-check",
      "-r",
      join(this.dir, "requirements.txt"),
    ]);
  }

  // Starts the suite. With publish, it is on a public https address first, so the OP can fetch
  // the request_uri, sector_identifier_uri and jwks_uri documents it hosts.
  async start(options) {
    await this.open(options);
    return this.boot();
  }

  // Everything up to starting the containers, which need the suite's public address.
  async open({ publish, servesDocuments = false, localHosts }) {
    await this.download();
    // The images arrive while the runner installs and the tunnel opens.
    this.pulled = this.images();
    this.pulled.catch(() => {});
    await this.install();
    await this.removeLeftovers();
    this.ports = { server: await freePort(), nginx: await freePort() };
    if (publish) {
      step("Opening the suite's tunnel…");
      // To the server itself: the tunnel marks its requests as https.
      let port = this.ports.server;
      if (servesDocuments) {
        this.documentServer = await serveDocuments(this.documents, port);
        ({ port } = this.documentServer.address());
      }
      const origin = `http://localhost:${port}`;
      ({ origin: this.public } = await deadline(tunnel(origin), "the suite's tunnel", 120));
      step(`Suite tunnel: ${this.public}`);
    }
    this.publish = publish;
    this.localHosts = localHosts;
  }

  // Starts the containers once, resolving when the suite answers.
  boot() {
    this.booted ??= (async () => {
      writeFileSync(join(this.dir, "compose.override.yml"), composeOverride(this));
      step("Waiting for the suite's images…");
      await this.pulled;
      step(`Starting the suite (docker compose -p ${this.project})…`);
      this.started = true;
      await this.compose("up", "-d");
      step("Waiting for the suite…");
      await poll("the conformance suite", 300, async () => this.status("runner/available") === "200");
      if (this.publish) {
        await poll("the conformance suite through its tunnel", 120, async () => {
          const res = await request(`${this.public}/api/runner/available`);
          return res.ok;
        });
      }
      step("Suite ready");
    })();
    return this.booted;
  }

  // Every plan as /api/plan/available lists it, from the cache when it has this tag's.
  async catalogue() {
    const file = cacheDir && join(cacheDir, `catalogue-${tag}.json`);
    if (file && existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
    await (this.booted ?? this.start({ publish: false }));
    const catalogue = this.get("plan/available");
    if (file) {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(file, JSON.stringify(catalogue));
    }
    return catalogue;
  }

  async stop() {
    this.documentServer?.close();
    this.documentServer?.closeAllConnections();
    await this.saving?.catch((error) => console.error(`The suite's images were not cached: ${error.message}`));
    if (!this.started) return;
    step("Stopping the suite…");
    // The server ignores SIGTERM, and the volumes go with it.
    return this.compose("down", "-v", "-t", "1");
  }

  // The images from the cache, else pulled and, with a cache, saved to it.
  async images() {
    const file = cacheDir && join(cacheDir, `images-${tag}.tar`);
    if (file && existsSync(file)) {
      step("Loading the suite's images from the cache…");
      return run("docker", ["load", "-q", "-i", file]);
    }
    step("Pulling the suite's images…");
    await this.compose(["docker-compose-prebuilt.yml"], "pull", "-q");
    if (file) this.saving = this.saveImages(file);
  }

  async saveImages(file) {
    const images = execFileSync(
      "docker",
      ["compose", "-f", join(this.dir, "docker-compose-prebuilt.yml"), "config", "--images"],
      { encoding: "utf8", env: { ...process.env, IMAGE_TAG: tag, BASE_URL: this.url } },
    )
      .split("\n")
      .filter(Boolean);
    mkdirSync(cacheDir, { recursive: true });
    await run("docker", ["save", "-o", `${file}.partial`, ...images]);
    renameSync(`${file}.partial`, file);
  }

  compose(...args) {
    const files = Array.isArray(args[0]) ? args.shift() : ["docker-compose-prebuilt.yml", "compose.override.yml"];
    return run(
      "docker",
      ["compose", "-p", this.project, ...files.flatMap((file) => ["-f", join(this.dir, file)]), ...args],
      { env: { ...process.env, IMAGE_TAG: tag, BASE_URL: this.url } },
    );
  }

  status(path) {
    return execFileSync("curl", ["-sko", "/dev/null", "-w", "%{http_code}", `${this.api}/api/${path}`], {
      encoding: "utf8",
    });
  }

  get(path) {
    return JSON.parse(execFileSync("curl", ["-skf", `${this.api}/api/${path}`], { encoding: "utf8" }));
  }

  post(path, body, type = "application/json") {
    const args = ["-skf", "-X", "POST", `${this.api}/api/${path}`];
    if (body) args.push("-H", `Content-Type: ${type}`, "--data-binary", "@-");
    return JSON.parse(execFileSync("curl", args, { encoding: "utf8", input: body }));
  }
}
