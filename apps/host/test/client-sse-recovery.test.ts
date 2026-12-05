import { describe, expect, it, vi } from "vitest";
import { HostClient } from "../../../packages/client-sdk/src/index.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("HostClient event history recovery", () => {
  it("reopens a heartbeat-enabled stream that stays silently open", async () => {
    vi.useFakeTimers();
    const cancelled = vi.fn();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(new ReadableStream({ cancel: cancelled }), {
          headers: { "content-type": "text/event-stream", "x-rac-heartbeat-ms": "1000" },
        }),
      )
      .mockResolvedValue(new Response(null, { status: 404 }));
    const client = new HostClient({ fetch: fetcher as typeof fetch });
    const stop = client.subscribe("session-1", { onEvent: () => {}, onReconnect: () => {} });
    try {
      await vi.advanceTimersByTimeAsync(2_999);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(cancelled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(cancelled).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(750);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it("stops reconnecting on permanent client errors", async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn(async () => jsonResponse(404, { error: { code: "NOT_FOUND" } }));
      const onReconnect = vi.fn();
      const client = new HostClient({ fetch: fetcher as unknown as typeof fetch });
      const stop = client.subscribe("session-1", { onEvent: () => {}, onReconnect });

      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(onReconnect).toHaveBeenCalledTimes(1);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a bounded Retry-After delay for rate-limited streams", async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: { code: "RATE_LIMITED" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "2" },
          }),
        )
        .mockResolvedValue(new Response(null, { status: 404 }));
      const onReconnect = vi.fn();
      const client = new HostClient({ fetch: fetcher as typeof fetch });
      const stop = client.subscribe("session-1", { onEvent: () => {}, onReconnect });

      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(onReconnect).toHaveBeenCalledTimes(2);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards the unfinished frame on EOF and resumes from the last complete event", async () => {
    vi.useFakeTimers();
    try {
      const requests: Array<string | null> = [];
      const event = {
        eventId: "event-8",
        sequence: 8,
        machineId: "machine-1",
        sessionId: "session-1",
        timestamp: "2026-10-07T00:00:00.000Z",
        eventType: "session.status_changed",
        payload: { status: "idle" },
      };
      const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(new Headers(init?.headers).get("Last-Event-ID"));
        if (requests.length > 1) return new Response(null, { status: 404 });
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `id: 8\ndata: ${JSON.stringify(event)}\n\nid: 9\ndata: {"incomplete`,
                ),
              );
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      });
      const onEvent = vi.fn();
      const client = new HostClient({ fetch: fetcher as typeof fetch });
      const stop = client.subscribe("session-1", { onEvent, onReconnect: () => {} });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(onEvent).toHaveBeenCalledExactlyOnceWith(event);
      expect(requests).toEqual([null, "8"]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts from the oldest retained event after a valid 410", async () => {
    const requests: Array<string | null> = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requests.push(headers.get("Last-Event-ID"));
      if (requests.length === 1) {
        return jsonResponse(410, {
          error: {
            code: "event_history_expired",
            message: "Cursor expired",
            oldestSequence: 17,
          },
        });
      }
      const event = {
        eventId: "event-17",
        sequence: 17,
        machineId: "machine-1",
        sessionId: "session-1",
        timestamp: "2026-10-07T00:00:00.000Z",
        eventType: "session.status_changed",
        payload: { status: "idle" },
      };
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(`id: 17\ndata: ${JSON.stringify(event)}\n\n`),
            );
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });
    const onEvent = vi.fn();
    const client = new HostClient({ fetch: fetcher as typeof fetch });
    const stop = client.subscribe("session-1", { onEvent, onReconnect: () => {} });

    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledTimes(1));
    expect(requests).toEqual([null, "16"]);
    stop();
  });

  it("reports restored history and replays events below the previous cursor", async () => {
    vi.useFakeTimers();
    try {
      const cursors: Array<string | null> = [];
      const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        cursors.push(new Headers(init?.headers).get("Last-Event-ID"));
        if (cursors.length === 2) {
          return jsonResponse(410, {
            error: {
              code: "event_history_expired",
              message: "The cursor is ahead of stored history",
              oldestSequence: 2,
            },
          });
        }
        if (cursors.length > 3) return new Response(null, { status: 404 });
        const sequence = cursors.length === 1 ? 9 : 2;
        const event = {
          eventId: `event-${sequence}`,
          sequence,
          machineId: "machine-1",
          sessionId: "session-1",
          timestamp: "2026-10-07T00:00:00.000Z",
          eventType: "session.status_changed",
          payload: { status: "idle" },
        };
        return new Response(`id: ${sequence}\ndata: ${JSON.stringify(event)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      });
      const onHistoryGap = vi.fn();
      const onEvent = vi.fn();
      const client = new HostClient({ fetch: fetcher as typeof fetch });
      const stop = client.subscribe("session-1", { onEvent, onHistoryGap, onReconnect: () => {} });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(cursors).toEqual([null, "9", "1"]);
      expect(onHistoryGap).toHaveBeenCalledExactlyOnceWith("restored");
      expect(onEvent.mock.calls.map(([event]) => event.sequence)).toEqual([9, 2]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops reconnecting when a 410 response has an invalid recovery cursor", async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn(async () =>
        jsonResponse(410, {
          error: { code: "event_history_expired", message: "Cursor expired", oldestSequence: 0 },
        }),
      );
      const client = new HostClient({ fetch: fetcher as unknown as typeof fetch });
      const stop = client.subscribe("session-1", { onEvent: () => {}, onReconnect: () => {} });

      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetcher).toHaveBeenCalledTimes(1);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds repeated valid 410 recovery responses", async () => {
    vi.useFakeTimers();
    try {
      const cursors: Array<string | null> = [];
      const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        cursors.push(new Headers(init?.headers).get("Last-Event-ID"));
        return jsonResponse(410, {
          error: {
            code: "event_history_expired",
            message: "Cursor expired",
            oldestSequence: cursors.length + 20,
          },
        });
      });
      const client = new HostClient({ fetch: fetcher as typeof fetch });
      const stop = client.subscribe("session-1", { onEvent: () => {}, onReconnect: () => {} });

      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
      for (let recovery = 0; recovery < 3; recovery += 1) {
        await vi.advanceTimersByTimeAsync(750);
        await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(recovery + 2));
      }
      await vi.advanceTimersByTimeAsync(5_000);

      expect(fetcher).toHaveBeenCalledTimes(4);
      expect(cursors).toEqual([null, "20", "21", "22"]);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
