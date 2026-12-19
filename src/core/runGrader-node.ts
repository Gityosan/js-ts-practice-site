import { API, ModuleKind } from "typescript/sync";
import { ScriptTarget } from "typescript/ast";
import { deepEqual } from "../grade/deepEqual";
import { friendly } from "../grade/friendly";
import { fmt } from "../grade/fmt";
import type { GradeResult, CaseResult } from "../grade/types";
import { graders } from "../graders/registry";

export type { GradeResult, CaseResult };

// TypeScript 7 では従来の JS API（ts.transpileModule など）が無くなり、
// ネイティブ（Go）のコンパイラに問い合わせる typescript/sync の API に変わった。
// API はコンパイラのプロセスを起動するので、テスト実行中は 1 つを使い回す。
let tsApi: API | undefined;

function transpileTs(code: string): string {
  tsApi ??= new API();
  return tsApi.transpileModule(code, {
    compilerOptions: { target: ScriptTarget.ES2020, module: ModuleKind.ESNext, strict: false },
  }).outputText;
}

export async function runGrader(problemId: string, learnerTs: string): Promise<GradeResult> {
  const g = await graders[problemId]();
  const results: CaseResult[] = [];

  // rust はローカルの rustc でコンパイル・実行する（テスト側で rustc の有無を確認する）。
  if (g.kind === "rust") {
    const [{ gradeRust }, { localRustExecutor }] = await Promise.all([
      import("../grade/rust"),
      import("../grade/rust-local"),
    ]);
    const rustResults = await gradeRust(g, learnerTs, localRustExecutor);
    return {
      passed: rustResults.filter((r) => r.passed).length,
      total: rustResults.length,
      results: rustResults,
      status: "ok",
    };
  }

  // cli（jq 等）は学習者コードがそのままコマンド。TS 変換は掛けない。
  if (g.kind === "cli") {
    // sh（@wasmer/sdk）はブラウザのメインスレッド専用。Node 採点（テスト）では対象外。
    if (g.runtime === "sh") {
      return {
        passed: 0,
        total: g.cases.length,
        results: g.cases.map((c, i) => ({
          label: c.label ?? `ケース${i + 1}`,
          passed: false,
          detail: "sh ランタイムはブラウザ専用のため Node では採点しません",
        })),
        status: "ok",
      };
    }
    const { getJq, gradeJqCase } = await import("../grade/jq");
    const jq = await getJq();
    for (let i = 0; i < g.cases.length; i++) {
      const c = g.cases[i];
      results.push(gradeJqCase(jq, c, learnerTs, c.label ?? `ケース${i + 1}`));
    }
    const bonus: CaseResult[] = [];
    if (g.bonusCases) {
      for (const bc of g.bonusCases) {
        if (new RegExp(bc.pattern).test(learnerTs)) {
          bonus.push({ label: bc.label, passed: true, bonus: true });
        }
      }
    }
    return {
      passed: results.filter((r) => r.passed).length,
      total: results.length,
      results: [...results, ...bonus],
      status: "ok",
    };
  }

  const learnerJs = transpileTs(learnerTs);

  if (g.kind === "io") {
    const fn = new Function(`${learnerJs}; return ${g.entry ?? "solve"};`)();
    let firstOutput: unknown;
    let firstInput: unknown[] | undefined;
    for (let i = 0; i < g.cases.length; i++) {
      const c = g.cases[i];
      const label = c.label ?? `ケース${i + 1}`;
      try {
        const out = await fn(...c.input);
        if (i === 0) {
          firstOutput = out;
          firstInput = c.input;
        }
        if (g.outputSchema && !g.outputSchema.safeParse(out).success) {
          results.push({ label, passed: false, detail: "形が違う" });
          continue;
        }
        const ok = c.skipValueCheck
          ? true
          : deepEqual(out, c.expected, { epsilon: c.epsilon ?? 1e-9, unordered: c.unordered });
        results.push({
          label,
          passed: ok,
          detail: ok ? undefined : `期待 ${fmt(c.expected)} / 実際 ${fmt(out)}`,
          output: c.skipValueCheck ? out : undefined,
        });
      } catch (err) {
        results.push({ label, passed: false, detail: friendly(err).message });
      }
    }
    if (g.assertMethod) {
      const m = g.assertMethod;
      const used = new RegExp(`(?:Object\\.${m}|\\.${m})\\s*\\(`).test(learnerJs);
      results.push({
        label: `\`.${m}()\` を使った`,
        passed: used,
        detail: used ? undefined : `\`.${m}()\` を使ってみよう`,
      });
    }
    const bonusResults: CaseResult[] = [];
    if (g.bonusCases) {
      for (const bc of g.bonusCases) {
        if (new RegExp(bc.pattern).test(learnerJs)) {
          bonusResults.push({ label: bc.label, passed: true, bonus: true });
        }
      }
    }
    const allResults = [...results, ...bonusResults];
    let visual;
    if (g.visualize && firstInput) {
      try {
        visual = g.visualize(firstOutput, firstInput);
      } catch {
        // 視覚化失敗は採点に影響させない
      }
    }
    return {
      passed: results.filter((r) => r.passed).length,
      total: results.length,
      results: allResults,
      status: "ok",
      visual,
    };
  } else {
    const scope = g.setupMocks();
    try {
      const run = new Function(...Object.keys(scope), learnerJs);
      await run(...Object.values(scope));
    } catch {
      // partial credit: evaluate asserts on current scope state
    }
    for (const a of g.asserts) {
      let passed = false;
      try {
        passed = a.check(scope);
      } catch {
        passed = false;
      }
      results.push({ label: a.label, passed });
    }
    const stateBonusResults: CaseResult[] = [];
    if (g.bonusCases) {
      for (const bc of g.bonusCases) {
        if (new RegExp(bc.pattern).test(learnerJs)) {
          stateBonusResults.push({ label: bc.label, passed: true, bonus: true });
        }
      }
    }
    let stateVisual;
    if (g.visualize) {
      try {
        stateVisual = g.visualize(scope);
      } catch {
        // 視覚化失敗は採点に影響させない
      }
    }
    return {
      passed: results.filter((r) => r.passed).length,
      total: results.length,
      results: [...results, ...stateBonusResults],
      status: "ok",
      visual: stateVisual,
    };
  }
}
