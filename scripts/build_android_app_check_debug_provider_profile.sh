#!/usr/bin/env bash
# Builds a PROFILE-mode APK that uses Firebase App Check's Android Debug
# Provider, for sideloading onto a development device.
#
# RES-17: this replaces the two former "diagnostic" scripts, which built a
# store-signed RELEASE bundle with FORCE_APP_CHECK_DEBUG /
# APP_CHECK_DIAGNOSTIC_MODE. A release binary ignores every one of those
# switches since B-09 (lib/shared/utils/release_build_guards.dart), so those
# scripts produced an ordinary Play Integrity build under a "diagnostic" name.
#
# Profile mode is the supported place for these switches: kReleaseMode is
# false, the build is not a store artifact, and it is never uploaded.
# What this build CANNOT diagnose: Play Integrity attestation itself, which
# needs a Play-installed release build and has no debug switch.
#
# The debug token is read from the terminal (never from an argument, never
# echoed, never written to a file). Register it first in
# Firebase console > App Check > the Android app > Manage debug tokens.
set -euo pipefail

project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$project_root"

for arg in "$@"; do
  case "$arg" in
    --release|--debug)
      echo "This script builds profile mode only; '$arg' is refused." >&2
      exit 2
      ;;
  esac
done

cleanup() {
  unset FIREBASE_APP_CHECK_DEBUG_TOKEN
}
trap cleanup EXIT

read -r -s -p "Firebase App Check debug token (registered for the production Android app): " FIREBASE_APP_CHECK_DEBUG_TOKEN
echo
if [ -z "$FIREBASE_APP_CHECK_DEBUG_TOKEN" ] || [[ "$FIREBASE_APP_CHECK_DEBUG_TOKEN" =~ [[:space:]] ]]; then
  echo "A debug token without whitespace is required." >&2
  exit 1
fi

version="$(awk '/^version:[[:space:]]*/ { print $2; exit }' pubspec.yaml)"
if [ -z "$version" ]; then
  echo "Could not read the version from pubspec.yaml." >&2
  exit 1
fi

flutter build apk --profile --flavor production \
  --dart-define=FORCE_APP_CHECK_DEBUG=true \
  --dart-define="APP_CHECK_ANDROID_DEBUG_TOKEN=$FIREBASE_APP_CHECK_DEBUG_TOKEN" \
  --dart-define=APP_CHECK_DIAGNOSTIC_MODE=true \
  --dart-define="APP_CHECK_DIAGNOSTIC_BUILD_LABEL=$version-debug-provider-profile"

artifact_path="$project_root/build/app/outputs/flutter-apk/app-production-profile.apk"
if [ ! -f "$artifact_path" ]; then
  echo "The profile APK was not produced." >&2
  exit 1
fi

echo "Profile APK with the App Check debug provider:"
echo "  $artifact_path"
echo "Sideload it (adb install -r). Do not upload it to any Play track."
