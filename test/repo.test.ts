import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const repoRoot = process.cwd();
const executableFixtures = ["packages/codex-to-llm/test/fixtures/fake-codex.mjs"];
const rootPackageJson = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")
) as {
  private: boolean;
  workspaces: string[];
  scripts: Record<string, string>;
};
const publishWorkflow = fs.readFileSync(
  path.join(repoRoot, ".github", "workflows", "publish.yml"),
  "utf8"
);
const ciWorkflow = fs.readFileSync(
  path.join(repoRoot, ".github", "workflows", "ci.yml"),
  "utf8"
);
const releaseScript = fs.readFileSync(path.join(repoRoot, "scripts", "release-workspace.ts"), "utf8");
const workspaceTestScript = fs.readFileSync(
  path.join(repoRoot, "scripts", "run-workspace-tests.ts"),
  "utf8"
);
const healthCheck = fs.readFileSync(path.join(repoRoot, "health-check.md"), "utf8");
const lockfile = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "package-lock.json"), "utf8")
) as {
  packages: Record<string, { version?: string; dependencies?: Record<string, string> }>;
};
const corePackageJson = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "packages", "codex-to-llm", "package.json"), "utf8")
) as { version: string };
const serverPackageJson = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "packages", "codex-to-llm-server", "package.json"), "utf8")
) as {
  version: string;
  dependencies: Record<string, string>;
};

test("root package.json keeps workspace verification wired through npm test", () => {
  assert.equal(rootPackageJson.private, true);
  assert.deepEqual(rootPackageJson.workspaces, ["packages/*"]);
  assert.equal(rootPackageJson.scripts["test:repo"], "tsx ./scripts/run-root-node-tests.ts");
  assert.equal(
    rootPackageJson.scripts.test,
    "npm run test:repo && tsx ./scripts/run-workspace-tests.ts"
  );
  assert.equal(rootPackageJson.scripts.verify, "npm run lint && npm run typecheck && npm test && npm run build");
  // The publish rehearsal is deliberately not part of check: from npm 11 on
  // `npm publish --dry-run` refuses an already published version, so it only belongs
  // where the version is new, in the release script and the publish workflow.
  assert.equal(rootPackageJson.scripts.check, "npm run verify && npm run pack");
});

