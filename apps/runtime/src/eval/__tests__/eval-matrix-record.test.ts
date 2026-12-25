// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { createEvalRunsRouter } from "../../routes/eval-runs.js";
import { EvalMatrixService, InMemoryEvalMatrixRunStore } from "../eval-matrix.js";
import { InMemoryEvalRunHistory, type EvalRunHistory } from "../eval-run-history.js";

function setup(history: Pick<EvalRunHistory, "record"> & Partial<EvalRunHistory> = new InMemoryEvalRunHistory()) {
  const service = new EvalMatrixService({
    store: new InMemoryEvalMatrixRunStore(),
    flowRegistry: { get: (id: string) => (id === "gone" ? undefined : {}) } as never,
    debugTraceStore: { getTrace: () => undefined } as never,
    // Flow "a" answers right, flow "b" breaks.
    graphEngine: {
      executeFlow: async (flow: string, ...args: unknown[]) => {
        if (flow === "b") throw new Error("broken");
        await (args[6] as (r: string) => Promise<void>)("Paris");
      },
    } as never,
    history,
  });
  const app = createEvalRunsRouter({ history: history as EvalRunHistory, matrix: service });
  const start = (over: object) =>
    app.request("/admin/eval/matrix-runs", {
      method: "POST",
      body: JSON.stringify({ name: "x", flows: ["a", "b"], tasks: [{ id: "t", prompt: "Capital?", expected: "Paris" }], ...over }),
    });
  const finished = async (res: Response) => {
    const { run } = (await res.json()) as { run: { id: string } };
    for (;;) {
      const now = await service.get(run.id);
      if (now?.status === "completed" || now?.status === "failed") return now;
      await Bun.sleep(1);
    }
  };
  return { start, finished, app };
}

describe("eval matrix results in the eval run history", () => {
  test("a recorded run leaves one report per flow", async () => {
    const history = new InMemoryEvalRunHistory();
    const { start, finished } = setup(history);
    const run = await finished(await start({ record: true }));
    expect((await history.latestFor("a"))?.report).toMatchObject({ total: 1, passed: 1, failed: 0, passRate: 1 });
    const b = await history.latestFor("b");
    expect(b).toMatchObject({ source: "manual", parameters: { matrixRunId: run.id } });
    expect(b?.report).toMatchObject({ failed: 1, cases: [{ id: "t", passed: false, error: "broken" }] });
  });

  test("an experiment does not count as an evaluation", async () => {
    const history = new InMemoryEvalRunHistory();
    const { start, finished } = setup(history);
    await finished(await start({}));
    expect(await history.listRecent()).toEqual([]);
  });

  test("a history that cannot be written does not fail the run", async () => {
    const { start, finished } = setup({ record: async () => { throw new Error("no database"); } });
    expect((await finished(await start({ record: true, flows: ["a"] }))).status).toBe("completed");
  });

  test("the history can be read for one flow", async () => {
    const history = new InMemoryEvalRunHistory();
    const { start, finished, app } = setup(history);
    await finished(await start({ record: true }));
    const read = async (query: string) =>
      ((await (await app.request(`/admin/eval/runs${query}`)).json()) as { runs: Array<{ name: string }> }).runs.map((r) => r.name);
    expect(await read("?name=b")).toEqual(["b"]);
    expect(await read("")).toHaveLength(2);
  });

  test("record must be a boolean", async () => {
    expect((await setup().start({ record: "yes" })).status).toBe(400);
  });
});
