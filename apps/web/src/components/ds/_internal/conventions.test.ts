/**
 * Server rendering (node, no window/document) + the root-prop conventions.
 * Plan refs: §3 API conventions ("testId sets data-testid on the root", "The root takes ...rest, so
 * data-testid, aria-* and id pass through, and className merges last"), §3 Display "(server-safe)",
 * §8 SSR risk ("use client" leaves, useId), Table behaviour (loading / error / empty).
 */
import { createElement as h, type ComponentType, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Images, Sparkles } from "lucide-react";
import { Alert } from "../alert/alert";
import { AppShell } from "../app-shell/app-shell";
import { Avatar } from "../avatar/avatar";
import { Badge, Chip, Tag } from "../badge/badge";
import { Breadcrumbs } from "../breadcrumbs/breadcrumbs";
import { Button } from "../button/button";
import { Card } from "../card/card";
import { ChartCard } from "../chart-card/chart-card";
import { Divider } from "../divider/divider";
import { DropdownMenu } from "../dropdown-menu/dropdown-menu";
import { Dropzone, UploadGrid } from "../dropzone/dropzone";
import { EmptyState } from "../empty-state/empty-state";
import { Footer } from "../footer/footer";
import { FormFields, type FieldConfig } from "../form-fields/form-fields";
import { ImageFrame } from "../image-frame/image-frame";
import { Kbd } from "../kbd/kbd";
import { MediaGrid } from "../media-grid/media-grid";
import { PageHeader } from "../page-header/page-header";
import { LoadMore, Pagination } from "../pagination/pagination";
import { Progress } from "../progress/progress";
import { ScoreBadge, ScoreMeter } from "../score/score";
import { SegmentedControl } from "../segmented-control/segmented-control";
import { Skeleton } from "../skeleton/skeleton";
import { Spinner } from "../spinner/spinner";
import { Stat } from "../stat/stat";
import { StatusBadge } from "../status-badge/status-badge";
import { Stepper } from "../stepper/stepper";
import { Table, type Column } from "../table/table";
import { Tabs } from "../tabs/tabs";
import { Toaster } from "../toast/toast";
import { APP_NAV } from "@/lib/ui-config/nav";
import { GENERATION_STATUS } from "@/lib/ui-config/generation-status";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const any = (c: unknown) => c as ComponentType<any>;
const html = (el: ReactElement) => renderToString(el);
/** The outermost element's tag + attributes. */
function root(s: string) {
  const m = /^<([a-zA-Z0-9-]+)([^>]*)>/.exec(s);
  if (!m) throw new Error(`no root element in: ${s.slice(0, 120)}`);
  const attrs: Record<string, string> = {};
  for (const a of m[2].matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? "";
  return { tag: m[1], attrs };
}

type Row = { id: string; name: string; score: number | null };
const ROWS: Row[] = [
  { id: "a", name: "Alpha", score: 0.2 },
  { id: "b", name: "Bravo", score: null },
  { id: "c", name: "Charlie", score: 0.9 },
];
const COLS: Column<Row>[] = [
  { id: "name", header: "Name", cell: (r) => r.name, sortValue: (r) => r.name },
  { id: "score", header: "Score", numeric: true, cell: (r) => (r.score == null ? "—" : r.score.toFixed(2)), sortValue: (r) => r.score },
];
const tableProps = { rows: ROWS, columns: COLS, rowKey: (r: Row) => r.id, caption: "Runs" };

const FIELDS: FieldConfig[] = [
  { name: "prompt", kind: "text", label: "Prompt", testId: "f-text" },
  { name: "notes", kind: "textarea", label: "Notes", testId: "f-textarea" },
  { name: "seed", kind: "number", label: "Seed", testId: "seed-input" },
  { name: "width", kind: "select", label: "Width", options: [{ value: 512, label: "512" }, { value: 1024, label: "1024" }], testId: "f-select" },
  { name: "identity", kind: "range", label: "Identity", min: 0, max: 1, step: 0.05, testId: "f-range" },
  { name: "hd", kind: "switch", label: "HD", testId: "f-switch" },
  { name: "method", kind: "segmented", label: "Face method", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }], testId: "f-seg" },
];

