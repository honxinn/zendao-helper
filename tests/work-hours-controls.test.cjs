const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../zendao.js'), 'utf8');
function section(from, to) {
  const start = source.indexOf(from);
  return start < 0 ? '' : source.slice(start, source.indexOf(to, start));
}
const controls = section('      function createWorkHoursControls(', '      // 全屏强提醒遮罩');
const bugGuard = section('      // 强制填写工时', '      // 设置 "我解决的Bug"');
const overlay = section('      // 全屏强提醒遮罩', '      // 显示请假日期标记弹窗');

function browser(start = new Date(2026, 11, 4, 15).getTime()) {
  let now = start;
  const entries = new Map();
  const tabs = [];
  const notifications = [];
  const timers = new Map();
  let nextTimer = 0;
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const setTimeout = (fn, delay) => {
    timers.set(++nextTimer, { fn, at: now + delay });
    return nextTimer;
  };
  function open(globals = {}, applyState = false) {
    const listeners = new Map();
    const changes = [];
    const dispatch = (type, event) => listeners.get(type)?.(event);
    const set = (key, value) => {
      if (value === (entries.get(key) ?? null)) return;
      if (value === null) entries.delete(key);
      else entries.set(key, value);
      for (const other of tabs.filter(tab => tab.dispatch !== dispatch)) {
        notifications.push(() => other.dispatch('storage', { key, storageArea: other.storage }));
      }
    };
    const storage = {
      getItem: key => entries.get(key) ?? null,
      setItem: (key, value) => set(key, String(value)),
      removeItem: key => set(key, null),
    };
    const window = {
      addEventListener: (type, listener) => listeners.set(type, listener),
      location: { pathname: '/index.html' },
    };
    const context = vm.createContext({
      Date: Clock, window, console, localStorage: storage, setTimeout,
      clearTimeout: id => timers.delete(id), changes, applyState, ...globals,
    });
    vm.runInContext(controls + bugGuard + overlay + `
      var workHoursOverlayEligible = false;
      var workHoursControls = typeof createWorkHoursControls === 'function'
        ? createWorkHoursControls(localStorage, window, state => {
          changes.push(state);
          if (applyState) applyWorkHoursState(state);
        }) : null;
      workHoursControls?.sync();`, context);
    const tab = { api: context.workHoursControls, changes, context, dispatch, storage };
    tabs.push(tab);
    return tab;
  }
  function tick(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      const [id, { fn, at }] = next;
      now = at;
      timers.delete(id);
      fn();
    }
    now = end;
  }
  return { open, tick, flushStorage: () => notifications.splice(0).forEach(fn => fn()) };
}

for (const [action, delay] of [['30m', 1_800_000], ['1h', 3_600_000], ['6h', 21_600_000]]) {
  test(`${action} 立即暂停，并在到期时无需刷新自动恢复`, () => {
    const env = browser(1_800_000_000_000);
    const tab = env.open();
    assert.ok(tab.api, '工时强提醒设置应提供可即时应用的暂停状态');
    tab.api.setMode(action);
    assert.deepEqual(tab.changes, [null, 1_800_000_000_000 + delay]);
    env.tick(delay - 1);
    assert.equal(tab.api.getState(), 1_800_000_000_000 + delay);
    env.tick(1);
    assert.equal(tab.api.getState(), null);
    assert.equal(tab.changes.at(-1), null);
  });
}

test('暂停今日在本地日历次日零点自动恢复', () => {
  const env = browser(new Date(2026, 11, 4, 23, 59, 58).getTime());
  const tab = env.open();
  tab.api?.setMode('today');
  assert.equal(tab.api?.getState(), new Date(2026, 11, 5).getTime());
  env.tick(1_999);
  assert.notEqual(tab.api.getState(), null);
  env.tick(1);
  assert.equal(tab.changes.at(-1), null);
});

test('永久关闭持久化并通过 storage 在已打开的标签页生效，手动恢复会同步', () => {
  const env = browser();
  const first = env.open();
  const second = env.open();
  first.api?.setMode('off');
  assert.equal(first.changes.at(-1), 'off');
  assert.equal(second.api.getState(), 'off', '点击拦截不能依赖异步 storage 通知');
  env.flushStorage();
  assert.equal(second.changes.at(-1), 'off');
  env.tick(8 * 24 * 3_600_000);
  const later = env.open();
  assert.equal(later.changes.at(-1), 'off');
  second.api.setMode('resume');
  assert.equal(second.changes.at(-1), null);
  env.flushStorage();
  assert.equal(first.changes.at(-1), null);
  assert.equal(later.changes.at(-1), null);
});

test('在另一个标签页替换暂停时长后，原到期时间不再恢复限制', () => {
  const env = browser(1_800_000_000_000);
  const first = env.open();
  const second = env.open();
  first.api?.setMode('30m');
  env.flushStorage();
  assert.equal(second.changes.at(-1), 1_800_001_800_000);
  env.tick(1_799_000);
  second.api.setMode('1h');
  env.flushStorage();
  env.tick(1_000);
  assert.equal(first.changes.at(-1), 1_800_005_399_000);
  env.tick(3_599_000);
  assert.equal(first.changes.at(-1), null);
  assert.equal(second.changes.at(-1), null);
});

