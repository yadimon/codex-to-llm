import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

// Offline smoke for a published package: installs the exact version from npm into a
// fresh directory and checks it without credentials and without any model call.

const TARGETS = {
  core: "@yadimon/codex-to-llm",
  server: "@yadimon/codex-to-llm-server"
} as const;
type Target = keyof typeof TARGETS;

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

interface InstalledPackage {
  version: string;
  exports?: unknown;
  bin?: string | Record<string, string>;
}

interface StartedServer {
  url: string;
  close(): Promise<void>;
}

function fail(message: string): never {
  throw new Error(message);
}

function parseTarget(value: string | undefined): Target {
  if (value === "core" || value === "server") {
    return value;
  }
  return fail(`Usage: smoke-published-offline.ts <core|server>, received: ${value ?? "<none>"}`);
}

function readVersion(): string {
  const version = process.env.SMOKE_PUBLISHED_VERSION;
  if (!version || !EXACT_VERSION.test(version)) {
    return fail(
      `SMOKE_PUBLISHED_VERSION must be an exact version (for example 1.2.3), received: ${version ?? "<unset>"}`
    );
  }
  return version;
}

function runNpm(args: string[], cwd: string): string {
  if (process.platform === "win32") {
    return execFileSync("cmd.exe", ["/d", "/s", "/c", `npm ${args.join(" ")}`], {
      cwd,
      encoding: "utf8",
      stdio: "pipe"
    });
  }
  return execFileSync("npm", args, { cwd, encoding: "utf8", stdio: "pipe" });
}

function collectExportPaths(value: unknown, found: string[] = []): string[] {
  if (typeof value === "string") {
    if (value.startsWith("./")) {
      found.push(value);
    }
  } else if (value && typeof value === "object") {
    for (const nested of Object.values(value)) {
      collectExportPaths(nested, found);
    }
  }
  return found;
}

function readInstalled(packageDir: string): InstalledPackage {
  return JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")) as InstalledPackage;
}

function check(label: string, passed: boolean, detail: string): void {
  if (!passed) {
    fail(`${label} failed: ${detail}`);
  }
  console.log(`[smoke] ok: ${label}`);
}

async function smokeCore(packageDir: string, version: string): Promise<void> {
  const installed = readInstalled(packageDir);
  check("installed version", installed.version === version, `expected ${version}, got ${installed.version}`);

  const exportPaths = collectExportPaths(installed.exports);
  check("package.json#exports lists paths", exportPaths.length > 0, "no export paths found");
  for (const exportPath of exportPaths) {
    check(
      `export ${exportPath} exists`,
      fs.existsSync(path.join(packageDir, exportPath)),
      `${exportPath} is missing in the installed package`
    );
  }

  const entry = await import(pathToFileURL(path.join(packageDir, "dist", "index.js")).href) as Record<string, unknown>;
  check(
    "main entry imports and exports runPrompt",
    typeof entry.runPrompt === "function",
    `exports: ${Object.keys(entry).join(", ")}`
  );

  // The published CLI has no --version flag; --help is the only invocation that
  // exits without reading a prompt or calling a model.
  const binRelative = typeof installed.bin === "string" ? installed.bin : installed.bin?.["codex-to-llm"];
  check("bin entry declared", Boolean(binRelative), "no codex-to-llm bin in package.json");
  const help = execFileSync(process.execPath, [path.join(packageDir, binRelative as string), "--help"], {
    encoding: "utf8",
    stdio: "pipe"
  });
  check("CLI --help prints usage", help.includes("Usage:"), help);
}

async function smokeServer(packageDir: string, version: string): Promise<void> {
  const installed = readInstalled(packageDir);
  check("installed version", installed.version === version, `expected ${version}, got ${installed.version}`);

  const entry = await import(pathToFileURL(path.join(packageDir, "dist", "index.js")).href) as {
    startServer: (options: Record<string, unknown>) => Promise<StartedServer>;
  };

  const started = await entry.startServer({ host: "127.0.0.1", port: 0, mockMode: true });
  try {
    console.log(`[smoke] server up at ${started.url} (mockMode)`);

    const health = await fetch(`${started.url}/healthz`);
    check("GET /healthz", health.status === 200, `status ${health.status}`);

    const models = await fetch(`${started.url}/v1/models`);
    check("GET /v1/models", models.status === 200, `status ${models.status}`);
    const modelsJson = (await models.json()) as { data?: Array<{ id: string }> };
    const model = modelsJson.data?.[0]?.id;
    check("GET /v1/models lists a model", Boolean(model), JSON.stringify(modelsJson));

    const response = await fetch(`${started.url}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: "offline smoke" })
    });
    const body = await response.text();
    check("POST /v1/responses", response.status === 200, `status ${response.status}: ${body}`);
  } finally {
    await started.close();
  }
}

async function main(): Promise<void> {
  const target = parseTarget(process.argv[2]);
  const version = readVersion();
  const packageName = TARGETS[target];

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `smoke-offline-${target}-`));
  console.log(`[smoke] tmp: ${tmpDir}`);
  try {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: `smoke-offline-${target}`, private: true, type: "module" }, null, 2)
    );
    console.log(`[smoke] installing ${packageName}@${version}...`);
    runNpm(["install", "--no-audit", "--no-fund", `${packageName}@${version}`], tmpDir);

    const packageDir = path.join(tmpDir, "node_modules", ...packageName.split("/"));
    if (target === "core") {
      await smokeCore(packageDir, version);
    } else {
      await smokeServer(packageDir, version);
    }
    console.log(`[smoke] ${packageName}@${version} OK`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch(error => {
  console.error("[smoke] FAILED:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
