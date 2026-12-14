import { spawn } from "node:child_process";

export type DockerResult = { code: number; stdout: string; stderr: string };

type DockerOptions = { input?: string; signal?: AbortSignal };

export function docker(args: string[], options: DockerOptions = {}): Promise<DockerResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, {
      stdio: ["pipe", "pipe", "pipe"],
      signal: options.signal,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) =>
      reject(
        options.signal?.aborted
          ? new Error(`docker ${args[0]} exceeded its time limit`, { cause: error })
          : error,
      ),
    );
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(options.input ?? "");
  });
}

export async function dockerOk(args: string[], options: DockerOptions = {}): Promise<string> {
  const result = await docker(args, options);
  if (result.code !== 0)
    throw new Error(
      `docker ${args[0]} failed (${result.code}): ${result.stderr.trim().slice(0, 600)}`,
    );
  return result.stdout;
}

export async function containerIp(name: string, network: string): Promise<string> {
  const ip = (
    await dockerOk([
      "inspect",
      "-f",
      `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
      name,
    ])
  ).trim();
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error(`no address for ${name}`);
  return ip;
}