describe("SSR: config-driven components render on the server with no window (plan §8)", () => {
  it("H2-SSR-01 there really is no window/document in this project", () => {
    expect(typeof window).toBe("undefined");
    expect(typeof document).toBe("undefined");
  });
  it("H2-SSR-02 Table ready: caption, defaultSort order (nulls last) and aria-sort on sortable headers", () => {
    const s = html(h(any(Table), { ...tableProps, defaultSort: { columnId: "score", direction: "desc" }, testId: "t" }));
    expect(s).toContain("<caption");
    expect(s.indexOf("Charlie")).toBeLessThan(s.indexOf("Alpha"));
    expect(s.indexOf("Alpha")).toBeLessThan(s.indexOf("Bravo"));
    expect(s).toMatch(/aria-sort="descending"/);
    expect(s).toMatch(/aria-sort="none"/);
    expect(s).toMatch(/role="region"[^>]*aria-label="Runs"[^>]*tabindex="0"|role="region"[^>]*tabindex="0"[^>]*aria-label="Runs"/i);
  });
  it("H2-SSR-03 Table loading: aria-busy, N skeleton rows, no data rows", () => {
    const s = html(h(any(Table), { ...tableProps, state: "loading", loadingRows: 4 }));
    expect(s).toMatch(/<table[^>]*aria-busy="true"/);
    expect((s.match(/<tr/g) ?? []).length).toBe(1 + 4);
    expect(s).not.toContain("Charlie");
  });
  it("H2-SSR-04 Table error: role=alert, the message, and Retry only when onRetry is given", () => {
    const withRetry = html(h(any(Table), { ...tableProps, state: "error", error: { message: "API 500", onRetry: () => {} } }));
    expect(withRetry).toMatch(/role="alert"/);
    expect(withRetry).toContain("API 500");
    expect(withRetry).toContain(">Retry<");
    const noRetry = html(h(any(Table), { ...tableProps, state: "error", error: { message: "API 500" } }));
    expect(noRetry).not.toContain(">Retry<");
  });
  it("H2-SSR-05 Table empty: default EmptyState title from the caption; a custom config wins", () => {
    expect(html(h(any(Table), { ...tableProps, rows: [] }))).toContain("No runs yet");
    expect(html(h(any(Table), { ...tableProps, rows: undefined }))).toContain("No runs yet");
    const custom = html(h(any(Table), { ...tableProps, rows: [], empty: { title: "Nothing here", body: "Try again" } }));
    expect(custom).toContain("Nothing here");
    expect(custom).toContain("Try again");
  });
  it("H2-SSR-06 AppShell on /generations/42 marks Gallery (only) as the current page, without window", () => {
    const s = html(h(any(AppShell), { nav: APP_NAV, brand: "ClipCart", pathname: "/generations/42", testId: "shell" }, "content"));
    const current = [...s.matchAll(/<a[^>]*aria-current="page"[^>]*>/g)];
    expect(current).toHaveLength(1);
    expect(current[0][0]).toContain('href="/gallery"');
    expect(root(s).attrs["data-testid"]).toBe("shell");
  });
  it("H2-SSR-07 FormFields renders every field kind with native controls, ids and testIds on the controls", () => {
    const s = html(h(any(FormFields), { fields: FIELDS, values: { method: "a", identity: 0.5, width: 512 }, onChange: () => {} }));
    expect(s).toMatch(/<input[^>]*data-testid="f-text"/);
    expect(s).toMatch(/<textarea[^>]*data-testid="f-textarea"/);
    expect(s).toMatch(/<input[^>]*type="number"[^>]*data-testid="seed-input"|<input[^>]*data-testid="seed-input"[^>]*type="number"/);
    expect(s).toMatch(/<select[^>]*data-testid="f-select"/);
    expect(s).toMatch(/<input[^>]*id="identity"[^>]*type="range"/);
    expect(s).toMatch(/<input[^>]*type="checkbox"[^>]*role="switch"[^>]*data-testid="f-switch"/);
    expect(s).toMatch(/role="radiogroup"[^>]*aria-label="Face method"/);
    for (const id of ["prompt", "notes", "seed", "width", "identity", "hd"]) expect(s).toMatch(new RegExp(`id="${id}"`));
  });
  it("H2-SSR-08 SegmentedControl radio and pressed modes render their roles on the server", () => {
    const opts = [{ value: "x", label: "X", testId: "opt-x" }, { value: "y", label: "Y" }];
    const r = html(h(any(SegmentedControl), { label: "Pick", options: opts, value: undefined, onValueChange: () => {} }));
    expect(r).toMatch(/role="radiogroup"/);
    expect(r).toMatch(/<button[^>]*role="radio"[^>]*aria-checked="false"[^>]*tabindex="0"[^>]*data-testid="opt-x"|<button[^>]*data-testid="opt-x"/);
    const p = html(h(any(SegmentedControl), { label: "Filter", mode: "pressed", options: opts, value: "y", onValueChange: () => {} }));
    expect(p).toMatch(/role="group"/);
    expect(p).toMatch(/aria-pressed="true"[^>]*>Y|aria-pressed="true"/);
    expect(p).not.toMatch(/role="radio"/);
  });
  it("H2-SSR-09 Dropzone + UploadGrid render on the server (hidden native input with inputTestId; live region present)", () => {
    const s = html(h(any(Dropzone), { label: "Add photos", accept: ["image/jpeg", "image/png"], onFiles: () => {}, inputTestId: "photo-input", testId: "dz" }));
    expect(s).toMatch(/<input[^>]*type="file"[^>]*accept="image\/jpeg,image\/png"[^>]*data-testid="photo-input"/);
    expect(s).toMatch(/aria-live="polite"/);
    const g = html(h(any(UploadGrid), { items: [{ key: "1", name: "a.jpg", status: "uploading", progress: 40 }, { key: "2", name: "b.jpg", status: "error", error: "Too big" }], onRetry: () => {}, onRemove: () => {} }));
    expect(g).toContain('role="progressbar"');
    expect(g).toContain("Too big");
    expect(g).toContain('aria-label="Retry b.jpg"');
    expect(html(h(any(UploadGrid), { items: [] }))).toBe("");
  });
  it("H2-SSR-10 StatusBadge renders every GENERATION_STATUS label + data-status; unknown status falls back to its raw text", () => {
    for (const [k, v] of Object.entries(GENERATION_STATUS)) {
      const s = html(h(any(StatusBadge), { status: k, config: GENERATION_STATUS }));
      expect(s).toContain(`data-status="${k}"`);
      expect(s).toContain(v.label);
    }
    expect(html(h(any(StatusBadge), { status: "archived", config: GENERATION_STATUS }))).toContain("archived");
  });
  it("H2-SSR-11 ScoreBadge/ScoreMeter: null value hides the number; meter becomes role=img with a 'no score' name", () => {
    const b = html(h(any(ScoreBadge), { value: null, label: "No face", tone: "none" }));
    expect(b).not.toMatch(/tabular-nums/);
    expect(html(h(any(ScoreBadge), { value: 0.61234, digits: 3, label: "Strong", tone: "strong" }))).toContain("0.612");
    const m = html(h(any(ScoreMeter), { value: null, label: "ArcFace", tone: "none" }));
    expect(m).toContain('role="img"');
    expect(m).toContain('aria-label="ArcFace: no score"');
    const clamp = html(h(any(ScoreMeter), { value: 1.7, label: "ArcFace", tone: "strong" }));
    expect(clamp).toContain("width:100%");
  });
  it("H2-SSR-12 Toaster and a closed DropdownMenu render on the server", () => {
    expect(() => html(h(any(Toaster), {}))).not.toThrow();
    const d = html(h(any(DropdownMenu), { trigger: h("button", { type: "button" }, "More"), items: [{ id: "a", label: "Open" }] }));
    expect(d).toContain(">More<");
    expect(d).not.toContain("Open");
  });
});