test('原生解决和指派按钮在同一页面即时解除拦截，到期后恢复', async () => {
  const handlers = [];
  let redirected = 0;
  const env = browser();
  const tab = env.open({
    parseBugPage: () => ({ needEffort: true }),
    $: selector => selector === 'a.effort' ? {
      get: () => ({ click: () => redirected++ }),
    } : {
      has: icons => ({ each: callback => icons.split(', ').forEach((icon, i) => callback(i, {
        addEventListener: (_, handler) => handlers.push(handler),
      })) }),
    },
  });
  vm.runInContext('enforceEffortLogging()', tab.context);
  async function clickAll() {
    const blocked = [];
    for (const handler of handlers) {
      let prevented = false;
      await handler({ preventDefault() { prevented = true; }, stopPropagation() {} });
      blocked.push(prevented);
    }
    return blocked;
  }
  assert.deepEqual(await clickAll(), [true, true]);
  tab.api.setMode('30m');
  assert.deepEqual(await clickAll(), [false, false]);
  env.tick(1_800_000);
  assert.deepEqual(await clickAll(), [true, true]);
  assert.equal(redirected, 4);
});

test('强提醒检查请求返回前选择暂停时，不会重新打开遮罩', async () => {
  let finishFetch;
  let rendered = 0;
  const env = browser();
  const tab = env.open({
    workdayCn: { isWorkday: () => true },
    dataStrategies: { fetch: () => new Promise(resolve => { finishFetch = resolve; }) },
    $: () => ({ length: 0, on() {}, append: () => { rendered++; } }),
  });
  const check = vm.runInContext('setupWorkHoursOverlay()', tab.context);
  env.tick(100);
  await Promise.resolve();
  assert.equal(typeof finishFetch, 'function');
  tab.api?.setMode('off');
  finishFetch({ hasInsufficientHours: true, weekRange: { start: '2026-12-01', end: '2026-12-03' }, insufficientDays: [] });
  await check;
  assert.equal(rendered, 0);
});

test('Bug 快捷面板在暂停期间保留指派和解决操作，恢复后才跳到日志', () => {
  const env = browser();
  const tab = env.open({ parseBugPage: () => ({ needEffort: true }) });
  const action = vm.runInContext(`key => {
    let opened;
    handleBugQuickAction(key, pane => { opened = 'force:' + pane; }, pane => { opened = 'toggle:' + pane; });
    return opened;
  }`, tab.context);
  assert.equal(action('assign'), 'force:effort');
  assert.equal(action('resolve'), 'force:effort');
  assert.equal(action('effort'), 'toggle:effort');
  tab.api.setMode('off');
  assert.equal(action('assign'), 'toggle:assign');
  assert.equal(action('resolve'), 'toggle:resolve');
  tab.api.setMode('resume');
  assert.equal(action('resolve'), 'force:effort');
});

test('暂停移除当前页和其他标签页的强提醒与引导，不移除普通工时提示', () => {
  function reminderTab(env) {
    const visible = new Set([
      '.zm-work-hours-overlay', '.zm-leave-modal-overlay', '.zm-tips-modal-overlay', '.zm-work-hours-reminder',
    ]);
    let checks = 0;
    const tab = env.open({
      $: selector => ({
        text() {},
        remove: () => selector.split(',').forEach(item => visible.delete(item.trim())),
      }),
      countCheck: () => checks++,
    }, true);
    vm.runInContext('workHoursOverlayEligible = true; setupWorkHoursOverlay = countCheck;', tab.context);
    return { ...tab, visible, checks: () => checks };
  }
  const env = browser();
  const first = reminderTab(env);
  const second = reminderTab(env);
  first.api.setMode('30m');
  assert.deepEqual([...first.visible], ['.zm-work-hours-reminder']);
  assert.ok(second.visible.has('.zm-work-hours-overlay'));
  env.flushStorage();
  assert.deepEqual([...second.visible], ['.zm-work-hours-reminder']);
  env.tick(1_800_000);
  assert.equal(first.checks(), 1);
  assert.equal(second.checks(), 1);
});

test('设置入口追加到侧栏末尾，不打乱现有菜单项', async () => {
  const menu = { items: ['首页', 'divider', '系统设置'] };
  const divider = {
    length: 1,
    before(...items) { menu.items.splice(menu.items.indexOf('divider'), 0, ...items); },
  };
  const tab = browser().open({
    document: { querySelector: selector => selector === '#menuMainNav' ? menu : null },
    $: value => value === menu ? {
      append: item => menu.items.push(item),
      find: () => ({ first: () => divider }),
    } : { html: value, click() {} },
  });
  const sidebar = section('      async function setupLeftMenu(', '      // PostMessage listener:');
  await vm.runInContext(sidebar + '\nsetupLeftMenu();', tab.context);
  assert.equal(menu.items[0], '首页');
  assert.deepEqual(menu.items.slice(-3, -1), ['divider', '系统设置']);
  assert.match(menu.items.at(-1).html, /aria-label="工时强提醒设置"/);
});

test('设置控件在启用、暂停和关闭时使用相同的设置名称', () => {
  const tab = browser().open();
  const render = () => vm.runInContext('workHoursControlMarkup()', tab.context);
  assert.match(render(), />工时强提醒设置：已启用<\/option>/);
  tab.api.setMode('30m');
  assert.match(render(), />工时强提醒设置：暂停至 /);
  tab.api.setMode('off');
  assert.match(render(), />工时强提醒设置：已关闭<\/option>/);
});
