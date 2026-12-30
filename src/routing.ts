import { InsertionUncertain } from "./desktop.ts";
import type { Target, Window } from "./desktop.ts";

export interface DesktopPort {
  locked(): Promise<boolean>;
  current(): Promise<Target | null>;
  windows(): Promise<Window[]>;
  focus(window: Window, field?: string): Promise<Target | null>;
  insert(target: Target, text: string): Promise<boolean>;
  notify(message: string): Promise<void>;
}

const appNames: Record<string, string[]> = {
  浏览器: ["chrome", "chromium", "firefox", "brave", "msedge", "vivaldi", "zen"],
  谷歌浏览器: ["chrome", "chromium"],
  火狐: ["firefox"],
  微软浏览器: ["msedge"],
  编辑器: ["plain", "code", "codium", "zed", "kate", "gedit", "gnome.texteditor"],
  记事本: ["plain", "gedit", "gnome.texteditor"],
  微信: ["wechat", "weixin"],
};
const traditional = "瀏覽穀編輯記當這裡裏換輸訊選號視欄稱項筆個兩為請臺處聽寫微軟說剛";
const simplified = "浏览谷编辑记当这里里换输讯选号视栏称项笔个两为请台处听写微软说刚";
const traditionalCharacters = new RegExp(`[${traditional}]`, "gu");
const commandPrefix = /^(?:请\s*)?(?:把(?:这段话|刚才的文字|刚才那段话|它)(?:输入|填|写|放|输)到|输入到|切换到|选择|切到|填到|写到|放到|输入在|在|到)\s*/;
const optionNumber = /^(?:第|选项)?([1-9一二两三四五六七八九])(?:个|号|项|窗口)?$/;
const localTarget = new Set(["这里", "就这里", "当前位置", "当前输入框", "这个输入框", "here"]);
const cancelTarget = new Set(["取消", "取消输入", "取消听写", "算了", "cancel"]);
const choiceLimit = 9;

function normalizeCommand(value: string): string {
  return value.normalize("NFKC").replace(traditionalCharacters,
    (character) => simplified[traditional.indexOf(character)]!);
}

function searchKey(value: string): string {
  return normalizeCommand(value).toLowerCase().replace(/[^\p{Letter}\p{Number}]/gu, "");
}

function cleanCommand(text: string): string {
  return normalizeCommand(text).trim().replace(/^[\p{Punctuation}\s]+|[\p{Punctuation}\s]+$/gu, "")
    .replace(commandPrefix, "");
}

function sameWindow(left: Window, right: Window): boolean {
  return left.address === right.address && left.pid === right.pid;
}

function matchWindows(text: string, windows: readonly Window[]): Window[] {
  const query = searchKey(text);
  if (!query) return [];

  const exact = [];
  const partial = [];
  const aliases = Object.hasOwn(appNames, query) ? appNames[query]! : [];
  for (const window of windows) {
    const title = searchKey(window.title);
    const app = searchKey(window.app);
    const appParts = window.app.toLowerCase().split(/[.\-_/ ]+/);
    if (query === title || query === app || appParts.includes(query) ||
        aliases.some((alias) => alias === window.app.toLowerCase() || appParts.includes(alias))) {
      exact.push(window);
    } else if (query.length >= 2 && (title.includes(query) || app.includes(query))) {
      partial.push(window);
    }
  }
  return exact.length ? exact : partial;
}

function windowLabel(window: Window): string {
  const title = window.title.trim().replace(/\s+/g, " ");
  const app = window.app.trim().replace(/\s+/g, " ");
  if (title && app && title.toLowerCase() !== app.toLowerCase()) {
    return `${title.slice(0, 64)}（${app.slice(0, 32)}）`;
  }
  return (title || app).slice(0, 64) || "未命名窗口";
}

