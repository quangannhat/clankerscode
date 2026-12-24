import { execFile } from "node:child_process";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { JiraAuthStatus, JiraWorkItem } from "../../shared/types.ts";

export class JiraAdapterError extends Schema.TaggedError<JiraAdapterError>()("JiraAdapterError", {
  message: Schema.String,
}) {}

export interface JiraAdapter {
  readonly getAuthStatus: Effect.Effect<JiraAuthStatus>;
  readonly searchIssues: (
    jql: string,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<JiraWorkItem>, JiraAdapterError>;
}

interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

function runCli(command: string, args: ReadonlyArray<string>): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(command, [...args], { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const execErr = err as NodeJS.ErrnoException & { code?: number | string };
        resolve({
          stdout: stdout ?? "",
          stderr: stderr || err.message,
          code: typeof execErr.code === "number" ? execErr.code : 1,
        });
        return;
      }
      resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0 });
    });
  });
}

export function adfToPlainText(node: unknown): string {
  if (typeof node === "string") return node.trim();
  if (!node || typeof node !== "object") return "";
  const n = node as {
    readonly type?: unknown;
    readonly text?: unknown;
    readonly content?: unknown;
    readonly attrs?: { readonly level?: unknown };
  };
  const children = Array.isArray(n.content) ? n.content.map(adfToPlainText) : [];

  switch (n.type) {
    case "text":
      return typeof n.text === "string" ? n.text : "";
    case "hardBreak":
      return "\n";
    case "heading": {
      const level =
        typeof n.attrs?.level === "number" ? Math.min(6, Math.max(1, n.attrs.level)) : 2;
      const body = children.join("").trim();
      return body ? `${"#".repeat(level)} ${body}` : "";
    }
    case "paragraph":
      return children.join("").trim();
    case "codeBlock": {
      const body = children.join("").trim();
      return body ? `\`\`\`\n${body}\n\`\`\`` : "";
    }
    case "listItem": {
      const body = children.filter(Boolean).join("\n").trim();
      return body ? `- ${body}` : "";
    }
    case "bulletList":
    case "orderedList":
      return children.filter(Boolean).join("\n");
    case "doc":
      return children.filter(Boolean).join("\n\n").trim();
    default:
      return children.filter(Boolean).join(n.type === "blockquote" ? "\n> " : "");
  }
}

export function makeAcliJiraAdapter(options?: {
  readonly command?: string;
  readonly baseArgs?: ReadonlyArray<string>;
}): JiraAdapter {
  const cmd = options?.command ?? "acli";
  const baseArgs = options?.baseArgs ?? [];

  const getAuthStatus: Effect.Effect<JiraAuthStatus> = Effect.promise(async () => {
    const res = await runCli(cmd, [...baseArgs, "jira", "auth", "status"]);
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    if (res.code !== 0 && /ENOENT|not found/i.test(combined)) {
      return {
        available: false,
        authenticated: false,
        site: null,
        email: null,
        detail: "acli CLI not found on PATH",
      };
    }

    const siteMatch = combined.match(/Site:\s*(\S+)/i);
    const emailMatch = combined.match(/Email:\s*(\S+)/i);
    const authenticated = res.code === 0 && /authenticated/i.test(combined);
    return {
      available: true,
      authenticated,
      site: siteMatch?.[1] ?? null,
      email: emailMatch?.[1] ?? null,
      detail: combined || (authenticated ? "Authenticated" : "Run `acli jira auth login`"),
    };
  });

  const searchIssues = (
    jql: string,
    limit = 20,
  ): Effect.Effect<ReadonlyArray<JiraWorkItem>, JiraAdapterError> =>
    Effect.gen(function* () {
      const auth = yield* getAuthStatus;
      if (!auth.available) {
        return yield* Effect.fail(new JiraAdapterError({ message: auth.detail }));
      }
      if (!auth.authenticated) {
        return yield* Effect.fail(
          new JiraAdapterError({
            message: "Not authenticated with Jira. Run `acli jira auth login`.",
          }),
        );
      }

      const res = yield* Effect.promise(() =>
        runCli(cmd, [
          ...baseArgs,
          "jira",
          "workitem",
          "search",
          "--jql",
          jql,
          "--limit",
          String(limit),
          "--fields",
          "key,summary,status,priority,issuetype,description",
          "--json",
        ]),
      );

      if (res.code !== 0) {
        return yield* Effect.fail(
          new JiraAdapterError({
            message: res.stderr.trim() || res.stdout.trim() || "acli search failed",
          }),
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(res.stdout);
      } catch (err) {
        return yield* Effect.fail(
          new JiraAdapterError({
            message: `Invalid JSON from acli: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
      }

      const rawList = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as { readonly issues?: unknown }).issues)
          ? (parsed as { readonly issues: ReadonlyArray<unknown> }).issues
          : [];

      const site = auth.site;
      const items: JiraWorkItem[] = [];
      for (const entry of rawList) {
        if (!entry || typeof entry !== "object") continue;
        const raw = entry as {
          readonly key?: unknown;
          readonly fields?: {
            readonly summary?: unknown;
            readonly description?: unknown;
            readonly status?: { readonly name?: unknown };
            readonly priority?: { readonly name?: unknown };
            readonly issuetype?: { readonly name?: unknown };
          };
        };
        const key = typeof raw.key === "string" ? raw.key : "";
        if (!key) continue;
        const fields = raw.fields ?? {};
        items.push({
          key,
          summary: typeof fields.summary === "string" ? fields.summary : key,
          description: adfToPlainText(fields.description),
          status: typeof fields.status?.name === "string" ? fields.status.name : "Unknown",
          priority: typeof fields.priority?.name === "string" ? fields.priority.name : "Medium",
          issueType: typeof fields.issuetype?.name === "string" ? fields.issuetype.name : "Task",
          url: site ? `https://${site}/browse/${key}` : null,
        });
      }

      return items;
    });

  return { getAuthStatus, searchIssues };
}
