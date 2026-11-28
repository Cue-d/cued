import { expect, it } from "vitest";
import { createSlackCaptureReporter, parseSlackCaptureDiagnostic } from "./capture-diagnostics.js";

it("forwards only known stages, never browser errors or injected credential fields", () => {
  expect(
    parseSlackCaptureDiagnostic(
      JSON.stringify({
        provider: "slack",
        captureDiagnostic: "helper_accepted",
        secret: "xoxc-sensitive",
      }),
    ),
  ).toEqual({ event: "helper_accepted" });
  expect(
    parseSlackCaptureDiagnostic(
      JSON.stringify({ provider: "slack", captureDiagnostic: "xoxc-sensitive" }),
    ),
  ).toBeNull();
  expect(parseSlackCaptureDiagnostic("secret-cookie raw browser error")).toBeNull();
  expect(parseSlackCaptureDiagnostic("x".repeat(257))).toBeNull();
});

it("carries a workspace id and an error code, and drops anything else in those fields", () => {
  expect(
    parseSlackCaptureDiagnostic(
      JSON.stringify({
        provider: "slack",
        captureDiagnostic: "helper_rejected",
        team: "T0ABC123",
        code: "invalid_auth",
      }),
    ),
  ).toEqual({ event: "helper_rejected", team: "T0ABC123", code: "invalid_auth" });
  expect(
    parseSlackCaptureDiagnostic(
      JSON.stringify({
        provider: "slack",
        captureDiagnostic: "provider_error",
        team: "xoxc-sensitive",
        code: "xoxd-Sensitive Cookie",
      }),
    ),
  ).toEqual({ event: "provider_error" });
});

it("reports a repeating step once per workspace", () => {
  const lines: string[] = [];
  const report = createSlackCaptureReporter((line) => lines.push(line));
  for (let attempt = 0; attempt < 30; attempt++) {
    report("helper_rejected", { team: "T0ABC123", code: "timeout" });
  }
  report("helper_rejected", { team: "T0ABC123", code: "invalid_auth" });
  report("helper_rejected", { team: "T0XYZ789", code: "timeout" });
  report("store_failed", { team: "T0ABC123", code: "xoxc-sensitive" });
  expect(lines.map((line) => parseSlackCaptureDiagnostic(line))).toEqual([
    { event: "helper_rejected", team: "T0ABC123", code: "timeout" },
    { event: "helper_rejected", team: "T0ABC123", code: "invalid_auth" },
    { event: "helper_rejected", team: "T0XYZ789", code: "timeout" },
    { event: "store_failed", team: "T0ABC123" },
  ]);
  expect(lines.join("\n")).not.toContain("xoxc");
});