function resolveTarget(command: string, choices: readonly Window[], windows: readonly Window[]) {
  function select(selector: string): Window[] {
    const key = searchKey(selector);
    const number = key.match(optionNumber)?.[1];
    if (!number) return matchWindows(selector, windows);
    const index = number === "两" ? 1 : /^\d$/.test(number) ? Number(number) - 1 : "一二三四五六七八九".indexOf(number);
    const choice = choices[index];
    return choice ? windows.filter((window) => sameWindow(window, choice)) : [];
  }

  const whole = select(command);
  const key = searchKey(command);
  if (!whole.some((window) => key === searchKey(window.title) || key === searchKey(window.app))) {
    for (const separator of [...command.matchAll(/里面的|中的|里的|内的|的/g)].reverse()) {
      const field = command.slice(separator.index + separator[0].length).trim();
      const matches = select(command.slice(0, separator.index));
      if (matches.length && field) return { matches, field };
    }
  }
  return { matches: whole.length ? whole : select(command.replace(/(?:里面|里|中)$/, "")), field: undefined };
}

interface Question {
  text: string;
  choices: readonly Window[];
  selected?: Window;
  askedAt: number;
}

interface Utterance {
  question?: Question;
  target: Target | null;
}

export class Dictation {
  private question?: Question;
  private readonly utterances = new Map<number, Utterance>();

  constructor(private readonly desktop: DesktopPort, private readonly clock = () => performance.now()) {}

  async started(startedAt: number): Promise<void> {
    if (await this.desktop.locked()) return;

    const target = await this.desktop.current();
    this.utterances.set(startedAt, { question: this.question, target });
  }

  async recognized(startedAt: number, text: string): Promise<void> {
    const utterance = this.utterances.get(startedAt);
    this.utterances.delete(startedAt);
    text = text.trim();
    if (!text || !utterance || await this.desktop.locked()) return;

    if (utterance.question !== this.question) {
      // Preserve any dictation clip already in flight before asking for a target.
      if (!utterance.question && this.question && startedAt < this.question.askedAt) {
        this.question.text += ` ${text}`;
      }
    } else if (!this.question) {
      if (!await this.insert(utterance.target, text)) {
        await this.ask(text, "请问要输入到哪里？说出窗口名、应用名或编号。");
      }
    } else if (startedAt >= this.question.askedAt) {
      await this.answer(this.question, text, utterance.target);
    }
  }

  private async ask(text: string, message: string, choices?: readonly Window[], selected?: Window): Promise<void> {
    const numbered = (choices ?? await this.desktop.windows()).slice(0, choiceLimit);
    const lines = numbered.map((window, index) => `${index + 1}. ${windowLabel(window)}`);
    this.question = { text, choices: numbered, selected, askedAt: this.clock() };
    await this.desktop.notify([message, ...lines, "也可以点进输入框后说「这里」，或说「取消」。"].join("\n"));
  }

  private async insert(target: Target | null, text: string): Promise<boolean> {
    if (!target) return false;
    try {
      if (!await this.desktop.insert(target, text)) return false;
    } catch (error) {
      if (!(error instanceof InsertionUncertain)) throw error;
      await this.ask(text, "应用没有确认写入结果。请先检查输入框，再决定是否重试。");
      return true;
    }
    this.question = undefined;
    return true;
  }

  private async answer(question: Question, text: string, here: Target | null): Promise<void> {
    const command = cleanCommand(text);
    const key = searchKey(command);
    if (cancelTarget.has(key)) {
      this.question = undefined;
      await this.desktop.notify("已取消这段听写。");
      return;
    }
    if (localTarget.has(key)) {
      if (!await this.insert(here, question.text)) {
        await this.ask(question.text, "这里还没有可用的输入焦点。", undefined, question.selected);
      }
      return;
    }

    const windows = await this.desktop.windows();
    const { matches, field } = resolveTarget(command, question.choices, windows);
    if (matches.length > 1) {
      await this.ask(question.text, "有多个匹配的窗口。请说出编号或更完整的窗口名。", matches);
      return;
    }

    const selected = question.selected;
    const namedField = !matches.length && key && !optionNumber.test(key) && selected &&
      windows.find((window) => sameWindow(window, selected));
    const window = matches[0] ?? namedField;
    if (!window) {
      await this.ask(question.text, "没有找到匹配的已打开窗口。请再说一次窗口名或编号。", windows);
      return;
    }

    const target = await this.desktop.focus(window, namedField ? command : field);
    if (!await this.insert(target, question.text)) {
      await this.ask(question.text, `「${windowLabel(window)}」里还没有可用的输入焦点。请说出输入框名称。`, undefined, window);
    }
  }
}