test("root test runner fails the process when a test fails", () => {
  const runnerScript = fs.readFileSync(
    path.join(repoRoot, "scripts", "run-root-node-tests.ts"),
    "utf8"
  );
  assert.match(runnerScript, /stream\.on\("test:fail", \(\) => \{\s*process\.exitCode = 1;/);
  assert.doesNotMatch(runnerScript, /stream\.on\("done"/);
});

test("workspace test runner covers both published workspaces and both e2e paths", () => {
  assert.match(workspaceTestScript, /@yadimon\/codex-to-llm/);
  assert.match(workspaceTestScript, /@yadimon\/codex-to-llm-server/);
  assert.match(workspaceTestScript, /run", "test"/);
  assert.match(workspaceTestScript, /run", "e2e"/);
});

test("CI workflow verifies supported node versions and Docker flow", () => {
  assert.match(ciWorkflow, /name: CI/);
  assert.match(ciWorkflow, /-\s+22/);
  assert.match(ciWorkflow, /-\s+24/);
  assert.match(ciWorkflow, /name: Test repository rules/);
  assert.match(ciWorkflow, /npm run test:repo/);
  assert.match(ciWorkflow, /name: Test core package/);
  assert.match(ciWorkflow, /name: Test server package/);
  assert.match(ciWorkflow, /name: Core e2e/);
  assert.match(ciWorkflow, /name: Server e2e/);
  assert.match(ciWorkflow, /name: Pack core package/);
  assert.match(ciWorkflow, /name: Pack server package/);
  // No publish rehearsal in the per-commit gate; it would fail on every commit whose
  // version is already published once the runner uses npm 11.
  assert.doesNotMatch(ciWorkflow, /publish:dry-run/);
  assert.match(ciWorkflow, /docker:/);
  assert.match(ciWorkflow, /npm run test:docker/);
});

test("publish workflow keeps trusted publishing and package-specific tag guards", () => {
  assert.match(publishWorkflow, /workflow_dispatch:/);
  assert.match(publishWorkflow, /codex-to-llm-v\*/);
  assert.match(publishWorkflow, /codex-to-llm-server-v\*/);
  assert.match(publishWorkflow, /id-token: write/);
  assert.match(publishWorkflow, /name: Pack core package/);
  assert.match(publishWorkflow, /name: Publish core package dry run/);
  assert.match(publishWorkflow, /name: Pack server package/);
  assert.match(publishWorkflow, /name: Publish server package dry run/);
  assert.match(publishWorkflow, /npm run publish:dry-run --workspace @yadimon\/codex-to-llm/);
  assert.match(publishWorkflow, /npm run publish:dry-run --workspace @yadimon\/codex-to-llm-server/);
  assert.match(publishWorkflow, /npm publish --workspace @yadimon\/codex-to-llm/);
  assert.match(publishWorkflow, /npm publish --workspace @yadimon\/codex-to-llm-server/);
  assert.match(publishWorkflow, /Verify tag matches core package version/);
  assert.match(publishWorkflow, /Verify tag matches server package version/);
});

test("release script keeps annotated tags, explicit pushes, and cascades core releases into server patch releases", () => {
  assert.match(releaseScript, /Working tree must be clean before creating a release commit/);
  assert.match(releaseScript, /runNpm\(\["run", "check"\]\)/);
  assert.match(releaseScript, /runNpm\(\["install", "--package-lock-only", "--ignore-scripts"\]\)/);
  assert.match(
    releaseScript,
    /runNpm\(\["run", "publish:dry-run", "--workspace", releaseTarget\.workspaceName\]\)/
  );
  assert.match(
    releaseScript,
    /refreshWorkspaceLockfile\(\);\s*rehearsePublish\(releaseTargets\);\s*runGit\(\["add"/
  );
  assert.match(releaseScript, /return \[\s*createReleaseTarget\(CORE_WORKSPACE, releaseBumpType, releaseTagPrefix\),/);
  assert.match(releaseScript, /createReleaseTarget\(SERVER_WORKSPACE, "patch", "codex-to-llm-server"\)/);
  assert.match(releaseScript, /runGit\(\["tag", "-a", tagName, "-m", `Release \$\{tagName\}`\]\)/);
  assert.match(releaseScript, /runGit\(\["push", "origin", "HEAD", \.\.\.tagNames\]\)/);
  assert.match(releaseScript, /return `chore\(release\): \$\{summary\}`/);
  assert.match(releaseScript, /"@yadimon\/codex-to-llm": `\^\$\{corePackageJson\.version\}`/);
});

test("lockfile stays aligned with workspace package versions and server dependency", () => {
  assert.equal(lockfile.packages["packages/codex-to-llm"]?.version, corePackageJson.version);
  assert.equal(lockfile.packages["packages/codex-to-llm-server"]?.version, serverPackageJson.version);
  assert.equal(
    lockfile.packages["packages/codex-to-llm-server"]?.dependencies?.["@yadimon/codex-to-llm"],
    serverPackageJson.dependencies["@yadimon/codex-to-llm"]
  );
});

test("health-check artifacts exist and document the mandatory health commands", () => {
  assert.match(healthCheck, /HC-AUTO-001/);
  assert.match(healthCheck, /`git status --short`/);
  assert.match(healthCheck, /`npm run verify`/);
  assert.match(healthCheck, /`npm run check`/);
  assert.match(healthCheck, /`npm run test:docker`/);
  assert.match(healthCheck, /HC-EXT-001/);
  assert.match(healthCheck, /HC-EXT-002/);
});

test("shebang fixtures stay tracked as executable so Linux CI can run them directly", () => {
  for (const fixture of executableFixtures) {
    const firstLine = fs.readFileSync(path.join(repoRoot, fixture), "utf8").split("\n")[0];
    assert.equal(firstLine, "#!/usr/bin/env node", `${fixture} must start with a node shebang`);
    const indexEntry = execFileSync("git", ["ls-files", "--stage", "--", fixture], {
      cwd: repoRoot,
      encoding: "utf8"
    }).trim();
    assert.match(
      indexEntry,
      /^100755 /,
      `${fixture} must be tracked with mode 100755, got: ${indexEntry || "<untracked>"}`
    );
  }
});

function runOfflineSmoke(target: string, version: string | undefined) {
  const env = { ...process.env };
  delete env.SMOKE_PUBLISHED_VERSION;
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx/esm", path.join(repoRoot, "scripts", "smoke-published-offline.ts"), target],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: version === undefined ? env : { ...env, SMOKE_PUBLISHED_VERSION: version }
    }
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test("offline published smoke rejects a missing SMOKE_PUBLISHED_VERSION", () => {
  const result = runOfflineSmoke("core", undefined);
  assert.equal(result.status, 1);
  assert.match(result.output, /SMOKE_PUBLISHED_VERSION must be an exact version/);
});

test("offline published smoke rejects a version tag such as latest", () => {
  const result = runOfflineSmoke("core", "latest");
  assert.equal(result.status, 1);
  assert.match(result.output, /SMOKE_PUBLISHED_VERSION must be an exact version/);
});
