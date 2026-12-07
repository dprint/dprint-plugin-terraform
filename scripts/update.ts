/**
 * Checks for an HCL (github.com/hashicorp/hcl/v2) update. When there is one, it
 * bumps the dependency and runs the checks, but doesn't commit anything. It's
 * run locally by the daily maintenance automation, which does any fixing, the
 * review, the PR and the release itself.
 *
 * It also checks that the `tofu fmt` logic ported to internal/tofufmt/fmt.go
 * is the same in the latest OpenTofu release, and fails when it isn't, since
 * that has to be ported by hand. The HCL update is still made first, so a
 * pending port doesn't hold it up.
 */
import { $, semver } from "automation";
import { checkOpenTofuFmt } from "./opentofu.ts";

const modulePath = "github.com/hashicorp/hcl/v2";
const rootDirPath = $.path(import.meta.dirname!).parentOrThrow();
const goModPath = rootDirPath.join("go.mod");

const checksPassed = await updateHcl();

$.logStep("Checking the ported OpenTofu formatting logic...");
const openTofuError = await checkOpenTofuFmt();
if (openTofuError != null) {
  throw new Error(openTofuError);
}
$.log("The ported OpenTofu formatting logic is up to date.");
if (!checksPassed) {
  Deno.exit(1);
}

/** Returns whether the checks passed, which they do when there's no update. */
async function updateHcl() {
  const currentVersion = getGoModVersion();
  $.logStep("Getting latest version...");
  const latestVersion = await getLatestVersion();
  if (semver.compare(semver.parse(currentVersion), semver.parse(latestVersion)) >= 0) {
    $.log("No new HCL update found.");
    return true;
  }

  $.log(`Found new version: ${currentVersion} -> ${latestVersion}`);
  const isPatchBump = semver.parse(currentVersion).major === semver.parse(latestVersion).major
    && semver.parse(currentVersion).minor === semver.parse(latestVersion).minor;
  $.logStep("Updating go.mod...");
  // this also raises the go directive when the new version needs a newer Go
  await $`go get ${modulePath}@v${latestVersion}`.cwd(rootDirPath);
  await $`go mod tidy`.cwd(rootDirPath);

  // the plugin has no options to keep in sync with HCL, and the checks compare
  // the output with `tofu fmt` when `tofu` is on the path. Fixing a failure, and
  // the commit, PR and release are done by the maintenance automation that runs
  // this script.
  $.logStep("Running checks (vet + test + wasm build)...");
  const checks = await runChecks();
  const summary = `Updated hcl ${currentVersion} -> ${latestVersion} (${isPatchBump ? "patch" : "minor"}).`;
  if (!checks.passed) {
    $.log(checks.output);
    $.logError(`${summary} Checks failed.`);
    return false;
  }
  $.log(`${summary} Checks passed.`);
  return true;
}

// the wasm build is included because that is what actually ships, and TinyGo
// can fail on code that the Go compiler accepts. `inheritPiped` +
// `captureCombined` streams the output live while also capturing it, so a
// failure can be printed again with the summary.
async function runChecks(): Promise<{ passed: boolean; output: string }> {
  const results = [];
  for (const command of checkCommands()) {
    results.push(await capture(command()));
  }
  const failures = results.filter((r) => r.code !== 0);
  return {
    passed: failures.length === 0,
    output: failures.map((r) => r.combined).join("\n\n"),
  };
}

function capture(command: ReturnType<typeof $>) {
  return command
    .stdout("inheritPiped")
    .stderr("inheritPiped")
    .captureCombined()
    .noThrow();
}

// a function (not a top-level const) so it is hoisted -- `runChecks` is called
// before a const declared down here would be initialized.
function checkCommands() {
  return [
    () => $`go vet ./...`.cwd(rootDirPath),
    () => $`go test ./...`.cwd(rootDirPath),
    () => $`deno run -A ./scripts/build.ts`.cwd(rootDirPath),
  ];
}

function getGoModVersion() {
  const match = goModPath.readTextSync().match(/^\s*github\.com\/hashicorp\/hcl\/v2 v(\S+)$/m);
  const version = match?.[1];
  if (version == null) {
    throw new Error(`Could not find ${modulePath} version in go.mod.`);
  }
  $.logLight(`Found ${modulePath} version in go.mod:`, version);
  return version;
}

async function getLatestVersion() {
  const data = await $.request(`https://proxy.golang.org/${modulePath}/@latest`)
    .json<{ Version?: string }>();
  const version = data.Version?.replace(/^v/, "");
  if (version == null) {
    throw new Error(`Could not find the latest version of ${modulePath} on the Go module proxy.`);
  }
  $.logLight(`Latest ${modulePath} version:`, version);
  return version;
}