/**
 * Root conventions. Each entry renders a component with testId + className + id + aria-describedby
 * + data-foo and checks the OUTERMOST element.
 */
const icon = Sparkles;
const CASES: [string, unknown, Record<string, unknown>][] = [
  ["Badge", Badge, { children: "x" }],
  ["Tag", Tag, { children: "x" }],
  ["Chip", Chip, { children: "x" }],
  ["StatusBadge", StatusBadge, { status: "running", config: GENERATION_STATUS }],
  ["ScoreBadge", ScoreBadge, { value: 0.5, label: "Likely", tone: "likely" }],
  ["ScoreMeter", ScoreMeter, { value: 0.5, label: "ArcFace", tone: "likely" }],
  ["Alert", Alert, { children: "x" }],
  ["EmptyState", EmptyState, { title: "Empty" }],
  ["Card", Card, { children: "x" }],
  ["Stat", Stat, { label: "Runs", value: 3 }],
  ["Kbd", Kbd, { keys: ["Ctrl", "Enter"] }],
  ["Divider", Divider, {}],
  ["Spinner", Spinner, {}],
  ["Skeleton", Skeleton, {}],
  ["Progress", Progress, { value: 30, label: "Upload" }],
  ["Stepper", Stepper, { steps: [{ id: "a", label: "A" }, { id: "b", label: "B" }], current: 0 }],
  ["Avatar", Avatar, { name: "Ada Lovelace" }],
  ["ImageFrame", ImageFrame, { src: null, alt: "" }],
  ["MediaGrid", MediaGrid, { children: "x" }],
  ["PageHeader", PageHeader, { title: "Title" }],
  ["Breadcrumbs", Breadcrumbs, { items: [{ label: "Home", href: "/" }, { label: "Here" }] }],
  ["Footer", Footer, { brand: "ClipCart" }],
  ["Pagination", Pagination, { page: 1, pageCount: 5, onPageChange: () => {} }],
  ["LoadMore", LoadMore, { shown: 10, total: 20, hasMore: true, onLoadMore: () => {} }],
  ["ChartCard", ChartCard, { title: "Chart", data: { columns: ["a", "b"], rows: [["x", 1]] } }],
  ["Button", Button, { children: "Go" }],
  ["Table", Table, tableProps],
  ["SegmentedControl", SegmentedControl, { label: "Pick", options: [{ value: "a", label: "A" }], value: "a", onValueChange: () => {} }],
  ["Dropzone", Dropzone, { label: "Add photos", onFiles: () => {} }],
  ["UploadGrid", UploadGrid, { items: [{ key: "1", name: "a.jpg", status: "done" }] }],
  ["Tabs", Tabs, { label: "Tabs", items: [{ value: "a", label: "A", content: "a" }] }],
  ["FormFields", FormFields, { fields: FIELDS.slice(0, 1), values: {}, onChange: () => {} }],
  ["AppShell", AppShell, { nav: { primary: [{ id: "g", label: "G", href: "/g", icon: Images }] }, brand: "B", pathname: "/g", children: "c" }],
];
void icon;

