import { execFile, spawn } from "node:child_process";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ExtensionAPI, ExtensionTheme, ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { highlightCode } from "@oh-my-pi/pi-tui/text/highlight";
import { replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";

interface RunDetails {
	startedAt?: number;
	wallTimeMs?: number;
	timeoutSeconds?: number;
	exitCode?: number;
	timedOut?: boolean;
	jobId?: string;
}

function plainText(text: string) {
	return replaceTabs(Bun.stripANSI(text).replaceAll("\r\n", "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""));
}

function runNotice(details?: RunDetails) {
	if (details?.timedOut) return `timeout after ${details.timeoutSeconds}s; PowerShell session reset`;
	if (details?.exitCode) return `exit code ${details.exitCode}`;
}

function duration(ms: number) {
	if (ms < 1000) return `${ms}ms`;
	if (ms % 60000 === 0) return `${ms / 60000}m`;
	return `${Number((ms / 1000).toFixed(1))}s`;
}

function renderShell(
	args: { i?: string; command?: string } | undefined,
	{ expanded, isPartial, cancelled }: ToolRenderResultOptions,
	theme: ExtensionTheme,
	result?: AgentToolResult<RunDetails>,
) {
	const details = result?.details;
	const running = !cancelled && (!result || isPartial);
	const failed = result?.isError || !!details?.exitCode;
	const color = cancelled || details?.timedOut ? "warning" : running ? "accent" : failed ? "error" : "dim";
	const title = args?.i ? `PowerShell · ${plainText(args.i).replace(/\s+/g, " ")}` : "PowerShell";
	const source = plainText(args?.command || "…");
	const command = theme.fg("dim", "PS> ") + highlightCode(source, "powershell", theme).join("\n");
	const notice = runNotice(details);
	const block = result?.content[0];
	let output = block?.type === "text" && !details?.jobId ? plainText(block.text).trimEnd() : "";
	// Keep the status in the footer without removing command output that resembles it.
	const suffix = notice && `\n[${notice}]`;
	if (suffix && output.endsWith(suffix)) output = output.slice(0, -suffix.length);

	return {
		render(width: number) {
			const box = theme.symbols.box;
			const inner = Math.max(1, width - 4);
			const border = (text: string) => theme.fg(color, text);
			const edge = (left: string, right: string, label: string) => {
				const text = truncate(` ${label} `, inner);
				return border(left + box.horizontal.repeat(2) + text + box.horizontal.repeat(inner - visibleWidth(text)) + right);
			};
			const rows = [edge(box.topLeft, box.topRight, title)];
			const side = border(box.vertical);
			const row = (text: string) => rows.push(`${side} ${text}${" ".repeat(Math.max(0, inner - visibleWidth(text)))} ${side}`);
			const pane = (text: string, limit: number, style?: string) => {
				const lines = wrap(text, inner);
				const start = expanded ? 0 : Math.max(0, lines.length - limit);
				if (start) row(theme.fg("dim", truncate(`… ${start} earlier lines · Ctrl+O: Expand`, inner)));
				for (let i = start; i < lines.length; i++) row(style ? theme.fg(style, lines[i]!) : lines[i]!);
			};
			pane(command, 20);
			if (output) {
				rows.push(edge(box.teeRight, box.teeLeft, "Output"));
				pane(output, 10, "toolOutput");
			}
			const state = cancelled ? "cancelled" : details?.jobId ? `background · proc://${details.jobId}`
				: running ? "running" : notice ?? (failed ? "failed" : "done");
			const elapsed = details?.wallTimeMs ?? (details?.startedAt && Date.now() - details.startedAt);
			const limit = details?.timeoutSeconds;
			const timing = elapsed === undefined ? "" : ` · ${duration(elapsed)}/${limit ? duration(limit * 1000) : "disabled"}`;
			rows.push(edge(box.bottomLeft, box.bottomRight, state + timing));
			return rows;
		},
	};
}

// One JSON line per request, not a shell command line. Dot-sourcing keeps user
// variables and functions. Capture $? inside the script, before Out-Host runs.
const driver = `
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ProgressPreference = 'SilentlyContinue'
$PSStyle.OutputRendering = 'PlainText'
while ($null -ne ($__ompLine = [Console]::ReadLine())) {
    $__ompRequest = Microsoft.PowerShell.Utility\\ConvertFrom-Json -InputObject $__ompLine
    $__ompCode = 0
    try {
        Microsoft.PowerShell.Management\\Set-Location -LiteralPath $__ompRequest.cwd -ErrorAction Stop
        $env:PI_TOOL_CALL_ID = $__ompRequest.id
        $global:LASTEXITCODE = 0
        $__ompScript = [scriptblock]::Create($__ompRequest.command + [Environment]::NewLine + '
            if (-not $?) { $__ompCode = if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 } }')
        . $__ompScript *>&1 | Microsoft.PowerShell.Core\\Out-Host
    } catch {
        $__ompCode = 1
        [Console]::WriteLine($_.ToString())
    }
    [Console]::Out.Write($__ompRequest.marker + $__ompCode + [char]31)
}`;

// A descendant may inherit stdout/stderr and keep them open after pwsh exits.
const EXIT_DRAIN_MS = 200;

class Shell {
	private readonly child;
	private interrupt?: () => void;
	closed = false;
	busy = false;

	constructor(readonly cwd: string, readonly sessionId: string, sessionFile: string) {
		this.child = spawn("pwsh", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", driver], {
			cwd, windowsHide: true, detached: process.platform !== "win32",
			env: { ...process.env, PI_SESSION_ID: sessionId, PI_SESSION_FILE: sessionFile },
		});
		this.child.once("exit", () => {
			this.closed = true;
			if (!this.busy) this.releasePipes();
		});
		this.child.stdout.setEncoding("utf8");
		this.child.stderr.setEncoding("utf8");
	}

	private releasePipes() {
		this.child.stdin.destroy();
		this.child.stdout.destroy();
		this.child.stderr.destroy();
	}

	stop = () => {
		const { child } = this;
		this.interrupt?.();
		if (this.closed) return;
		this.closed = true;
		this.releasePipes();
		if (!child.pid) return;
		if (process.platform === "win32") {
			execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, error => {
				if (error) child.kill();
			});
		} else {
			try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill(); }
		}
	};

	async run(id: string, command: string, seconds: number, signal?: AbortSignal, progress?: (text: string) => void) {
		signal?.throwIfAborted();
		const { child, stop, cwd } = this;
		this.busy = true;
		const marker = `\x1e${crypto.randomUUID()}:`;
		let output = "";
		let truncated = false;
		let lastUpdate = 0;
		let timedOut = false;
		const { promise, resolve, reject } = Promise.withResolvers<number>();
		// Cancellation, session reset and timeout must not depend on taskkill or pipe EOF.
		this.interrupt = () => resolve(1);
		const timer = seconds ? setTimeout(() => { timedOut = true; stop(); }, seconds * 1000) : undefined;
		let drain: NodeJS.Timeout | undefined;
		function onExit(code: number | null) {
			clearTimeout(timer);
			// Prefer close so buffered output is preserved, but bound the wait for inherited handles.
			drain = setTimeout(() => resolve(code ?? 1), EXIT_DRAIN_MS);
		}
		function data(chunk: string) {
			output += chunk;
			if (output.endsWith("\x1f")) {
				const pos = output.lastIndexOf(marker);
				if (pos !== -1) {
					resolve(Number(output.slice(pos + marker.length, -1)));
					output = output.slice(0, pos);
					return;
				}
			}
			if (output.length > 128 * 1024) {
				output = output.slice(-64 * 1024);
				truncated = true;
			}
			if (progress && Date.now() - lastUpdate >= 100) {
				lastUpdate = Date.now();
				progress(output.slice(-4096));
			}
		}
		function fail(error: Error) {
			reject(error);
			stop();
		}
		function onClose(code: number | null) { resolve(code ?? 1); }
		child.stdout.on("data", data);
		child.stderr.on("data", data);
		child.once("exit", onExit);
		child.once("close", onClose);
		child.once("error", fail);
		child.stdin.once("error", fail);
		signal?.addEventListener("abort", stop, { once: true });
		try {
			child.stdin.write(JSON.stringify({ id, cwd, command, marker }) + "\n");
			const exitCode = await promise;
			signal?.throwIfAborted();
			let text = output.replaceAll("\r\n", "\n").trimEnd() || "(no output)";
			if (truncated) text = "[earlier output truncated]\n" + text;
			const notice = runNotice({ timedOut, exitCode, timeoutSeconds: seconds });
			if (notice) text += `\n[${notice}]`;
			return { text, exitCode, timedOut };
		} finally {
			clearTimeout(timer);
			clearTimeout(drain);
			this.interrupt = undefined;
			child.off("exit", onExit);
			child.stdout.off("data", data);
			child.stderr.off("data", data);
			child.off("close", onClose);
			child.off("error", fail);
			child.stdin.off("error", fail);
			signal?.removeEventListener("abort", stop);
			this.busy = false;
			if (this.closed) this.releasePipes();
		}
	}
}

