#!/usr/bin/env node
/**
 * dm-filter（preset/session-filter-v2.mjs）跨版本契约回归：`node tools/smoke-filter.mjs`
 *
 * 背景：0.3.0 移除了 `ctx.tools.schemas()`（改为 `names()` / `getAll()`），dm-filter 曾因
 * 直接调 `schemas()` 抛 TypeError → 预设子插件挂载失败 → 整个 DM 预设显示「加载失败」
 * （1.38.1 修复）。这个测试用几种宿主形态的桩跑 `apply()`，把这条回归钉死：
 *   ① 0.2.x：`schemas()` → deny 全部全局工具（排除 run_code）；
 *   ② 0.3.0 / 0.4.0：`names()` → `{ restrictable, known }` → deny restrictable 里的全局工具；
 *   ③ 只有 `getAll()` → 用它的名字；什么都没有 → 不抛错（降级为空名单，不崩预设）；
 *   ④ blankPromptSections / blankContexts / suppressRuntimeContext 照旧生效；
 *   ⑤ `tools/change` 到来时重算：名单变了 → 先释放旧限制再 restrict 新名单；没变 → 不重复。
 */
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const mod = await import(pathToFileURL(join(here, '..', 'preset', 'session-filter-v2.mjs')).href);
const filter = mod.default ?? mod;

let pass = 0;
let fail = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};
const throws = (name, fn) => {
  let threw = null;
  try { fn(); } catch (error) { threw = error; }
  check(name, threw === null, true);
  if (threw) console.log('      ', String(threw?.stack ?? threw).split('\n')[0]);
};

/** 造一个宿主 ctx 桩：记录 restrict / section / context / suppress 调用与事件监听。 */
function makeCtx(tools, extra = {}) {
  const state = { restrictions: [], sections: [], contexts: [], suppressed: 0, events: new Map() };
  const ctx = {
    on(event, fn) {
      if (!state.events.has(event)) state.events.set(event, []);
      state.events.get(event).push(fn);
      return () => {};
    },
    emit(event, ...args) { for (const fn of state.events.get(event) ?? []) fn(...args); },
    tools: { restrict(filterDef) { state.restrictions.push(filterDef); return () => {}; }, ...tools },
    systemPrompt: {
      section(def) { state.sections.push(def); },
      context(def) { state.contexts.push(def); },
      suppressRuntimeContext() { state.suppressed += 1; },
    },
    ...extra,
  };
  return { ctx, state };
}
const config = {
  blankPromptSections: [['harness:identity', -100], ['app:web-surface', -98]],
  blankContexts: [['harness:source', 200]],
  suppressRuntimeContext: false,
};

// ① 0.2.x：只有 schemas()
{
  const { ctx, state } = makeCtx({ schemas: () => [{ name: 'read' }, { name: 'write' }, { name: 'run_code' }] });
  throws('0.2.x：apply 不抛错', () => filter.apply(ctx, config));
  check('0.2.x：deny = schemas() 名字去 run_code 并排序', state.restrictions[0]?.deny, ['read', 'write']);
  check('0.2.x：restrict 只调用一次', state.restrictions.length, 1);
  check('0.2.x：空白段 2 条', state.sections.length, 2);
  check('0.2.x：空白 context 1 条', state.contexts.length, 1);
  check('0.2.x：suppressRuntimeContext 未开启', state.suppressed, 0);
  check('0.2.x：监听了 tools/change', state.events.has('tools/change'), true);
}

// ② 0.3.0 / 0.4.0：schemas 没了，names() 返回 { restrictable, known }
{
  const restrictable = new Set(['bash', 'edit', 'read', 'write', 'run_code']);
  const known = new Set([...restrictable, 'rp_random']);
  const { ctx, state } = makeCtx({ names: () => ({ restrictable, known }) });
  throws('0.3/0.4：apply 不抛错（没有 schemas 也能跑）', () => filter.apply(ctx, config));
  check('0.3/0.4：deny = restrictable 去 run_code 并排序', state.restrictions[0]?.deny, ['bash', 'edit', 'read', 'write']);
  check('0.3/0.4：预设自挂工具（known 里的 rp_random）不进 deny', state.restrictions[0]?.deny?.includes('rp_random'), false);
  check('0.3/0.4：restrict 只调用一次', state.restrictions.length, 1);
}

// ③ 兜底：只有 getAll()
{
  const { ctx, state } = makeCtx({ getAll: () => [{ name: 'a' }, { name: 'b' }] });
  throws('兜底 getAll：apply 不抛错', () => filter.apply(ctx, config));
  check('兜底 getAll：deny = getAll() 名字', state.restrictions[0]?.deny, ['a', 'b']);
}

// ③b 什么都没有 → 不崩，降级空名单
{
  const { ctx, state } = makeCtx({});
  throws('无 API：apply 不抛错（降级不崩预设）', () => filter.apply(ctx, config));
  check('无 API：deny 为空数组', state.restrictions[0]?.deny, []);
}

// ④ suppressRuntimeContext 显式 true 才关
{
  const { ctx, state } = makeCtx({ names: () => ({ restrictable: new Set(['read']), known: new Set(['read']) }) });
  filter.apply(ctx, { ...config, suppressRuntimeContext: true });
  check('suppressRuntimeContext: true → 调用 1 次', state.suppressed, 1);
}

// ⑤ tools/change：名单变了要重算（先释放旧限制），没变不重复
{
  let list = ['read', 'write'];
  const { ctx, state } = makeCtx({ names: () => ({ restrictable: new Set(list), known: new Set(list) }) });
  filter.apply(ctx, config);
  check('change 前：restrict 1 次', state.restrictions.length, 1);
  ctx.emit('tools/change');
  check('change 后名单没变：不重复 restrict', state.restrictions.length, 1);
  list = ['read', 'write', 'fresh'];
  ctx.emit('tools/change');
  check('change 后名单变了：再次 restrict', state.restrictions.length, 2);
  check('change 后 deny 包含新工具', state.restrictions[1]?.deny, ['fresh', 'read', 'write']);
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
