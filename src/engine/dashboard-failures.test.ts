import { get } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import {
  makeProject,
  removeTree,
} from "../../tests/support/message-fixture.ts";
import { realTimers } from "./dashboard/live.ts";
import { createDashboard } from "./dashboard.ts";

// A request that fails after its response began can no longer be answered with
// an error. The failure must neither escape as an unhandled rejection nor leave
// the client with what looks like a complete answer.
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("cuts off a stream that fails after its headers were sent, and keeps serving", async () => {
  const rejections: unknown[] = [];
  const note = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", note);
  cleanups.push(() => process.off("unhandledRejection", note));
  const root = makeProject("crewplane-dashboard-failures-");
  cleanups.push(() => removeTree(root));
  // The heartbeat timer is set after the headers and first frame are out.
  const server = createDashboard(root, {
    live: {
      timers: {
        ...realTimers,
        setInterval: () => {
          throw new Error("no timer");
        },
      },
    },
  });
  cleanups.push(
    () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const outcome = await new Promise<{ status?: number; end: string }>(
    (done) => {
      get(`${url}/api/events`, (response) => {
        const status = response.statusCode as number;
        const timer = setTimeout(() => done({ status, end: "open" }), 2000);
        const finish = (end: string) => {
          clearTimeout(timer);
          done({ status, end });
        };
        response.on("end", () => finish("complete"));
        response.on("error", () => finish("cut off"));
        response.resume();
      }).on("error", () => done({ end: "no response" }));
    },
  );
  expect(rejections).toEqual([]);
  expect(outcome).toEqual({ status: 200, end: "cut off" });
  expect((await fetch(`${url}/`)).status).toBe(200);
});