describe("root conventions: testId → data-testid on the root, className merges last (plan §3 API conventions)", () => {
  it.each(CASES)("H2-ROOT-testId+className %s", (_name, C, props) => {
    const s = html(h(any(C), { ...props, testId: "hz-tid", className: "hz-cls" }));
    const r = root(s);
    expect(r.attrs["data-testid"], "data-testid on root").toBe("hz-tid");
    expect((r.attrs.class ?? "").trim().split(/\s+/).at(-1), "className is the last class on the root").toBe("hz-cls");
  });
});

describe("root conventions: ...rest passthrough of id / aria-* / data-* (plan §3 'The root takes ...rest')", () => {
  it("H2-REST-01 every component forwards id, aria-describedby and data-* to its root (one aggregate check)", () => {
    const missing: string[] = [];
    for (const [name, C, props] of CASES) {
      const r = root(html(h(any(C), { ...props, id: "hz-id", "aria-describedby": "hz-desc", "data-foo": "bar" })));
      if (r.attrs.id !== "hz-id" || r.attrs["aria-describedby"] !== "hz-desc" || r.attrs["data-foo"] !== "bar") missing.push(name);
    }
    expect(missing, "components whose root drops ...rest").toEqual([]);
  });
});

describe("FormFields robustness", () => {
  it("H2-FF-SSR-01 duplicate field names render once and warn (no duplicate ids)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = html(h(any(FormFields), { fields: [FIELDS[0], { ...FIELDS[0], label: "Again" }], values: {}, onChange: () => {} }));
    expect((s.match(/id="prompt"/g) ?? []).length).toBe(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
