"""Validate .github/workflows/*.yml parse as YAML before they reach Actions.

An invalid workflow file fails silently at trigger time (GitHub records a
zero-job "failure" run), which once let a broken cd.yml reach main and stall
every release: multi-line shell strings built inside YAML block scalars must
not contain column-0 lines. Run by ci.yml on every pull request and every
release, so a workflow edit can never merge without parsing.
"""

import glob
import sys

import yaml


def main():
    paths = sorted(glob.glob(".github/workflows/*.yml"))
    failures = 0
    for path in paths:
        try:
            with open(path, encoding="utf-8") as handle:
                yaml.safe_load(handle)
        except yaml.YAMLError as error:
            print(f"::error file={path}::Invalid workflow YAML: {error}")
            failures += 1
    if failures:
        sys.exit(1)
    print(f"workflow YAML OK ({len(paths)} file(s))")


if __name__ == "__main__":
    main()
