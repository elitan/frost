const DEFAULT_SCALE_TO_ZERO_MINUTE_MS = 60_000;
const MIN_SCALE_TO_ZERO_MINUTE_MS = 1_000;

/**
 * Duration of one scale-to-zero "minute" in milliseconds.
 * Defaults to 60_000ms (1 real minute); tests may set
 * `FROST_SCALE_TO_ZERO_MINUTE_MS` (e.g. 8000) to exercise the real
 * idle-timeout schedulers and proxies without waiting full minutes.
 */
export function getScaleToZeroMinuteMs(): number {
  const raw = Number.parseInt(
    process.env.FROST_SCALE_TO_ZERO_MINUTE_MS ?? "",
    10,
  );
  return Number.isInteger(raw) && raw >= MIN_SCALE_TO_ZERO_MINUTE_MS
    ? raw
    : DEFAULT_SCALE_TO_ZERO_MINUTE_MS;
}

export function scaleToZeroMinutesToMs(minutes: number): number {
  return minutes * getScaleToZeroMinuteMs();
}

export function scaleToZeroMinutesToSeconds(minutes: number): number {
  return Math.max(1, Math.round(scaleToZeroMinutesToMs(minutes) / 1000));
}
