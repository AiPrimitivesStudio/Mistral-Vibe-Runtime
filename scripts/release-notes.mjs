// Extracts the itemized changes lines from a release range's commit messages.
//
// The commit policy (ci.yml commit-policy + cd.yml semver computation) makes
// commit messages the source of truth for release significance; this script
// reuses the same lines to build the release notes, so the GitHub release
// page shows exactly what shipped without any hand-written changelog.
// cd.yml pipes `git log --format='%B' <last-tag>..HEAD` into stdin; the
// matching lines print to stdout (newest first, git log order). A token-free
// range (direct pushes, release commits) prints nothing and the release
// notes fall back to the plain install instructions.
import { pathToFileURL } from "node:url";

// The changes-line contract from the commit policy:
// '- <type>(<scope>)?: <what> (SEMVER_MAJOR|MINOR|PATCH|NONE)' - one token
// per unit of work. SEMVER_NONE marks repo/pipeline infrastructure that
// never affects the published package: it does not bump the version (cd.yml)
// and never appears in release notes (excluded here on purpose).
const CHANGES_LINE =
  /^- (feat|fix|chore|docs|test|refactor|perf|ci|build|style)(\([a-z0-9._/-]+\))?: .+ \(SEMVER_(MAJOR|MINOR|PATCH)\)$/;

export function changesLines(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => CHANGES_LINE.test(line));
}

function main() {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (input += chunk));
  process.stdin.on("end", () => {
    const lines = changesLines(input);
    if (lines.length > 0) process.stdout.write(lines.join("\n") + "\n");
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
