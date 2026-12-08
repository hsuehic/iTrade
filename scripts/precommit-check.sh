#!/usr/bin/env bash
# Pre-commit quality gate: static analysis + tests for changed TS and Dart code.
# Usage: scripts/precommit-check.sh [--all]   (default: only areas with changes)
set -u
export PATH=/opt/flutter-sdk/flutter/bin:$PATH
cd "$(git rev-parse --show-toplevel)"
ALL=${1:-}
CHANGED=$( (git diff --name-only HEAD; git ls-files --others --exclude-standard) | sort -u)
has() { [ "$ALL" = "--all" ] || echo "$CHANGED" | grep -qE "$1"; }
FAIL=0
step() { echo; echo "▶ $*"; }
run() { "$@" || { echo "❌ FAILED: $*"; FAIL=1; }; }

if has '^(packages/|apps/web/|apps/console/).*\.(ts|tsx|json)$'; then
  TS=$(echo "$CHANGED" | grep -E '\.(ts|tsx)$' | grep -v '^apps/mobile/' | xargs -r ls 2>/dev/null)
  [ -n "$TS" ] && { step "ESLint (changed TS)"; run npx eslint $TS; }
  if has '^packages/'; then
    step "Build shared packages"; run pnpm --filter @itrade/utils --filter @itrade/core --filter @itrade/data-manager build >/dev/null
    step "data-manager tests"; run pnpm --filter @itrade/data-manager test
  fi
  if has '^apps/console/|^packages/'; then
    step "console tsc"
    OUT=$(cd apps/console && npx tsc --noEmit -p tsconfig.json 2>&1 | grep -v 'src/unit\|\.test\.ts')
    [ -n "$OUT" ] && { echo "$OUT"; FAIL=1; echo "❌ console tsc"; }
  fi
  if has '^apps/web/|^packages/'; then
    step "web tsc (errors in changed files)"
    OUT=$(cd apps/web && npx tsc --noEmit -p tsconfig.json 2>&1 | grep -F -f <(echo "$CHANGED" | sed 's#^apps/web/##') 2>/dev/null)
    [ -n "$OUT" ] && { echo "$OUT"; FAIL=1; echo "❌ web tsc"; }
    step "web tests"; run bash -c 'cd apps/web && npx vitest run'
  fi
fi

# Rule: any change to mobile app code requires a pubspec version bump.
if echo "$CHANGED" | grep -qE '^apps/mobile/(lib|assets|test|android|ios)/'; then
  if ! git diff HEAD -- apps/mobile/pubspec.yaml | grep -qE '^\+version:'; then
    echo "❌ apps/mobile changed but pubspec.yaml version was not bumped"; FAIL=1
  fi
fi

if has '^apps/mobile/.*\.dart$|^apps/mobile/pubspec.yaml$'; then
  command -v flutter >/dev/null || { echo "❌ flutter not found"; exit 1; }
  cd apps/mobile
  for f in .env .env.production .env.development; do [ -f $f ] || printf 'API_BASE_URL=https://example.invalid\n' > $f; done
  step "flutter pub get"; run flutter pub get >/dev/null
  step "flutter analyze (any error fails; warnings fail only in changed files)"
  AN=$(flutter analyze --no-fatal-infos --no-fatal-warnings 2>&1)
  echo "$AN" | tail -1
  if echo "$AN" | grep -qE '^\s+error '; then echo "$AN" | grep -E '^\s+error '; FAIL=1; echo "❌ dart errors"; fi
  DART_CHANGED=$(echo "$CHANGED" | grep '^apps/mobile/.*\.dart$' | sed 's#^apps/mobile/##')
  if [ -n "$DART_CHANGED" ]; then
    W=$(echo "$AN" | grep -E '^\s+warning ' | grep -F -f <(echo "$DART_CHANGED"))
    [ -n "$W" ] && { echo "$W"; FAIL=1; echo "❌ dart warnings in changed files"; }
  fi
  step "flutter test"; run flutter test
  cd ../..
fi

echo; [ $FAIL -eq 0 ] && echo "✅ all checks passed" || echo "❌ checks failed"
exit $FAIL
