import assert from "node:assert/strict";
import test from "node:test";
import {
  collectWorkerIds,
  latestInstalledVersion,
  summarizeWorkerPackage,
  TOOL_INSTALL_DISPATCH_TYPE,
  TOOL_REMOVE_DISPATCH_TYPE,
} from "./toolPackageWorker.js";

test("collectWorkerIds de-dupes worker_id and worker_ids", () => {
  assert.deepEqual(collectWorkerIds("w1", ["w1", " w2 ", ""]), ["w1", "w2"]);
});

test("summarizeWorkerPackage recommends upgrade when versions differ", () => {
  const runs = [
    {
      id: "r1",
      worker_id: "w1",
      status: "completed",
      created_at: "2026-01-01T00:00:00Z",
      payload: {
        dispatch_type: TOOL_INSTALL_DISPATCH_TYPE,
        package_id: "pkg-1",
        tool_key: "sap-gui.mcp",
        version: "1.0.0",
      },
    },
  ];
  const status = summarizeWorkerPackage("w1", runs, "pkg-1", "sap-gui.mcp", "1.1.0");
  assert.equal(status.installed, true);
  assert.equal(status.installed_version, "1.0.0");
  assert.equal(status.update_available, true);
  assert.equal(status.recommended_action, "upgrade");
  assert.equal(latestInstalledVersion(runs, "w1", "pkg-1", "sap-gui.mcp"), "1.0.0");
});

test("summarizeWorkerPackage treats completed remove as not installed", () => {
  const runs = [
    {
      id: "r1",
      worker_id: "w1",
      status: "completed",
      created_at: "2026-01-01T00:00:00Z",
      payload: { dispatch_type: TOOL_INSTALL_DISPATCH_TYPE, package_id: "pkg-1", tool_key: "sap-gui.mcp", version: "1.0.0" },
    },
    {
      id: "r2",
      worker_id: "w1",
      status: "completed",
      created_at: "2026-01-02T00:00:00Z",
      payload: { dispatch_type: TOOL_REMOVE_DISPATCH_TYPE, package_id: "pkg-1", tool_key: "sap-gui.mcp" },
    },
  ];
  const status = summarizeWorkerPackage("w1", runs, "pkg-1", "sap-gui.mcp", "1.0.0");
  assert.equal(status.installed, false);
  assert.equal(status.recommended_action, "install");
});

test("a queued or failed operation preserves the last completed install or removal", () => {
  function run(day: number, type: string, status: string, version = "") {
    return {
      id: `run-${day}`, created_at: `2026-01-0${day}T00:00:00Z`, worker_id: "w1", status,
      payload: { dispatch_type: type, package_id: "pkg-1", version },
    };
  }
  const installed = run(1, TOOL_INSTALL_DISPATCH_TYPE, "completed", "1");
  const removed = run(2, TOOL_REMOVE_DISPATCH_TYPE, "completed");
  for (const type of [TOOL_INSTALL_DISPATCH_TYPE, TOOL_REMOVE_DISPATCH_TYPE]) {
    for (const [status, action] of [["queued", "wait"], ["leased", "wait"], ["running", "wait"], ["failed", "retry"], ["canceled", "retry"]]) {
      const attempt = run(3, type, status, "2");
      for (const [history, expectedVersion] of [
        [[attempt, installed], "1"], [[installed, attempt, removed], ""], [[attempt], ""],
      ] as const) {
        const summary = summarizeWorkerPackage("w1", [...history], "pkg-1", "reports", "2");
        assert.equal(summary.latest_run_id, attempt.id);
        assert.equal(summary.latest_status, status);
        assert.equal(summary.dispatch_type, type);
        assert.equal(summary.installed, Boolean(expectedVersion));
        assert.equal(summary.installed_version, expectedVersion);
        assert.equal(summary.update_available, Boolean(expectedVersion));
        assert.equal(summary.recommended_action, action);
      }
    }
  }

  const lateInstall = { ...installed, finished_at: "2026-01-04T00:00:00Z" };
  assert.equal(latestInstalledVersion([lateInstall, removed], "w1", "pkg-1", "reports"), "1");
  assert.equal(latestInstalledVersion([installed, removed], "w1", "pkg-1", "reports"), "");
});

test("skipped installations use the observed version and distinguish registry, local and legacy sources", () => {
  const offered = { id: "auto", worker_id: "w", status: "completed", created_at: "2026-01-02T00:00:00Z",
    payload: { dispatch_type: "tool_install", tool_key: "reports", package_id: "p", version: "2", if_missing: true } };
  const observed = { skipped: true, status: "skipped", installed_version: "1", version: "2" };
  for (const [source, id, confirmed] of [["central_install", "p", true], ["local_override", "", null],
    ["central_install", "other", null], ["", "", null]] as const) {
    const run = { ...offered, result: { ...observed, installed_source: source, installed_package_id: id } };
    const status = summarizeWorkerPackage("w", [run], "p", "reports", "2");
    assert.equal(status.installed_version, "1");
    assert.equal(status.installed, confirmed);
    assert.equal(status.installed_source, source || "unknown");
    assert.equal(status.recommended_action, confirmed ? "upgrade" : "unknown");
  }
  assert.equal(summarizeWorkerPackage("w", [offered], "p", "reports", "2").installed, null);
  const other = { ...offered, payload: { ...offered.payload, package_id: "other", if_missing: false } };
  assert.equal(summarizeWorkerPackage("w", [other], "p", "reports", "2").installed, false);
  assert.equal(latestInstalledVersion([{ ...offered, result: { version: "3" } }], "w", "p", "reports"), "3");
});
