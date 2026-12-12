/**
 * 复核台与申请页的状态展示（P2.2 第 3 项）。
 *
 * 打磨的是「用户不知所措」的几种场景，所以断言也针对这些：
 *   · 改规格后旧结论必须视觉上失效（不只是小字提示）
 *   · 空态要能区分「筛选后为空」和「真的没有」
 *   · 失败要能重试、且告知表单内容还在
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REVIEW = readFileSync(resolve(HERE, '../Review.tsx'), 'utf8');
const APPLY = readFileSync(resolve(HERE, '../Apply.tsx'), 'utf8');

describe('复核台 · stale 视觉反馈', () => {
  it('stale 时三块结论整体降透明度（不只是文字提示）', () => {
    expect(REVIEW).toMatch(/stale && advice \? 'border-dark-700\/40 opacity-40'/);
    expect(REVIEW).toMatch(/stale && precheck \? 'opacity-40'/);
  });

  it('stale 时顶部有醒目警示条', () => {
    expect(REVIEW).toMatch(/规格已修改，下面三块结论是基于/);
  });

  it('stale 时通过按钮被禁用（不能拿旧结论批准）', () => {
    expect(REVIEW).toMatch(/const canApprove = advice\?\.admission\.ok === true && advice\?\.verdict !== 'no' && !stale;/);
  });
});

describe('复核台 · 空态与错误态', () => {
  it('待审为空时提供「看全部申请」的出口', () => {
    expect(REVIEW).toMatch(/没有待审批的申请/);
    expect(REVIEW).toMatch(/看全部申请/);
  });

  it('加载态用骨架而不是一行文字', () => {
    expect(REVIEW).toMatch(/animate-pulse/);
  });

  it('失败提示带「重试」', () => {
    expect(REVIEW).toMatch(/!msg\.ok && \(\s*<button[^>]*className=\{btn\}[^>]*onClick=\{\(\) => void load\(\)\}/s);
  });

  it('未选中且列表非空时给引导，而不是空白面板', () => {
    expect(REVIEW).toMatch(/从左边选择一条申请开始复核/);
  });
});

describe('申请页 · 状态展示', () => {
  it('加载态用骨架', () => {
    expect(APPLY).toMatch(/h-32 animate-pulse/);
  });

  it('提交失败时告知表单内容还在（不用重填）', () => {
    expect(APPLY).toMatch(/表单内容已保留，修改后可再次提交/);
  });
});
