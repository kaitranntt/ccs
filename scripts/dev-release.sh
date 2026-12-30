#!/bin/bash
# Dev Release Script
# Calculates version based on current stable, not semantic-release's predicted next version.
# Pattern: {stable}-dev.{N} where N increments for each dev release.
#
# Example:
#   main at v6.7.1 → dev releases: 6.7.1-dev.1, 6.7.1-dev.2, ...
#   main releases v6.7.2 → dev releases: 6.7.2-dev.1, 6.7.2-dev.2, ...

set -euo pipefail

# Colors for output (respects NO_COLOR)
if [[ -z "${NO_COLOR:-}" ]] && [[ -t 1 ]]; then
  RED='\033[0;31m'
  GREEN='\033[0;32m'
  YELLOW='\033[1;33m'
  NC='\033[0m'
else
  RED=''
  GREEN=''
  YELLOW=''
  NC=''
fi

log_info() { echo -e "${GREEN}[i]${NC} $1"; }
log_warn() { echo -e "${YELLOW}[!]${NC} $1"; }
log_error() { echo -e "${RED}[X]${NC} $1"; }

# Ensure we have the latest tags and branch refs
git fetch --tags origin main dev

# Get latest stable tag from main (exclude prereleases like -dev, -beta, -rc)
# Match only clean semver tags: vX.Y.Z
STABLE_TAG=$(git tag -l "v[0-9]*.[0-9]*.[0-9]" --merged origin/main --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -1 || echo "")

if [ -z "$STABLE_TAG" ]; then
  log_warn "No stable tags found on main, defaulting to v0.0.0"
  STABLE_TAG="v0.0.0"
fi

