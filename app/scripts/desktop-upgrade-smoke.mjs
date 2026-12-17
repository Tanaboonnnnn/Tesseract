// Run the sidecars from two unpacked Ubuntu packages against one disposable workspace.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [previous, current, from] = process.argv.slice(2);
assert(["1.0.1", "1.0.2-rc.1"].includes(from));
assert(isAbsolute(previous) && isAbsolute(current) && previous !== current);
const home = await mkdtemp(join(await realpath(tmpdir()), "tesseract patch ไทย "));
const data = join(home, "workspace");
const env = { PATH: "", HOME: home, TMPDIR: home, XDG_DATA_HOME: home, XDG_CONFIG_HOME: home };
const executable = root => join(root, "tesseract-candidate-sidecar");
const workspace = createHash("sha256").update(data).digest("hex");

async function withServer(root, release, check) {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const server = spawn(executable(root), ["server", "--resources", root, "--data", data, "--port", String(port)],
    { cwd: home, env, stdio: ["pipe", "ignore", "inherit"] });
  await once(server, "spawn");
  const exited = once(server, "close");
  server.stdin.on("error", () => {}); // Exit status below covers a launcher that closed its pipe early.
  const api = async (route, body) => {
    const response = await fetch("http://127.0.0.1:" + port + "/api/" + route, {
      redirect: "error", signal: AbortSignal.timeout(5000),
      ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    assert.equal(response.status, body ? 201 : 200, route);
    return response.json();
  };
  try {
    let session;
    for (let i = 0; i < 200 && !session; i++) {
      assert(server.exitCode === null && !server.signalCode, "Packaged server exited before startup");
      await delay(50);
      session = await api("session").catch(() => null);
    }
    assert(session?.ok && session.local);
    assert.equal(session.desktop.workspace, workspace);
    assert.equal(session.desktop.version, "0.6.8-rc.3");
    assert.match(session.desktop.build, /^[0-9a-f]{64}$/);
    assert.equal(session.desktop.release, release);
    await check(api);
    return session.desktop.build;
  } finally {
    if (server.stdin.writable) server.stdin.end("QUIT\n");
    const timeout = setTimeout(() => server.kill("SIGKILL"), 10000);
    try { assert.deepEqual(await exited, [0, null]); } finally { clearTimeout(timeout); }
  }
}

try {
  await cp(new URL("../fixtures/sample-data/", import.meta.url), data, { recursive: true });
  await writeFile(join(data, ".tesseract-prototype-workspace"), "", { flag: "wx" });
  const project = "weather-app", route = "projects/" + project;
  const tasks = [];
  let history, drafts;
  const before = await withServer(previous, from, async api => {
    tasks.push(await api(route + "/tasks", { title: "Before upgrade" }));
    await api("notes", { id: "upgrade-check", title: "บันทึกก่อนอัปเกรด" });
    const contents = await readFile(new URL("../fixtures/studio-queue-course.json", import.meta.url), "base64");
    const draft = await api("classroom/import", { format: "json", contents, confirm: true, request_id: "patch-check" });
    drafts = await api("classroom/drafts");
    assert(draft.revision_id && drafts.some(d => d.revision_id === draft.revision_id));
    history = await api("activity");
    assert.equal(history.length, 2);
  });
  const after = await withServer(current, "1.0.2-rc.2", async api => {
    assert.deepEqual(await api("activity"), history);
    const client = new Client({ name: "patch-check", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ command: executable(current), cwd: home, env,
        args: ["mcp-stdio", "--resources", current, "--data", data, "--profile", "local"] }));
      for (let i = 0; i < 9; i++) {
        const [web, result] = await Promise.all([
          api(route + "/tasks", { title: "HTTP " + i }),
          client.callTool({ name: "add_task", arguments: { project, title: "MCP " + i } }),
        ]);
        assert(!result.isError);
        const mcp = JSON.parse(result.content[0].text);
        assert.deepEqual([web.title, mcp.title], ["HTTP " + i, "MCP " + i]);
        tasks.push(web, mcp);
      }
    } finally { await client.close(); }
  });
  assert.notEqual(before, after);
  const reopened = await withServer(current, "1.0.2-rc.2", async api => {
    const saved = (await api(route)).tasks;
    assert.equal(new Set(tasks.map(t => t.id)).size, tasks.length);
    for (const task of tasks) assert(saved.some(t => t.id === task.id && t.title === task.title));
    assert.equal((await api("notes/upgrade-check")).title, "บันทึกก่อนอัปเกรด");
    assert.deepEqual(await api("classroom/drafts"), drafts);
    const log = await api("activity");
    assert.equal(log.length, history.length + tasks.length - 1);
    assert.deepEqual(log.slice(-history.length), history);
    assert.deepEqual((await api("health")).problems, []);
  });
  assert.equal(reopened, after);
  console.log("PASS " + from + " to 1.0.2-rc.2: note, Studio draft, activity and all 19 tasks survived restart.");
} finally {
  await rm(home, { recursive: true, force: true });
}
