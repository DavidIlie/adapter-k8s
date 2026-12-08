// The in-flight cap's occupancy and its held-past-timeout share are exported as gauges. Before
// they were only in a rate-limited log line, so middleware that ignores request.signal could
// make the tier hand ~100% of traffic to the pool with nothing on a dashboard to say why.
import { describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import {
  ProcessingRequestSchema,
  type ProcessingRequest,
  type ProcessingResponse,
} from "../../src/routing-service/protos/envoy/service/ext_proc/v3/external_processor_pb.js";
import type { ProcessingResponse as PlainProcessingResponse } from "../../src/routing-service/ext-proc-types.js";

const gauges = vi.hoisted(() => ({ inFlight: 0, heldPastTimeout: 0 }));
vi.mock("../../src/telemetry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/telemetry.js")>()),
  recordRoutingInFlight: (delta: number) => {
    gauges.inFlight += delta;
  },
  recordRoutingHeldPastTimeout: (delta: number) => {
    gauges.heldPastTimeout += delta;
  },
}));

const { createProcessHandler } = await import("../../src/routing-service/server.js");

const enc = new TextEncoder();
const callout = (path: string): ProcessingRequest =>
  create(ProcessingRequestSchema, {
    request: {
      case: "requestHeaders",
      value: { headers: { headers: [{ key: ":path", rawValue: enc.encode(path) }] } },
    },
  });
async function run(
  proc: ReturnType<typeof createProcessHandler>,
  path: string,
): Promise<ProcessingResponse[]> {
  const out: ProcessingResponse[] = [];
  for await (const r of proc(
    (async function* () {
      yield callout(path);
    })(),
  ))
    out.push(r);
  return out;
}

describe("routing in-flight gauges", () => {
  it("track slots held past timeout until the handler settles, and balance to zero", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let finish!: () => void;
      let calls = 0;
      const continueResponse: PlainProcessingResponse = {
        requestHeaders: { response: { headerMutation: { setHeaders: [] }, status: "CONTINUE" } },
      };
      const handler = vi.fn(async () => {
        calls += 1;
        if (calls > 1) return continueResponse;
        return await new Promise<PlainProcessingResponse>((resolve) => {
          finish = () => resolve(continueResponse);
        });
      });
      const proc = createProcessHandler(handler, true, 15, 1);

      await run(proc, "/stalled"); // times out; its middleware is still running
      expect(gauges).toEqual({ inFlight: 1, heldPastTimeout: 1 });

      await run(proc, "/shed"); // over the cap: handed off, never takes a slot
      expect(gauges).toEqual({ inFlight: 1, heldPastTimeout: 1 });

      finish();
      await new Promise((r) => setTimeout(r, 10));
      expect(gauges).toEqual({ inFlight: 0, heldPastTimeout: 0 });

      await run(proc, "/ok");
      expect(gauges).toEqual({ inFlight: 0, heldPastTimeout: 0 });
      expect(handler).toHaveBeenCalledTimes(2);
    } finally {
      errSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
