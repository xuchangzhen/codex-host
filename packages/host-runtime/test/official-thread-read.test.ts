import { expect, it } from "vitest";
import { classifyLocalThreadRead } from "../src/official-thread-read.js";

const threadId = "aeffe602-ef94-43bf-ae18-71075e27103a";

it("treats the runtime's explicit not-found answers as absence", () => {
  for (const message of [
    `no rollout found for thread id ${threadId}`,
    "thread not found",
    "invalid thread id",
  ]) {
    expect(classifyLocalThreadRead({ error: { code: -32600, message } }, threadId)).toEqual({
      kind: "absent",
    });
  }
});

it("treats any other runtime error as unavailable rather than absent", () => {
  // A restarting or crashed runtime must never look like "this Thread is not here".
  expect(
    classifyLocalThreadRead(
      { error: { code: -32603, message: "runtime is restarting" } },
      threadId,
    ),
  ).toEqual({ kind: "unavailable" });
  expect(classifyLocalThreadRead({ error: "socket closed" }, threadId)).toEqual({
    kind: "unavailable",
  });
});

it("treats a malformed successful reply as unavailable", () => {
  expect(classifyLocalThreadRead({ result: {} }, threadId)).toEqual({ kind: "unavailable" });
  expect(classifyLocalThreadRead({ result: { thread: { id: "other" } } }, threadId)).toEqual({
    kind: "unavailable",
  });
});

it("returns the Thread only when the reply carries the requested id", () => {
  const thread = { id: threadId, name: "Thread" };
  expect(classifyLocalThreadRead({ result: { thread } }, threadId)).toEqual({
    kind: "found",
    thread,
  });
});
