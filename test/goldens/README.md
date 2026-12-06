# Golden baselines

Two comparators are in use.

## Canonical-renderer goldens (`test/support/canonical_golden_comparator.dart`)

`heart_cost_*.png` and `requested_ui_*.png`.

- The baseline is the image the CI runner draws: Ubuntu, the Flutter version
  pinned in `.github/workflows/ci.yml`. On Linux the comparison is exact.
- On Windows and macOS the same commit renders 1 - 4 % of the pixels of these
  screens differently (glyph weight, antialiasing, shadows), so the pixel
  comparison is not performed there; the golden must exist and the rendered
  size must match. Do not judge these goldens from a non-Linux run.
- Refreshing a baseline: never `--update-goldens` on a developer machine.
  Push the UI change, let the "Flutter analyze/test" job fail, download its
  `flutter-golden-failures` artifact, look at `<name>_masterImage.png` /
  `<name>_testImage.png` / `<name>_isolatedDiff.png`, have the owner approve
  the new image, then commit `<name>_testImage.png` as `test/goldens/<name>.png`.

## Profile-edit goldens (`test/support/profile_edit_golden_comparator.dart`)

`profile_edit_showcase_*.png` and `profile_edit_mbti_selector.png`: a measured
per-file tolerance; `--update-goldens` is refused by the comparator.

## History

2026-12-04: the three `heart_cost`, seven `requested_ui` and the
`profile_edit_mbti_selector` baselines were replaced by the CI renders of PR
#160 after the owner's visual approval. The earlier baselines (2026-09-03)
came from a renderer that neither CI nor Windows reproduces;
`requested_ui_07_promise_places` additionally predated the intended chip
order change of 2026-09-06 (`e153fb71`). Analysis:
`docs/audits/production_readiness_2026-10/09-safety-lifecycle-production-rollout.md`.
