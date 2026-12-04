/**
 * Unit tests for the scope/slug functions in src/memory.ts.
 *
 * The plugin ships as a single-file module whose only export is the
 * Plugin.define(...) default. To unit-test the pure scope helpers without
 * changing that public surface (the deployed copy must stay byte-identical
 * to src/memory.ts), we build an instrumented copy in a temp dir that
 * appends named exports, then import that.
 *
 * Run with: bun test
 */

import { beforeAll, afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const srcFile = path.join(here, "..", "src", "memory.ts")

let tmp: string
let mod: {
  repoMemoryRoot: (directory: string) => string
  slugFor: (directory: string) => string
  resolveScope: (scope: string | undefined, directory: string) => "personal" | "repo"
}
// Real fixture directories created fresh for each run.
let fixturesRoot: string
let mainRepo: string
let linkedWorktree: string
let plainDir: string
let bareRepo: string

function run(cmd: string, args: string[], cwd?: string) {
  const res = Bun.spawnSync([cmd, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (res.exitCode !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} failed (${res.exitCode}): ${res.stderr.toString()}`,
    )
  }
  return res.stdout.toString().trim()
}

beforeAll(async () => {
  // Instrument the plugin source: replace the @opencode/plugin import with a
  // local stub (define() is identity, so the default export evaluates fine)
  // and append named exports for the pure helpers. The stub lets the module
  // resolve without installing the real plugin SDK.
  const source = fs
    .readFileSync(srcFile, "utf8")
    .replace(
      'import { Plugin } from "@opencode/plugin"',
      'import { Plugin } from "./plugin-stub"',
    )
  expect(source).toContain('from "./plugin-stub"')
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-memory-scope-"))
  fs.writeFileSync(
    path.join(tmp, "plugin-stub.ts"),
    "export const Plugin = { define: <T>(plugin: T): T => plugin }\n",
  )
  const instrumented = path.join(tmp, "memory.instrumented.ts")
  fs.writeFileSync(
    instrumented,
    `${source}\nexport { repoMemoryRoot, slugFor, resolveScope }\n`,
  )
  mod = await import(instrumented)

  // Fixture layout:
  //   <root>/main-repo          git init, one commit
  //   <root>/linked-worktree    git worktree add (branch "wt")
  //   <root>/plain-dir          not a git repo
  //   <root>/bare-repo.git      git init --bare
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-memory-fixtures-"))
  fixturesRoot = root
  mainRepo = path.join(root, "main-repo")
  linkedWorktree = path.join(root, "linked-worktree")
  plainDir = path.join(root, "plain-dir")
  bareRepo = path.join(root, "bare-repo.git")

  fs.mkdirSync(mainRepo, { recursive: true })
  run("git", ["init", "-q", "-b", "main"], mainRepo)
  run("git", ["config", "user.email", "test@example.com"], mainRepo)
  run("git", ["config", "user.name", "Test"], mainRepo)
  fs.writeFileSync(path.join(mainRepo, "README.md"), "fixture\n")
  run("git", ["add", "README.md"], mainRepo)
  run("git", ["commit", "-q", "-m", "init"], mainRepo)
  run("git", ["worktree", "add", "-q", "-b", "wt", linkedWorktree], mainRepo)

  fs.mkdirSync(plainDir, { recursive: true })
  run("git", ["init", "-q", "--bare", bareRepo])
})

afterAll(() => {
  // Remove the linked worktree through git first so the main repo's
  // administrative worktree records go away with it; then drop both temp
  // trees (instrumented source copy + fixtures).
  try {
    if (linkedWorktree && fs.existsSync(linkedWorktree)) {
      run("git", ["worktree", "remove", "--force", linkedWorktree], mainRepo)
    }
  } catch {
    /* best-effort; the rm below still clears the files */
  }
  fs.rmSync(fixturesRoot, { recursive: true, force: true })
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe("repoMemoryRoot", () => {
  test("plain non-git directory resolves to itself", () => {
    expect(mod.repoMemoryRoot(plainDir)).toBe(fs.realpathSync(plainDir))
  })

  test("main git repository resolves to its own root", () => {
    expect(mod.repoMemoryRoot(mainRepo)).toBe(fs.realpathSync(mainRepo))
  })

  test("linked worktree resolves to the main repository root", () => {
    expect(mod.repoMemoryRoot(linkedWorktree)).toBe(fs.realpathSync(mainRepo))
  })

  test("subdirectory of a linked worktree resolves to the main repository root", () => {
    const sub = path.join(linkedWorktree, "nested", "deep")
    fs.mkdirSync(sub, { recursive: true })
    expect(mod.repoMemoryRoot(sub)).toBe(fs.realpathSync(mainRepo))
  })

  test("empty directory falls back to cwd", () => {
    // chdir into a NON-git directory: otherwise both sides of the assertion
    // would resolve through the same git repo and the test would be vacuously
    // true (it would pass even if the `|| process.cwd()` fallback were removed).
    const prev = process.cwd()
    process.chdir(plainDir)
    try {
      expect(mod.repoMemoryRoot("")).toBe(fs.realpathSync(plainDir))
    } finally {
      process.chdir(prev)
    }
  })

  test("result is cached per absolute path", () => {
    // Prime the cache explicitly so this test is self-contained and does not
    // depend on earlier tests having populated the module-level cache.
    const first = mod.repoMemoryRoot(mainRepo)
    // Remove the .git dir after caching; a cached lookup must not re-run git.
    const renamed = `${mainRepo}-moved`
    fs.renameSync(mainRepo, renamed)
    try {
      expect(mod.repoMemoryRoot(mainRepo)).toBe(first)
    } finally {
      fs.renameSync(renamed, mainRepo)
    }
  })

  // Documents current behavior at the known boundary: a bare repository's
  // git common dir IS the bare repo dir itself, so path.dirname() strips
  // one level too many. This pins existing behavior rather than endorsing it.
  test("bare repository: documents current parent-directory fallback", () => {
    const expected = path.dirname(fs.realpathSync(bareRepo))
    expect(mod.repoMemoryRoot(bareRepo)).toBe(expected)
  })
})

describe("slugFor", () => {
  test("main repo and linked worktree share the same slug", () => {
    expect(mod.slugFor(linkedWorktree)).toBe(mod.slugFor(mainRepo))
  })

  test("slug format is <sanitized-basename>-<8 hex chars>", () => {
    const slug = mod.slugFor(mainRepo)
    expect(slug).toMatch(/^main-repo-[0-9a-f]{8}$/)
  })

  test("non-git directory gets a path-scoped slug distinct from any repo", () => {
    expect(mod.slugFor(plainDir)).toMatch(/^plain-dir-[0-9a-f]{8}$/)
    expect(mod.slugFor(plainDir)).not.toBe(mod.slugFor(mainRepo))
  })

  test("basename is lowercased and special characters are replaced", () => {
    const weird = path.join(path.dirname(plainDir), "My Project (v2)!")
    fs.mkdirSync(weird, { recursive: true })
    expect(mod.slugFor(weird)).toMatch(/^my-project-v2-[0-9a-f]{8}$/)
  })

  test("different directories never collide on basename alone", () => {
    const a = path.join(path.dirname(plainDir), "a", "same-name")
    const b = path.join(path.dirname(plainDir), "b", "same-name")
    fs.mkdirSync(a, { recursive: true })
    fs.mkdirSync(b, { recursive: true })
    expect(mod.slugFor(a)).not.toBe(mod.slugFor(b))
  })
})

describe("resolveScope", () => {
  test("explicit scope wins", () => {
    expect(mod.resolveScope("personal", mainRepo)).toBe("personal")
    expect(mod.resolveScope("repo", os.homedir())).toBe("repo")
  })

  test("auto scope: home directory maps to personal", () => {
    expect(mod.resolveScope(undefined, os.homedir())).toBe("personal")
  })

  test("auto scope: any other directory maps to repo", () => {
    expect(mod.resolveScope(undefined, mainRepo)).toBe("repo")
    expect(mod.resolveScope(undefined, plainDir)).toBe("repo")
  })

  test("auto scope: empty directory falls back to cwd", () => {
    const prev = process.cwd()
    process.chdir(plainDir)
    try {
      expect(mod.resolveScope(undefined, "")).toBe("repo")
    } finally {
      process.chdir(prev)
    }
  })

  test("auto scope: empty directory in home maps to personal", () => {
    const prev = process.cwd()
    process.chdir(os.homedir())
    try {
      expect(mod.resolveScope(undefined, "")).toBe("personal")
    } finally {
      process.chdir(prev)
    }
  })
})
