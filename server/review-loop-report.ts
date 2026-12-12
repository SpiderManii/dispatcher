// Prints whether short reviews cut rework, from <home>/metrics/review-loop.jsonl (written at dispatch).
// Run: npx tsx server/review-loop-report.ts [home]
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { reviewLoopReport, type ReviewLoopEntry } from "./review-tier";

const home = process.argv[2] ?? path.join(os.homedir(), ".paseo", "dispatch-center");
const file = path.join(home, "metrics", "review-loop.jsonl");
const entries: ReviewLoopEntry[] = existsSync(file)
  ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ReviewLoopEntry)
  : [];
const { rows, shortReviews } = reviewLoopReport(entries);
console.log(`短审 ${shortReviews} 次；敏感开发卡 ${rows.reduce((sum, row) => sum + row.cards, 0)} 张（${file}）`);
for (const row of rows)
  console.log(`${row.preReview}：${row.cards} 张，返修 ${row.reworked}（${row.cards ? Math.round((row.reworked / row.cards) * 100) : 0}%）\n  ${row.titles.join("\n  ")}`);
