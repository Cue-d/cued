import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { onDaemonLine } from "./ipc.js";

it("preserves UTF-8 across split requests and responses and only dispatches complete lines", () => {
  const socket = new PassThrough();
  const lines: string[] = [];
  onDaemonLine(socket, (line) => lines.push(line));
  const request = JSON.stringify({ command: "sql", query: "SELECT '🌱'" });
  const response = JSON.stringify({ ok: true, result: [{ value: "李" }] });
  const bytes = Buffer.from(`${request}\n${response}\n{}\nincomplete`);
  const first = bytes.indexOf("🌱") + 2;
  const second = bytes.indexOf("李") + 1;
  socket.write(bytes.subarray(0, first));
  socket.write(bytes.subarray(first, second));
  socket.end(bytes.subarray(second));
  expect(lines).toEqual([request, response, "{}"]);
});
