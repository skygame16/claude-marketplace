import http from "node:http";
import { type ChildProcess } from "node:child_process";

// A configured service port cannot be zero. Retry if another process claims
// the ephemeral port between closing the probe and starting the service.
export async function startOnAvailablePort<T extends ChildProcess>(start: (port: number) => T): Promise<{ child: T; port: number; output: string }> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const probe = http.createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", resolve);
    });
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
    const child = start(port);
    let output = "";
    const ready = await new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); child.kill(); reject(Error("Dashboard startup timed out: " + output)); }, 15_000);
      const cleanup = () => {
        clearTimeout(timer);
        child.stdout?.off("data", onData);
        child.stderr?.off("data", onData);
        child.off("error", onError);
        child.off("close", onClose);
      };
      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes("Tableau de bord codex-orch :")) { cleanup(); resolve(true); }
      };
      const onError = (error: Error) => { cleanup(); reject(error); };
      const onClose = () => {
        cleanup();
        if (output.includes("EADDRINUSE")) resolve(false);
        else reject(Error("Dashboard exited before listening: " + output));
      };
      child.stdout!.on("data", onData);
      child.stderr!.on("data", onData);
      child.once("error", onError);
      child.once("close", onClose);
    });
    if (ready) return { child, port, output };
  }
  throw Error("Dashboard port collided on all ten attempts");
}
