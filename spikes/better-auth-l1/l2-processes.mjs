import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loopback } from "./auth.mjs";

export async function openPort() {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once("error", reject).listen(0, loopback, resolve));
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

function liveGroup(proc, signal = 0) {
  if (!proc.child.pid) return false;
  try {
    process.kill(-proc.child.pid, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

export async function stop(proc) {
  if (!proc) return true;
  if (!proc.exited) {
    proc.child.kill();
    await Promise.race([proc.done, delay(3500, null, { ref: false })]);
  }
  if (liveGroup(proc, "SIGKILL")) {
    await Promise.race([proc.done, delay(1500, null, { ref: false })]);
    const deadline = Date.now() + 1500;
    while (liveGroup(proc) && Date.now() < deadline) await delay(50);
  }
  return proc.exited && !liveGroup(proc);
}

export function processTools(scratch, env, signal) {
  const processes = [];
  function start(label, executable, args, options) {
    signal.throwIfAborted();
    const path = join(scratch, `${label}.log`);
    const fd = openSync(path, "w", 0o600);
    let child;
    try {
      child = spawn(executable, args, { cwd: scratch, env, ...options, detached: true, stdio: ["ignore", fd, fd] });
    } finally {
      closeSync(fd);
    }
    const proc = { child, path, exited: false };
    proc.done = new Promise((resolve) => {
      const done = () => { proc.exited = true; resolve(); };
      child.once("error", done);
      child.once("exit", done);
    });
    processes.push(proc);
    return proc;
  }

  async function until(proc, check) {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline && !proc.exited) {
      signal.throwIfAborted();
      if (await Promise.resolve().then(check).catch(() => false)) return;
      await delay(150, null, { signal });
    }
    throw new Error(proc.exited ? "process exited" : "readiness timed out");
  }

  async function stopAll() {
    let complete = true;
    for (const proc of [...processes].reverse()) {
      try {
        if (!await stop(proc)) complete = false;
      } catch {
        complete = false;
      }
    }
    return complete;
  }

  return { start, until, stopAll };
}
