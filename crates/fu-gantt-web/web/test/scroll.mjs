/**
 * 縦スクロールのがたつきを、実ブラウザで測る。
 *
 * サーバーは要らない。グリッドの JS と CSS と、行を大量に入れた /grid を返す
 * 小さな偽ホストをこの中で立てる。
 *
 *   node test/scroll.mjs
 *
 * 見るのは 4 つ:
 * - 連続ホイール中のフレーム間隔（16.7ms を大きく越えるとカクつく）
 * - 表とチャートの scrollTop のずれ（0 でなければ行とバーが上下にずれて見える）
 * - 引き戻し（下に送っているのに scrollTop が前のフレームより減った回数）
 * - 窓が動いたときの描き直し 1 回あたりの実測時間（JS + レイアウト）
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import puppeteer from "puppeteer-core";

const here = new URL("..", import.meta.url);
const JS = readFileSync(new URL("dist/grid.js", here));
const CSS = readFileSync(new URL("dist/grid.css", here));
const GOLDEN = JSON.parse(
  readFileSync(new URL("../../../apps/fugantt/tests/golden/grid.json", here), "utf8"),
);
const CHROME =
  process.env["CHROME"] ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function makeGrid(rows) {
  const leaf = GOLDEN.tasks.find((task) => !task.has_children);
  return {
    ...GOLDEN,
    // Show all built-in columns so left pane has realistic horizontal width & cells.
    hidden_columns: [],
    leaves: [
      { id: "l1", assignee: "山田", start: "2026-08-10", end: "2026-08-12", note: "夏休み", kind: "off" },
      { id: "l2", assignee: "佐藤", start: "2026-08-19", end: "2026-08-20", note: "", kind: "off" },
    ],
    tasks: Array.from({ length: rows }, (_, i) => ({
      ...leaf,
      id: `t${i}`,
      name: `機能モジュール ${i} の詳細設計とレビュー`,
      depth: i % 5 === 0 ? 0 : 1,
      assignee: i % 2 === 0 ? "山田" : "佐藤",
      progress: (i * 17) % 100,
      has_children: false,
    })),
  };
}

let currentRows = 2000;
const pageHtml = `<!doctype html><meta charset="utf-8">
<link rel="stylesheet" href="/grid.css">
<style>html,body{margin:0;height:100%}#fugantt-grid{height:100vh;display:flex;flex-direction:column}</style>
<div id="fugantt-grid" data-project="p"></div>
<script src="/grid.js" defer></script>`;

const server = createServer((request, response) => {
  const path = new URL(request.url, "http://x").pathname;
  const send = (type, body) => {
    response.writeHead(200, { "content-type": type });
    response.end(body);
  };

  if (path === "/") return send("text/html; charset=utf-8", pageHtml);
  if (path === "/grid.js") return send("text/javascript", JS);
  if (path === "/grid.css") return send("text/css", CSS);
  if (path.endsWith("/grid")) return send("application/json", JSON.stringify(makeGrid(currentRows)));
  if (path.endsWith("/live")) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    return;
  }
  response.writeHead(404);
  response.end();
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const port = server.address().port;

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: "new",
  args: ["--no-sandbox"],
});

const summary = [];

for (const rows of [500, 2000, 10000]) {
  currentRows = rows;
  const tab = await browser.newPage();
  await tab.setViewport({ width: 1600, height: 900 });
  await tab.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });
  await tab.waitForSelector(".fg-pane-left .fg-row.fg-data", { timeout: 20000 });
  await new Promise((done) => setTimeout(done, 400));

  // 1. Measure synchronous scroll + layout cost when advancing across 120 rows (step = 18px, ~213 steps).
  const syncStats = await tab.evaluate(async () => {
    const left = document.querySelector(".fg-pane-left");
    const chart = document.querySelector(".fg-pane-chart");
    const costs = [];
    let rebuilds = 0;
    let firstSeen = left.querySelector(".fg-row.fg-data")?.dataset.index;

    for (let i = 0; i < 220; i++) {
      const t0 = performance.now();
      left.scrollTop += 18;
      // Dispatch scroll synchronously the way the browser does before paint, then force layout.
      left.dispatchEvent(new Event("scroll"));
      void left.offsetHeight;
      void chart.offsetHeight;
      const elapsed = performance.now() - t0;
      const nowFirst = left.querySelector(".fg-row.fg-data")?.dataset.index;
      if (nowFirst !== firstSeen) {
        rebuilds++;
        firstSeen = nowFirst;
      }
      costs.push(elapsed);
    }
    costs.sort((a, b) => a - b);
    const nonZero = costs.filter((c) => c > 0.3);
    return {
      rebuilds,
      totalMs: +costs.reduce((a, b) => a + b, 0).toFixed(1),
      stepP50: +costs[Math.floor(costs.length * 0.5)].toFixed(2),
      stepP95: +costs[Math.floor(costs.length * 0.95)].toFixed(2),
      stepMax: +costs.at(-1).toFixed(2),
      rebuildMedian: nonZero.length ? +nonZero[Math.floor(nonZero.length * 0.5)].toFixed(2) : 0,
    };
  });

  // Reset to top for real wheel gesture test.
  await tab.evaluate(() => {
    const left = document.querySelector(".fg-pane-left");
    const chart = document.querySelector(".fg-pane-chart");
    left.scrollTop = 0;
    chart.scrollTop = 0;
  });
  await new Promise((done) => setTimeout(done, 200));

  const box = await tab.$eval(".fg-pane-left", (pane) => {
    const rect = pane.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await tab.mouse.move(box.x, box.y);

  // 2. Real wheel stream paced inside browser frames + CDP wheel events.
  await tab.evaluate(() => {
    const left = document.querySelector(".fg-pane-left");
    const chart = document.querySelector(".fg-pane-chart");
    window.__frames = [];
    window.__pullbacks = 0;
    let maxSeen = 0;
    left.addEventListener("scroll", () => {
      if (left.scrollTop + 0.5 < maxSeen) window.__pullbacks++;
      if (left.scrollTop > maxSeen) maxSeen = left.scrollTop;
    });
    let last = performance.now();
    const tick = (now) => {
      window.__frames.push({ dt: now - last, left: left.scrollTop, chart: chart.scrollTop });
      last = now;
      if (!window.__stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  const cdp = await tab.createCDPSession();
  // Send 180 trackpad-style wheel ticks ~8ms apart (simulating 120Hz trackpad inertia).
  for (let i = 0; i < 180; i++) {
    const deltaY = 10 + (i % 7) * 4;
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: Math.round(box.x),
      y: Math.round(box.y),
      deltaX: 0,
      deltaY,
    });
    await new Promise((done) => setTimeout(done, 6));
  }
  await new Promise((done) => setTimeout(done, 250));

  const wheelStats = await tab.evaluate(() => {
    window.__stop = true;
    return { frames: window.__frames.slice(2), pullbacks: window.__pullbacks };
  });

  const moving = wheelStats.frames.filter(
    (frame, i) => i > 0 && (frame.left !== wheelStats.frames[i - 1].left || frame.chart !== wheelStats.frames[i - 1].chart),
  );
  const dts = moving.map((frame) => frame.dt).sort((a, b) => a - b);
  const pick = (q) => (dts.length ? +dts[Math.min(dts.length - 1, Math.floor(dts.length * q))].toFixed(1) : 0);
  const gaps = moving.map((frame) => Math.abs(frame.left - frame.chart));

  summary.push({
    rows,
    "rebuilds / 220 steps": syncStats.rebuilds,
    "220 steps total (ms)": syncStats.totalMs,
    "rebuild median (ms)": syncStats.rebuildMedian,
    "step max (ms)": syncStats.stepMax,
    "wheel frames": moving.length,
    "dt p95 (ms)": pick(0.95),
    "dt max (ms)": pick(1),
    "dropped (>25ms)": dts.filter((dt) => dt > 25).length,
    "pane gap frames": gaps.filter((gap) => gap > 0.5).length,
    "pane gap max (px)": gaps.length ? +Math.max(...gaps).toFixed(1) : 0,
    "pullbacks": wheelStats.pullbacks,
    "final scrollTop": Math.round(wheelStats.frames.at(-1)?.left ?? 0),
  });

  await tab.close();
}

console.table(summary);
await browser.close();
server.close();