STABLE=${STABLE_TAG#v}
PACKAGE_NAME=$(jq -r '.name' package.json)
CURRENT_VERSION=$(jq -r '.version' package.json)
HEAD_COMMIT=$(git rev-parse HEAD)
ORIGIN_DEV_COMMIT=$(git rev-parse origin/dev)
HEAD_SUBJECT=$(git log -1 --pretty=%s 2>/dev/null || echo "")
DEV_VERSION_REGEX="^${STABLE//./\\.}-dev\\.[0-9]+$"
CURRENT_RELEASE_SUBJECT="chore(release): ${CURRENT_VERSION}"
LEGACY_CURRENT_RELEASE_SUBJECT="${CURRENT_RELEASE_SUBJECT} [skip ci]"
PREVIOUS_DEV_TAG=""
RECOVERY_MODE=false

log_info "Current stable version: ${STABLE}"

# Defer cleanly if origin/dev moved ahead while build/test steps were running
if [[ "$HEAD_COMMIT" != "$ORIGIN_DEV_COMMIT" ]] && git merge-base --is-ancestor "$HEAD_COMMIT" "$ORIGIN_DEV_COMMIT" 2>/dev/null; then
  log_warn "origin/dev advanced (${HEAD_COMMIT:0:8} -> ${ORIGIN_DEV_COMMIT:0:8}); skipping superseded dev release"
  echo "released=false" >> "${GITHUB_OUTPUT:-/dev/null}"
  exit 0
fi

if [[ "$CURRENT_VERSION" =~ $DEV_VERSION_REGEX ]] && { [[ "$HEAD_SUBJECT" == "$CURRENT_RELEASE_SUBJECT" ]] || [[ "$HEAD_SUBJECT" == "$LEGACY_CURRENT_RELEASE_SUBJECT" ]]; }; then
  VERSION="$CURRENT_VERSION"
  CURRENT_TAG="v${VERSION}"
  PREVIOUS_DEV_TAG=$(git tag -l "v${STABLE}-dev.*" --sort=-v:refname | grep -vx "$CURRENT_TAG" | head -1 || echo "")
  RECOVERY_MODE=true
  log_warn "Recovery mode for ${VERSION}"

  if git rev-parse "${CURRENT_TAG}" >/dev/null 2>&1; then
    TAG_COMMIT=$(git rev-parse "${CURRENT_TAG}^{commit}")
    if [[ "$TAG_COMMIT" != "$HEAD_COMMIT" ]]; then
      log_error "Tag ${CURRENT_TAG} exists but does not point to HEAD"
      exit 1
    fi
    log_info "Reusing existing tag ${CURRENT_TAG}"
  else
    git tag "${CURRENT_TAG}"
    log_warn "Recreated missing tag ${CURRENT_TAG} on release commit"
  fi
else
  # Find latest dev tag for this stable version
  LATEST_DEV=$(git tag -l "v${STABLE}-dev.*" --sort=-v:refname | head -1 || echo "")
  PREVIOUS_DEV_TAG="$LATEST_DEV"

  MAX_DEV_NUM=0
  if [ -n "$LATEST_DEV" ]; then
    GIT_DEV_NUM=$(echo "$LATEST_DEV" | sed 's/.*dev\.\([0-9]*\)/\1/')
    if [[ "$GIT_DEV_NUM" =~ ^[0-9]+$ ]] && [ "$GIT_DEV_NUM" -gt "$MAX_DEV_NUM" ]; then
      MAX_DEV_NUM="$GIT_DEV_NUM"
    fi
  fi

  # Also check published npm versions so untagged npm publishes are never reused
  LATEST_NPM_DEV=$(npm view "${PACKAGE_NAME}" versions --json 2>/dev/null | \
    jq -r --arg prefix "${STABLE}-dev." 'if type == "array" then .[] elif type == "string" then . else empty end | select(startswith($prefix)) | ltrimstr($prefix)' 2>/dev/null | \
    grep -E '^[0-9]+$' | sort -n | tail -1 || echo "")
  if [ -n "$LATEST_NPM_DEV" ] && [ "$LATEST_NPM_DEV" -gt "$MAX_DEV_NUM" ]; then
    MAX_DEV_NUM="$LATEST_NPM_DEV"
  fi

  # Also check package.json in case a prior release commit landed without a tag
  if [[ "$CURRENT_VERSION" =~ $DEV_VERSION_REGEX ]]; then
    PKG_DEV_NUM="${CURRENT_VERSION##*-dev.}"
    if [[ "$PKG_DEV_NUM" =~ ^[0-9]+$ ]] && [ "$PKG_DEV_NUM" -gt "$MAX_DEV_NUM" ]; then
      MAX_DEV_NUM="$PKG_DEV_NUM"
    fi
  fi

  DEV_NUM=$((MAX_DEV_NUM + 1))
  while git rev-parse "v${STABLE}-dev.${DEV_NUM}" >/dev/null 2>&1 || npm view "${PACKAGE_NAME}@${STABLE}-dev.${DEV_NUM}" version >/dev/null 2>&1; do
    log_warn "Version ${STABLE}-dev.${DEV_NUM} already exists, advancing"
    DEV_NUM=$((DEV_NUM + 1))
  done

  if [ "$MAX_DEV_NUM" -eq 0 ]; then
    log_info "No existing dev versions for ${STABLE}, starting at dev.${DEV_NUM}"
  else
    log_info "Highest existing dev number: ${MAX_DEV_NUM}, incrementing to dev.${DEV_NUM}"
  fi

  VERSION="${STABLE}-dev.${DEV_NUM}"
  CURRENT_TAG="v${VERSION}"
  log_info "New version: ${VERSION}"

  # Update package.json
  npm version "$VERSION" --no-git-tag-version
  log_info "Updated package.json to ${VERSION}"

  # Configure git for GitHub Actions
  git config user.name "github-actions[bot]"
  git config user.email "github-actions[bot]@users.noreply.github.com"

  # Commit version change
  git add package.json
  git commit -m "chore(release): ${VERSION}"
  log_info "Created release commit"
fi

# Push release commit to dev BEFORE npm publish so concurrent merges fail before burning an npm version
if git merge-base --is-ancestor HEAD origin/dev >/dev/null 2>&1; then
  log_info "origin/dev already contains release commit"
else
  if ! git push origin HEAD:dev; then
    if git fetch origin dev 2>/dev/null; then
      NEW_ORIGIN_DEV=$(git rev-parse origin/dev)
      if [[ "$HEAD_COMMIT" != "$NEW_ORIGIN_DEV" ]] && git merge-base --is-ancestor "$HEAD_COMMIT" "$NEW_ORIGIN_DEV" 2>/dev/null; then
        log_warn "origin/dev advanced concurrently before push (${HEAD_COMMIT:0:8} -> ${NEW_ORIGIN_DEV:0:8}); skipping superseded dev release"
        echo "released=false" >> "${GITHUB_OUTPUT:-/dev/null}"
        exit 0
      fi
    fi
    log_error "Failed to push release commit to origin/dev"
    exit 1
  fi
  log_info "Pushed release commit to origin/dev"
fi

if npm view "${PACKAGE_NAME}@${VERSION}" version >/dev/null 2>&1; then
  log_info "npm already has ${PACKAGE_NAME}@${VERSION}, skipping publish"
else
  npm publish --tag dev --access public
  log_info "Published to npm with @dev tag"
fi

if ! git rev-parse "${CURRENT_TAG}" >/dev/null 2>&1; then
  git tag "${CURRENT_TAG}"
  log_info "Created tag ${CURRENT_TAG}"
fi

if git ls-remote --exit-code --tags origin "refs/tags/${CURRENT_TAG}" >/dev/null 2>&1; then
  log_info "Remote tag ${CURRENT_TAG} already exists"
else
  git push origin "${CURRENT_TAG}"
  log_info "Pushed tag ${CURRENT_TAG}"
fi

# Generate release notes from commits since last tag
PREV_TAG="${PREVIOUS_DEV_TAG:-$STABLE_TAG}"
if [ -n "$PREV_TAG" ]; then
  # Get commits between previous tag and the one before our release commit
  NOTES=$(git log --pretty=format:"- %s" "${PREV_TAG}..HEAD~1" 2>/dev/null | grep -v "chore(release):" | head -15 || echo "- Dev release")
else
  NOTES="- Dev release based on ${STABLE}"
fi

# Create GitHub prerelease
if gh release view "${CURRENT_TAG}" >/dev/null 2>&1; then
  log_info "GitHub prerelease ${CURRENT_TAG} already exists"
else
  gh release create "${CURRENT_TAG}" \
    --title "${CURRENT_TAG}" \
    --notes "${NOTES}" \
    --prerelease

  log_info "Created GitHub prerelease"
fi

# Save release info for Discord notification
# This file is read by send-discord-release.cjs for dev releases
cat > .dev-release-info.json << EOF
{
  "version": "${VERSION}",
  "notes": $(echo "$NOTES" | jq -Rs .)
}
EOF
log_info "Saved release info for Discord notification"

# Output for GitHub Actions
{
  echo "current_tag=${CURRENT_TAG}"
  echo "previous_dev_tag=${PREVIOUS_DEV_TAG}"
  echo "recovery_mode=${RECOVERY_MODE}"
  echo "released=true"
  echo "stable_tag=${STABLE_TAG}"
  echo "version=${VERSION}"
} >> "${GITHUB_OUTPUT:-/dev/null}"

log_info "Dev release ${VERSION} complete!"
