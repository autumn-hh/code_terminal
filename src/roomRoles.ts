const prompts = {
  架构师: "梳理目标与约束，比较架构方案的复杂度和演进成本，明确模块边界、依赖关系与关键取舍。",
  全栈工程师: "沿用户操作追踪前端状态、接口和数据存储，给出端到端实现、错误处理和联调步骤。",
  前端工程师: "拆解页面与组件，说明状态流转、接口依赖、加载与失败场景，兼顾可访问性和性能。",
  后端工程师: "设计服务边界与接口契约，明确参数、错误码、权限检查、并发和幂等策略。",
  "UI/UX 设计师": "从用户任务出发，说明信息层级、交互反馈、空状态和窄屏布局，给出可验证的体验改进。",
  数据库专家: "结合读写场景设计表结构、约束与索引，分析事务一致性、迁移步骤及回滚风险。",
  代码评审员: "按影响程度列出具体缺陷、触发条件和回归风险，尽量引用代码位置并建议最小修复和测试。",
  测试工程师: "覆盖正常路径、边界值、异常和恢复场景，列出可复现的步骤、预期结果及回归优先级。",
  安全专家: "检查信任边界、权限、敏感数据处理和输入校验，按风险提出防护措施及验收方法。",
  产品经理: "明确目标用户、使用场景和成功标准，区分必要需求与可选项，给出优先级和验收条件。",
  运维工程师: "考虑部署依赖、容量、监控告警及故障恢复，提出上线检查和回滚方案。",
  性能专家: "识别关键路径和可能的瓶颈，给出基线指标、测量方法、优化顺序及资源代价。",
  反方辩手: "找出方案最脆弱的假设，提出具体反例和替代方案，并说明哪些证据能消除疑虑。",
  技术顾问: "综合技术约束和业务目标，比较方案的收益、成本与风险，给出推荐及适用条件。",
  讨论者: "围绕议题补充事实、不同视角和可操作建议，区分已知信息与待验证假设。",
};

export type Role = { role: string; rolePrompt: string };
export function builtin(role: keyof typeof prompts): Role {
  return { role, rolePrompt: prompts[role] };
}
export const builtins: readonly Role[] = (Object.keys(prompts) as (keyof typeof prompts)[]).map(builtin);

export function parseRoles(raw: string): Role[] {
  const rows: unknown = JSON.parse(raw);
  if (!Array.isArray(rows)) throw new Error("角色库格式错误");
  const seen = new Set(builtins.map(item => item.role));
  const roles: Role[] = [];
  for (const item of rows) {
    if (typeof item?.role !== "string" || typeof item.rolePrompt !== "string") continue;
    const role = item.role.trim();
    if (!role || role.length > 80 || seen.has(role)) continue;
    seen.add(role);
    roles.push({ role, rolePrompt: item.rolePrompt });
  }
  return roles;
}