export default function (pi: ExtensionAPI) {
	const z = pi.zod;
	const maxTimeout = lookup("tools.maxTimeout");
	let shell: Shell | undefined;
	const reset = () => { shell?.stop(); shell = undefined; };
	pi.on("session_shutdown", reset);
	pi.on("session_switch", reset);
	pi.on("session_branch", reset);
	pi.on("session_clear", reset);

	const parameters = z.object({
		i: z.string().optional().describe("concise intent"),
		command: z.string().min(1).describe("PowerShell command or multiline script"),
		timeout: z.number().min(0).optional().describe("Seconds (default 300, maximum 3600; 0 disables unless globally capped)"),
		background: z.boolean().optional().describe("Run in an isolated omp job; use wait or proc:// with its ID"),
	});
	const renderer = { mergeCallAndResult: true, renderCall: renderShell };
	pi.registerTool<typeof parameters, RunDetails>({
		name: "pwsh",
		label: "PowerShell",
		loadMode: "essential",
		approval: "exec",
		description: "Run PowerShell 7 directly, without Bash quoting. Foreground calls retain variables, functions and environment, but start in the session cwd. Overlapping calls and background jobs use fresh shells. Non-interactive; exit, cancellation or timeout ends that shell.",
		parameters,
		...renderer,
		renderResult: (result, options, theme, args) => renderShell(args, options, theme, result),
		async execute(id, { command, timeout = 300, background }, signal, onUpdate, ctx) {
			signal?.throwIfAborted();
			const cap = Number(maxTimeout?.get(pi.pi.settings)) || 0;
			const requested = cap > 0 ? Math.min(timeout || cap, cap) : timeout;
			const seconds = requested ? Math.max(1, Math.min(requested, 3600)) : 0;
			const sessionId = ctx.sessionManager.getSessionId();
			const cwd = ctx.cwd;
			const sessionFile = ctx.sessionManager.getSessionFile() ?? "";
			const open = () => new Shell(cwd, sessionId, sessionFile);
			if (background) {
				if (!ctx.startAsyncJob) throw new Error("Background jobs are unavailable in this session");
				const jobId = ctx.startAsyncJob(`pwsh: ${command}`, async ({ signal, reportProgress }) => {
					signal.throwIfAborted();
					const worker = open();
					try {
						const result = await worker.run(id, command, seconds, signal, reportProgress);
						if (result.timedOut || result.exitCode) throw new Error(result.text);
						return result.text;
					} finally { worker.stop(); }
				});
				return { content: [{ type: "text", text: `[backgrounded as ${jobId}; use wait or read proc://${jobId}]` }], details: { jobId } };
			}
			if (shell && (shell.sessionId !== sessionId || shell.cwd !== cwd)) reset();
			if (!shell || shell.closed) shell = open();
			const isolated = shell.busy;
			const worker = isolated ? open() : shell;
			const startedAt = Date.now();
			try {
				const progress = onUpdate && ((text: string) => {
					onUpdate({ content: [{ type: "text", text }], details: { timeoutSeconds: seconds, startedAt } });
				});
				progress?.("");
				const result = await worker.run(id, command, seconds, signal, progress);
				const { text, exitCode, timedOut } = result;
				return {
					content: [{ type: "text", text }],
					isError: timedOut || exitCode !== 0,
					details: { exitCode, timedOut, timeoutSeconds: seconds, wallTimeMs: Date.now() - startedAt },
				};
			} finally { if (isolated) worker.stop(); }
		},
	});
}
