// Hardening for anomalyco/opencode#29142 — malformed tool-call arguments from
// OpenAI-compatible local models (LiteLLM / MLX / Qwen / DeepSeek).
//
// THERE ARE TWO DISTINCT FAILURE MODES. This plugin only fixes the first; the
// second is fixed in opencode.jsonc (see note at the bottom).
//
//  1. MIS-KEYED ARGS (repairable here)
//     Model sends {"fileContent": "...", "path": "..."} instead of
//     {"content": "...", "filePath": "..."}. Effect's decode then fails with
//     SchemaError(Missing key at ["content"]), the model is told nothing about
//     what the right keys were, retries identically, and loops.
//     -> `tool.execute.before` runs BEFORE Tool.wrap()'s decode (see
//        session/tools.ts: plugin.trigger("tool.execute.before") precedes
//        item.execute), and it receives the live args object, so renaming keys
//        in place makes the call succeed outright instead of erroring.
//     -> `tool.definition` additionally reorders the `write` schema to put
//        filePath before content, so a model that runs out of output budget
//        mid-generation truncates the trailing (already-emitted) field rather
//        than never emitting the required path.
//
//  2. EMPTY ARGS - input is exactly {} (NOT repairable here)
//     There are no keys to rename; the model emitted a tool call with no
//     arguments at all. Locally this was 100% of observed failures (70 bash,
//     18 write) and is a context-overflow symptom, not a naming problem.
//     Root cause was a missing `limit` on the custom provider -> auto-compaction
//     permanently disabled -> context reached 167k -> model degenerated.
//     Fixed in opencode.jsonc, not here. This plugin only records them so the
//     two modes stay distinguishable in future debugging.
//
// Install: ~/.config/opencode/plugins/ (global) or .opencode/plugins/ (project).
// Discovery glob is "{plugin,plugins}/*.{ts,js}" (config/plugin.ts), so this
// filename and location are picked up automatically at startup.

import type { Plugin } from "@opencode-ai/plugin"
import { appendFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const DIAG = join(homedir(), ".local", "share", "opencode", "plugin-schema-fix.log")

function diag(line: string) {
  try {
    appendFileSync(DIAG, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // Diagnostics are best-effort; never let logging break a tool call.
  }
}

// Reordered so filePath is generated before content. Mirrors the shape
// ToolJsonSchema.fromSchema produces (which strips additionalProperties when
// true), so it stays compatible with ProviderTransform.schema downstream.
const WRITE_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    filePath: {
      type: "string",
      description: "The absolute path to the file to write (must be absolute, not relative)",
    },
    content: {
      type: "string",
      description: "The content to write to the file",
    },
  },
  required: ["filePath", "content"],
} as const

const FILE_PATH_ALIASES = [
  "filepath",
  "file_path",
  "path",
  "file",
  "fileName",
  "file_name",
  "filename",
  "target",
  "targetPath",
  "target_path",
]

// Canonical key -> aliases models are observed to substitute. Order matters:
// the first alias actually present wins.
const ALIASES: Record<string, Record<string, string[]>> = {
  write: {
    filePath: FILE_PATH_ALIASES,
    content: ["fileContent", "file_content", "text", "data", "body", "contents", "source"],
  },
  edit: {
    filePath: FILE_PATH_ALIASES,
    oldString: ["old_string", "oldText", "old_text", "old", "search", "find", "before", "searchString"],
    newString: ["new_string", "newText", "new_text", "new", "replace", "replacement", "after", "replaceString"],
    replaceAll: ["replace_all", "all", "global"],
  },
  bash: {
    command: ["cmd", "script", "shell", "shellCommand", "shell_command", "input", "code", "run"],
    description: ["desc", "summary"],
    timeout: ["timeout_ms", "timeoutMs"],
  },
  read: {
    filePath: FILE_PATH_ALIASES,
    offset: ["start", "startLine", "start_line", "from"],
    limit: ["count", "lines", "numLines", "num_lines"],
  },
  grep: {
    pattern: ["query", "regex", "search", "searchPattern", "search_pattern"],
    path: ["dir", "directory", "searchPath", "search_path"],
    include: ["glob", "filePattern", "file_pattern"],
  },
  glob: {
    pattern: ["query", "glob", "filePattern", "file_pattern"],
    path: ["dir", "directory", "searchPath", "search_path"],
  },
}

function normalizeKeys(args: unknown, aliasMap: Record<string, string[]>): string[] {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return []
  const obj = args as Record<string, unknown>
  const repaired: string[] = []

  for (const [canonical, aliases] of Object.entries(aliasMap)) {
    // Never clobber a key the model already got right.
    if (obj[canonical] !== undefined) continue
    for (const alias of aliases) {
      if (obj[alias] === undefined) continue
      obj[canonical] = obj[alias]
      delete obj[alias]
      repaired.push(`${alias}->${canonical}`)
      break
    }
  }

  return repaired
}

export const WriteEditSchemaFix: Plugin = async () => {
  diag("loaded")

  return {
    "tool.definition": async (input, output) => {
      if (input.toolID !== "write") return
      // registry.ts keeps output.jsonSchema when output.parameters is left
      // untouched, so setting only jsonSchema is the supported override path.
      // Cast: the public Hooks type predates the jsonSchema field on output.
      ;(output as unknown as { jsonSchema: unknown }).jsonSchema = WRITE_JSON_SCHEMA
    },

    "tool.execute.before": async (input, output) => {
      const aliasMap = ALIASES[input.tool]
      if (!aliasMap) return

      const args = output.args
      const isEmpty =
        args !== null && typeof args === "object" && !Array.isArray(args) && Object.keys(args).length === 0

      if (isEmpty) {
        // Mode 2: nothing to repair. Record it so an argument-less tool call is
        // never mistaken for a key-naming bug — it means context overflow.
        diag(`empty-args tool=${input.tool} session=${input.sessionID} (context overflow, not a key mismatch)`)
        return
      }

      const repaired = normalizeKeys(args, aliasMap)
      if (repaired.length > 0) diag(`repaired tool=${input.tool} ${repaired.join(" ")}`)
    },
  }
}
