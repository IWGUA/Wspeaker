import { expect, test } from "bun:test";
import { cachedMatches, insertionLength, matchField } from "../src/desktop.ts";

test("a partially populated accessibility cache requires a live tree walk", () => {
  const app = [":1.4", "/root"] as const;
  const panel = [":1.4", "/panel"] as const;
  const entry = [":1.4", "/entry"] as const;
  const root = { ref: panel, parent: app, interfaces: [], name: "panel", role: 0, states: [0, 0] };
  const panelItem: Parameters<typeof cachedMatches>[1][number] = [panel, app, app, 0, 1, [], "panel", 0, "", [0, 0]];
  const entryItem: Parameters<typeof cachedMatches>[1][number] = [entry, app, panel, 0, 0, [], "entry", 0, "", [128, 0]];

  expect(cachedMatches(root, [panelItem], [7])).toBeNull();
  expect(cachedMatches(root, [panelItem, entryItem], [7])?.map((node) => node.ref)).toEqual([entry]);
});

test("the accessibility bridge uses its own Unicode length unit", () => {
  const text = "中文🙂";
  expect(insertionLength("Qt", "6.8.0", text)).toBe(4);
  expect(insertionLength("GTK", "4.24.2", text)).toBe(3);
  expect(insertionLength("gtk", "3.24.52", text)).toBe(10);
  expect(insertionLength("Unknown toolkit", "", text)).toBeNull();
});

test("spoken field names accept a unique normalized match", () => {
  const fields = [
    { field: "preview", labels: ["正文预览"] },
    { field: "editor", labels: ["正文", "邮件消息"] },
  ];

  expect(matchField(fields, "正 文。")).toBe("editor");
  expect(matchField(fields, "消息")).toBe("editor");
  expect(matchField(fields, "正文预览")).toBe("preview");
  expect(matchField(fields, "文")).toBeNull();
  expect(matchField(fields, "。？！")).toBeNull();
});

test("browser address bar alias accepts Chinese and English accessibility labels", () => {
  for (const name of ["地址和搜索栏", "Address and search bar"]) {
    const fields = [{ field: "omnibox", labels: [name] }, { field: "search", labels: ["Search"] }];
    expect(matchField(fields, "地址栏", "chromium")).toBe("omnibox");
    expect(matchField(fields, "地址栏", "other-editor")).toBeNull();
  }
});
