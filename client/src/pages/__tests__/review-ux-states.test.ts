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
    expect(REVIEW).toMatch(/const canApprove = advice\?\.admission\.ok === true && advice\?\.verdict !== 'no' && !stale && !draftPriority\.over;/);
  });
});

describe('复核台 · 空态与错误态', () => {
  it('★ 页签：待审批 / 审批记录（不再是待审批 / 全部）', () => {
    expect(REVIEW).toMatch(/tab-pending/);
    expect(REVIEW).toMatch(/tab-handled/);
    expect(REVIEW).not.toMatch(/setFilter\('all'\)/);
  });

  it('★ 空态明确「没有待审批申请 ≠ 没有审批记录」+ 查看审批记录入口', () => {
    expect(REVIEW).toMatch(/当前没有待审批申请，并非没有审批记录/);
    expect(REVIEW).toMatch(/查看审批记录/);
  });

  it('★ 待审批为空且存在已处理记录时自动落到审批记录（默认不停在空白；仅首次未触碰、无搜索词、以 counts 为准）', () => {
    // 新实现：纯函数 shouldAutoFallback（!q.trim && !tabTouched && !autoDone && counts.pending===0 && counts.handled>0）
    expect(REVIEW).toContain('shouldAutoFallback({');
    expect(REVIEW).toContain('pending: d.counts?.pending ?? 0');
    expect(REVIEW).toContain('handled: d.counts?.handled || 0');
    expect(REVIEW).toMatch(/setFilter\('handled'\)/);
    // 不再用当前筛选后的 list.length 判定（搜索 pending 无匹配 ≠ 没有待审批）
    expect(REVIEW).not.toMatch(/filter === 'pending' && list\.length === 0/);
  });

  it('★ 历史记录只读（不再显示改规格/通过按钮）+ 展示审批人/时间/意见/workloadId + 动作流水', () => {
    expect(REVIEW).toMatch(/review-history-detail/);
    expect(REVIEW).toMatch(/审批动作流水/);
    expect(REVIEW).toMatch(/review-events/);
    expect(REVIEW).toMatch(/审批人/);
    expect(REVIEW).toMatch(/workloadId/);
    expect(REVIEW).toMatch(/hidden=\{selected\.status !== 'pending'\}/);
  });

  it('★ P2-6 旧记录无事件流水：明确标历史数据与记录起始日，不编造动作', () => {
    expect(REVIEW).toMatch(/review-events-legacy/);
    expect(REVIEW).toMatch(/事件流水自 2026-12-16 起记录，此申请为历史数据；最终状态见上方/);
    expect(REVIEW).not.toMatch(/暂无动作记录/);
  });

  it('★ 地址栏/搜索：可按标题/申请人/workloadId 搜', () => {
    expect(REVIEW).toMatch(/review-search/);
    expect(REVIEW).toMatch(/qs\.set\('q', q\.trim\(\)\)/);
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

describe('P3 A/C/D/F（Apply / Review）', () => {
  it('A Apply 错误态分层：独立加载错误块 + 重新加载 + 挂载失败块 + 表单提示按内容', () => {
    expect(APPLY).toMatch(/apply-load-error/);
    expect(APPLY).toMatch(/申请信息加载失败/);
    expect(APPLY).toMatch(/重新加载/);
    expect(APPLY).toMatch(/apply-mounts-error/);
    expect(APPLY).toMatch(/挂载清单加载失败/);
    expect(APPLY).toMatch(/formHasContent/);
    expect(APPLY).toMatch(/loadMounts/);
  });

  it('A/C Apply：应用内撤回确认 + withdrawn 五态 + 驳回理由', () => {
    expect(APPLY).not.toMatch(/window\.confirm/);
    expect(APPLY).toMatch(/withdraw-confirm-dialog/);
    expect(APPLY).toMatch(/记录保留为已撤回/);
    expect(APPLY).toMatch(/withdrawn: \{ label: '已撤回'/);
    expect(APPLY).toMatch(/驳回理由/);
    expect(APPLY).toMatch(/withdrawingId/);
  });

  it('C Review：withdrawn 展示「已撤回」', () => {
    expect(REVIEW).toMatch(/withdrawn/);
    expect(REVIEW).toMatch(/已撤回/);
  });

  it('D/F Review 事件时间线：筛选分页 + 失败态 + 旧数据边界', () => {
    expect(REVIEW).toMatch(/review-events-filters/);
    expect(REVIEW).toMatch(/review-events-pager/);
    expect(REVIEW).toMatch(/review-events-error/);
    expect(REVIEW).toMatch(/review-events-empty/);
    expect(REVIEW).toMatch(/当前筛选下没有动作记录/);
    expect(REVIEW).toMatch(/isLegacyRequest\(selected\.createdAt\)/);
  });
});

describe('P0/P1 档位前端（Apply / Review / Cloud）', () => {
  it('Apply：档位单选（能力驱动）、P0 确认弹窗、行内超限、不再有旧 32 卡句', () => {
    expect(APPLY).toMatch(/priority-selector/);
    expect(APPLY).toMatch(/priority-option-/);
    expect(APPLY).toMatch(/p0-confirm-dialog/);
    expect(APPLY).toMatch(/priority-over-limit/);
    expect(APPLY).toMatch(/priority-not-applicable/);
    expect(APPLY).toMatch(/fetchPriorityRules/);
    expect(APPLY).not.toMatch(/单次上限 32 卡/);
    expect(APPLY).toMatch(/priorityLevel,/);
  });

  it('Review：PriorityBadge、只读档位预检卡、快照摘要、退回理由模板', () => {
    expect(REVIEW).toMatch(/PriorityBadge/);
    expect(REVIEW).toMatch(/priority-precheck-card/);
    expect(REVIEW).toMatch(/priority-snapshot-summary/);
    expect(REVIEW).toMatch(/reject-template-btn/);
    expect(REVIEW).toMatch(/levelZoneLabel/);
  });
});

describe('E · AI 意见快照（Review.tsx）', () => {
  it('待审批：最新快照卡（时间/模型/规则结论/建议文本截断/非审批结论）；无快照显示「尚未运行 AI 复核」', () => {
    expect(REVIEW).toMatch(/advice-snapshot-card/);
    expect(REVIEW).toMatch(/AI 建议，非审批结论/);
    expect(REVIEW).toMatch(/尚未运行 AI 复核/);
    expect(REVIEW).toMatch(/建议文本已截断/);
    expect(REVIEW).toMatch(/规格已修改，旧 AI 意见已失效/);
  });
  it('已处理：只显示引用的快照，无 → 「未记录 AI 意见」不重算', () => {
    expect(REVIEW).toMatch(/未记录 AI 意见/);
    expect(REVIEW).toMatch(/referencedAdviceId/);
    expect(REVIEW).toMatch(/advice-runs/);
  });
  it('runPrecheck 带 requestId；approve/reject 带 adviceId', () => {
    expect(REVIEW).toMatch(/requestId: selected\.id/);
    expect(REVIEW).toMatch(/adviceId: advice\?\.adviceId \|\| undefined/);
  });
});

  describe('Review 档位预检按申请配额/draft 修复', () => {
    it('规则请求使用当前申请 quotaId，而不是默认配额', () => {
      expect(REVIEW).toMatch(/selectedQuotaId/);
      expect(REVIEW).toMatch(/fetchPriorityRules\(selectedQuotaId \|\| undefined\)/);
      expect(REVIEW).not.toMatch(/fetchPriorityRules\(\)\.then/);
    });
    it('预检使用 draft 总量/上限/超限提示，不再用 selected.totalCards 显示合计', () => {
      expect(REVIEW).toMatch(/computeDraftTotalCards\(draft, selected\)/);
      expect(REVIEW).toMatch(/拟批准合计 \$\{draftTotalCards\} 卡/);
      expect(REVIEW).toMatch(/priority-draft-over-limit/);
      expect(REVIEW).not.toMatch(/合计 \$\{selected\.totalCards\} 卡 \/ 当前档位上限/);
    });
  });

  describe('#394 旧审批快照 UI 兼容断言', () => {
    it('无档位策略字段的旧快照不回填，显示历史快照文案；有策略才显示快照摘要', () => {
      expect(REVIEW).toContain("历史快照（旧审批未记录档位策略，不回填）");
      expect(REVIEW).toMatch(/const hasPolicy = \['priorityPolicy', 'quotaGpuType', 'zone', 'capCards'\]/);
      expect(REVIEW).toMatch(/hasPolicy\n\s*\?/);
      expect(REVIEW).toMatch(/priority-snapshot-summary/);
    });
  });
