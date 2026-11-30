import { execFile } from "node:child_process";
import { access, constants, readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { DependencyVersions, VersionRead } from "./core/domain/dream.ts";

export const REGISTRY = "https://registry.npmjs.org";
/** How long each registry read and each spawn may take; past it the value is unknown, and nothing retries. */
export const VERSION_READ_MS = 10_000;

const ACP = "@agentclientprotocol/claude-agent-acp";
const SDK = "@agentclientprotocol/sdk";
/** The package claude-agent-acp runs the Claude CLI from; its manifest names the CLI it ships. */
const AGENT_SDK = "@anthropic-ai/claude-agent-sdk";

export interface VersionSources {
	/** A module of soma: its packages resolve from here, as the running soma's do, so in prod from its release. */
	from: string;
	fetch: typeof fetch;
	/** The PATH the human's `claude` is looked up on. */
	path: string;
	/** Shown as `~` in the places read. */
	home: string;
	timeoutMs: number;
}

const run = promisify(execFile);

const reasonOf = (error: unknown, timeoutMs: number): string => {
	if (!(error instanceof Error)) return String(error);
	if (error.name === "TimeoutError" || (error as { killed?: boolean }).killed === true)
		return `沒有在 ${timeoutMs / 1000} 秒內回答`;
	const cause = error.cause instanceof Error ? error.cause.message : undefined;
	return cause === undefined || cause === error.message ? error.message : `${error.message}: ${cause}`;
};

/**
 * The versions the dream compares (ARCHITECTURE.md "Dream"), each with where it was read: claude-agent-acp and
 * `@agentclientprotocol/sdk` as soma resolves them and as npm's registry has them latest, the Claude CLI the resolved
 * claude-agent-acp ships, and the human's own `claude`. It never throws: a value it cannot read is unknown with why.
 */
export async function readVersions(sources: Partial<VersionSources> = {}): Promise<DependencyVersions> {
	const { from, fetch, path, home, timeoutMs } = {
		from: import.meta.url,
		fetch: globalThis.fetch,
		path: process.env.PATH ?? "",
		home: homedir(),
		timeoutMs: VERSION_READ_MS,
		...sources,
	};
	const shown = (file: string) => (file === home || file.startsWith(home + sep) ? `~${file.slice(home.length)}` : file);
	const fromFile = from.startsWith("file:") ? fileURLToPath(from) : from;
	const failed = (error: unknown, at: string): VersionRead => ({ unknown: reasonOf(error, timeoutMs), from: at });

	async function manifest(name: string, base: string) {
		const file = findPackageJSON(name, base);
		if (file === undefined) throw new Error(`找不到 ${name} 的 package.json`);
		return { file, json: JSON.parse(await readFile(file, "utf8")) as Record<string, unknown> };
	}

	async function field(name: string, base: string, key: string, label: (file: string) => string): Promise<VersionRead> {
		try {
			const { file, json } = await manifest(name, base);
			const value = json[key];
			return typeof value === "string"
				? { version: value, from: label(file) }
				: { unknown: `package.json 沒有 ${key}`, from: label(file) };
		} catch (error) {
			return failed(error, `${name}，從 ${shown(base.startsWith("file:") ? fileURLToPath(base) : base)} 解析`);
		}
	}

	const running = (name: string) => field(name, from, "version", shown);

	async function bundled(): Promise<VersionRead> {
		let base: string;
		try {
			base = (await manifest(ACP, from)).file;
		} catch (error) {
			return failed(error, `${ACP}，從 ${shown(fromFile)} 解析`);
		}
		return field(AGENT_SDK, base, "claudeCodeVersion", (file) => `${shown(file)} 的 claudeCodeVersion`);
	}

	async function latest(name: string): Promise<VersionRead> {
		const url = `${REGISTRY}/${name}/latest`;
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
			if (!response.ok) return { unknown: `registry 回了 HTTP ${response.status}`, from: url };
			const { version } = (await response.json()) as { version?: unknown };
			return typeof version === "string"
				? { version, from: url }
				: { unknown: "registry 的回答沒有 version", from: url };
		} catch (error) {
			return failed(error, url);
		}
	}

	async function human(): Promise<VersionRead> {
		const dirs = path.split(delimiter).filter((dir) => dir !== "");
		let claude: string | undefined;
		for (const dir of dirs) {
			const file = join(dir, "claude");
			if (
				await access(file, constants.X_OK).then(
					() => true,
					() => false,
				)
			) {
				claude = file;
				break;
			}
		}
		if (claude === undefined)
			return { unknown: "PATH 上找不到 claude", from: `PATH=${dirs.map(shown).join(delimiter)}` };
		const at = `${shown(claude)} --version`;
		try {
			// Outside any project, so it reads no project's settings.
			const { stdout } = await run(claude, ["--version"], { timeout: timeoutMs, killSignal: "SIGKILL", cwd: tmpdir() });
			const version = /\d+\.\d+\.\d+[\w.+-]*/.exec(stdout)?.[0];
			return version === undefined ? { unknown: `印出的不是版本：${stdout.trim()}`, from: at } : { version, from: at };
		} catch (error) {
			return failed(error, at);
		}
	}

	const [acpRunning, acpLatest, sdkRunning, sdkLatest, cliBundled, cliHuman] = await Promise.all([
		running(ACP),
		latest(ACP),
		running(SDK),
		latest(SDK),
		bundled(),
		human(),
	]);
	return {
		acp: { running: acpRunning, latest: acpLatest },
		sdk: { running: sdkRunning, latest: sdkLatest },
		cli: { bundled: cliBundled, human: cliHuman },
	};
}
