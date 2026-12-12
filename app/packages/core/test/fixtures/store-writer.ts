/** Isolate process termination and filesystem fault injection from the test runner. */
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Store } from "../../src/store.ts";

const [dataDir, scenario] = process.argv.slice(2);
if (!dataDir || !scenario) throw new Error("Expected a disposable workspace and a scenario");
const quiz = "2026-11-23-kubernetes-deployments";

if (scenario === "add-task") {
  let first = true;
  const store = new Store({
    dataDir,
    agent: "stdio",
    now() {
      // A completed task needs today's date after reading the list and allocating an ID.
      if (first) {
        first = false;
        process.send!("snapshot");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      }
      return new Date(2026, 10, 23);
    },
  });
  store.addTask("weather-app", { title: "From stdio", status: "done" });
} else if (scenario === "read-during-crash") {
  const reader = new Store({ dataDir, agent: "reader" });
  let triggered = false;
  fs.readFileSync = new Proxy(fs.readFileSync, {
    apply(fn, self, args) {
      if (!triggered && args[0] === join(dataDir, "assessments", quiz + ".md")) {
        triggered = true;
        const child = spawnSync(process.execPath, [import.meta.filename, dataDir, "exit-after-assessment"], { timeout: 5000 });
        if (child.status !== 71) throw new Error("Writer did not exit at the expected point");
      }
      return Reflect.apply(fn, self, args);
    },
  });
  syncBuiltinESMExports();
  try {
    reader.getAssessment(quiz);
    throw new Error("Read a score with no committed submission");
  } catch (error) {
    if (!triggered || (error as { code?: string }).code !== "NOT_FOUND") throw error;
  }
} else {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (scenario === "exit-during-delete" && to === join(dataDir, ".activity", "log.jsonl")) process.exit(71);
    if (scenario === "fail-assessment" && to === join(dataDir, "assessments", quiz + ".md")) {
      throw new Error("Simulated assessment write failure");
    }
    if (scenario === "fail-log" && to === join(dataDir, ".activity", "log.jsonl")) {
      throw new Error("Simulated activity replacement failure");
    }
    rename(from, to);
    if (scenario === "exit-after-assessment" && to === join(dataDir, "assessments", quiz + ".md")) {
      process.exit(71);
    }
  };
  syncBuiltinESMExports();
  const store = new Store({ dataDir, agent: "web-ui" });
  try {
    if (scenario === "exit-during-delete") store.deleteEntity("projects", "weather-app");
    else store.submitQuiz(quiz, [1, 1, 0, 1]);
  } catch (error) {
    if (!scenario.startsWith("fail-") || !(error instanceof Error) || !error.message.includes("Simulated")) throw error;
    process.exitCode = 72;
  }
}
