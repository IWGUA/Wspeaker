// Mutation check for Wspeaker. Each mutation re-introduces one known mistake into a scratch
// copy of the project by literal replacement, and the test suite must fail because of it.
// A surviving mutant means a test does not check what its name claims.
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const project = resolve(process.argv[2] ?? join(import.meta.dir, ".."));
const D = "src/desktop.ts";
const G = "src/dictation.ts";

const mutants: [name: string, file: string, from: string, to: string][] = [
  ["wtype gets a key option before the stdin placeholder", D, `["wtype", "-"]`, `["wtype", "-k", "VoidSymbol", "-"]`],
  ["text is passed as an argument instead of stdin", D, "new TextEncoder().encode(piece)", "undefined"],
  ["engine is never paused before typing", D, "    if (active) await method.setActive(false);\n", ""],
  ["engine is never resumed after typing", D, "    if (active) {\n      await method.setActive(true)", "    if (false) {\n      await method.setActive(true)"],
  ["pause and resume are swapped", D, `active ? "Activate" : "Deactivate"`, `active ? "Deactivate" : "Activate"`],
  ["engine state is never queried", D, "    active = await method.active();\n", ""],
  ["a failed engine query stops the dictation", D, "    log(`${active ? \"无法暂时停用\"", "    throw cause; log(`${active ? \"无法暂时停用\""],
  ["a failed resume is silent", D, "        log(`无法恢复输入法的激活状态", "        void (`无法恢复输入法的激活状态"],
  ["control characters are typed", D, `return text.replace(/[\\p{C}\\u{10000}-\\u{10ffff}]/gu, "");`, "return text;"],
  ["empty transcript still runs a keystroke", D, "  if (!typed) return;\n", ""],
  ["non-zero exit status of wtype is accepted", D, "if (!result || result.code !== 0) {", "if (!result || (result.code !== 0 && result.code === 0)) {"],
  ["wtype stderr is dropped from the diagnosis", D, "result?.errors", "undefined"],
  ["timed-out command still counts as successful", D, "return signal.aborted ? null : { code,", "return false && signal.aborted ? null : { code,"],
  ["unknown lock state counts as unlocked", D, `?.output !== "false"`, `?.output === "true"`],
  ["missing Fcitx5 service is an error", D, `if (ABSENT.has((error as { type?: string }).type ?? "")) return false;\n`, ""],
  ["Fcitx5 state 1 counts as an active engine", D, "=== FCITX_ACTIVE", "!== 0"],
  ["a fourteenth distinct character stays in one invocation", D, "const KEYS_PER_INVOCATION = 13;", "const KEYS_PER_INVOCATION = 14;"],
  ["the text is typed without being split", D, "for (const piece of pieces(typed)) {", "for (const piece of [typed]) {"],
  ["the last piece is never typed", D, "  if (current) result.push(current);\n", ""],
  ["a new piece keeps counting the characters of the previous one", D, "      seen = new Set();\n", ""],
  ["only the first piece is typed", D, `        throw new Error(["模拟键盘没有完成输入", result?.errors].filter(Boolean).join("："));\n      }`, `        throw new Error(["模拟键盘没有完成输入", result?.errors].filter(Boolean).join("："));\n      }\n      return;`],
  ["pieces are typed in reverse order", D, "for (const piece of pieces(typed)) {", "for (const piece of pieces(typed).reverse()) {"],
  ["a piece that cannot be typed is skipped", D, `throw new Error(["模拟键盘没有完成输入", result?.errors].filter(Boolean).join("："));`, "continue;"],
  ["lock state at speech onset is ignored", G, "if (await desktop.locked()) lockedOnsets.add(event.startedAt);", "if (false) lockedOnsets.add(event.startedAt);"],
  ["lock state before typing is ignored", G, "lockedOnsets.delete(event.startedAt) || await desktop.locked()", "lockedOnsets.delete(event.startedAt)"],
  ["lock state is ignored entirely", G, "if (lockedOnsets.delete(event.startedAt) || await desktop.locked()) continue;", "if (false) continue;"],
  ["a failed sentence stops the microphone loop", G, "        report(`这段话没有输入，请手动处理：「${event.text}」（${message || String(cause)}）`);", "        throw cause;"],
  ["a failed sentence is not reported", G, "        report(`这段话没有输入", "        void (`这段话没有输入"],
  ["the text of a failed sentence is not reported", G, "「${event.text}」", "「」"],
  ["empty transcripts are typed", G, "} else if (event.text) {", "} else {"],
  ["sentences are typed without waiting for the previous one", G, "await desktop.type(event.text);", "void desktop.type(event.text);"],
  ["sentences wait for the microphone to stop", G, "  for await (const event of events) {", "  const buffered: SpeechEvent[] = [];\n  for await (const event of events) buffered.push(event);\n  for (const event of buffered) {"],
];

async function run(cwd: string, argv: string[]) {
  const child = Bun.spawn(argv, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  // bun test reports each test on stderr.
  const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, output: output + errors };
}

if ((await run(project, ["bun", "run", "check"])).code || (await run(project, ["bun", "test"])).code) {
  console.log("Baseline is not green.");
  process.exit(2);
}

const sandbox = await mkdtemp(join(tmpdir(), "wsp-mut."));
try {
  await mkdir(join(sandbox, "src"));
  await mkdir(join(sandbox, "tests"));
  for (const file of ["src", "tests"]) await cp(join(project, file), join(sandbox, file), { recursive: true });
  for (const file of ["package.json", "tsconfig.json"]) await cp(join(project, file), join(sandbox, file));
  await symlink(join(project, "node_modules"), join(sandbox, "node_modules"));

  let survivors = 0;
  let invalid = 0;
  for (const [name, file, from, to] of mutants) {
    const pristine = await readFile(join(project, file), "utf8");
    const occurrences = pristine.split(from).length - 1;
    if (occurrences !== 1) {
      console.log(`INVALID  ${name.padEnd(72)} target occurs ${occurrences} times in ${file}`);
      invalid++;
      continue;
    }
    await writeFile(join(sandbox, file), pristine.replace(from, () => to));
    const types = await run(sandbox, ["bun", "x", "tsc", "--noEmit"]);
    if (types.code) {
      console.log(`INVALID  ${name.padEnd(72)} does not typecheck:\n${types.output.trim().split("\n").slice(0, 6).join("\n")}`);
      invalid++;
      continue;
    }
    const { output } = await run(sandbox, ["bun", "test"]);
    const failing = output.split("\n").filter((line) => line.startsWith("(fail)"));
    const errored = / [1-9]\d* error/.test(output);
    if (failing.length) {
      console.log(`killed   ${name.padEnd(72)} by ${failing.length} test(s)${errored ? " and an unhandled error" : ""}`);
    } else {
      survivors++;
      console.log(`SURVIVED ${name.padEnd(72)} ${errored ? "(only an unhandled error, no failing test)" : ""}`);
    }
    await writeFile(join(sandbox, file), pristine);
  }
  console.log(`\n${mutants.length} mutants: ${survivors} survived, ${invalid} invalid`);
  process.exit(survivors || invalid ? 1 : 0);
} finally {
  await rm(sandbox, { recursive: true, force: true });
}
