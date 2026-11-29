import { afterEach, describe, expect, test } from "bun:test";
import {
  getScaleToZeroMinuteMs,
  scaleToZeroMinutesToMs,
  scaleToZeroMinutesToSeconds,
} from "./scale-to-zero-timing";

const originalMinuteMs = process.env.FROST_SCALE_TO_ZERO_MINUTE_MS;

afterEach(function restoreEnv() {
  if (originalMinuteMs === undefined) {
    delete process.env.FROST_SCALE_TO_ZERO_MINUTE_MS;
  } else {
    process.env.FROST_SCALE_TO_ZERO_MINUTE_MS = originalMinuteMs;
  }
});

describe("scale-to-zero-timing", function describeTiming() {
  test("defaults to 60_000ms per minute", function testDefault() {
    delete process.env.FROST_SCALE_TO_ZERO_MINUTE_MS;
    expect(getScaleToZeroMinuteMs()).toBe(60_000);
    expect(scaleToZeroMinutesToMs(2)).toBe(120_000);
    expect(scaleToZeroMinutesToSeconds(2)).toBe(120);
  });

  test("honors valid FROST_SCALE_TO_ZERO_MINUTE_MS override", function testOverride() {
    process.env.FROST_SCALE_TO_ZERO_MINUTE_MS = "8000";
    expect(getScaleToZeroMinuteMs()).toBe(8_000);
    expect(scaleToZeroMinutesToMs(2)).toBe(16_000);
    expect(scaleToZeroMinutesToSeconds(1)).toBe(8);
  });

  test("ignores invalid or sub-second overrides", function testInvalid() {
    process.env.FROST_SCALE_TO_ZERO_MINUTE_MS = "500";
    expect(getScaleToZeroMinuteMs()).toBe(60_000);
    process.env.FROST_SCALE_TO_ZERO_MINUTE_MS = "not-a-number";
    expect(getScaleToZeroMinuteMs()).toBe(60_000);
  });
});
