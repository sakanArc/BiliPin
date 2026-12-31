"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readFileSync } = require("node:fs");
const { HOSTS, AKAMAI, installPlayer } = require("./BiliPin.user.js");

const source = readFileSync(require.resolve("./BiliPin.user.js"), "utf8");
const api = "https://api.bilibili.com/x/player/wbi/playurl?cid=1";
const [original, target, another] = HOSTS;
const media = `https://${original}/video.m4s?part=3`;
const routed = media.replace(original, target);
const audio = media.replace("/video", "/audio");
const payload = () => ({
  data: { dash: { video: [{ baseUrl: media }], audio: [{ base_url: audio }] } },
});
const videoOf = (data) => data.data.dash.video[0].baseUrl;

test("元数据保留原有页面，新增课程、活动和播放器，允许在匹配的 iframe 中运行", () => {
  const header = source.split("// ==/UserScript==")[0];
  const matches = [...header.matchAll(/^\/\/\s+@match\s+(\S+)/gm)].map(
    (match) => match[1],
  );
  assert.deepEqual(
    matches.sort(),
    [
      "https://www.bilibili.com/video/*",
      "https://www.bilibili.com/bangumi/play/*",
      "https://www.bilibili.com/list/*",
      "https://www.bilibili.com/medialist/play/*",
      "https://www.bilibili.com/cheese/play/*",
      "https://www.bilibili.com/festival/*",
      "https://player.bilibili.com/*",
    ].sort(),
  );
  assert.doesNotMatch(header, /@noframes\b/);
});

function createPage(href = "https://www.bilibili.com/video/sample") {
  class Xhr {
    open(method, url, ...args) {
      this.call = [method, url, ...args];
      this.readyState = 1;
      this.responseType = "";
    }
    get responseText() {
      if (this.responseType === "json")
        throw new Error("响应类型不支持文本读取");
      return this.value;
    }
    get response() {
      return this.value;
    }
  }
  return {
    Request,
    XMLHttpRequest: Xhr,
    calls: [],
    time: 0,
    downloadTimes: new Map(),
    location: { href },
    async fetch(input, init) {
      this.calls.push({ input, init });
      if (init?.headers?.Range) {
        const [start, end] = init.headers.Range.slice(6).split("-").map(Number);
        this.time += 30;
        return {
          status: 206,
          headers: new Headers({
            "Content-Range": `bytes ${start}-${end}/50000000`,
          }),
          arrayBuffer: () => {
            this.time +=
              this.downloadTimes.get(new URL(input).host) ??
              (end - start + 1) / 1024;
            return { byteLength: end - start + 1 };
          },
        };
      }
      return new Response(this.raw ?? JSON.stringify(payload()), {
        status: 200,
        headers: { "X-Sample": "1" },
      });
    },
  };
}

function installed() {
  const page = createPage();
  const state = { locked: target, tracks: [], current: "" };
  installPlayer(page, state, () => {});
  return { page, state };
}

test("Fetch 的 json、text、clone 均改写，正常保留响应头和消费状态", async () => {
  const { page, state } = installed();
  const response = await page.fetch(new Request(api));
  const clone = response.clone();
  assert.equal(response.headers.get("X-Sample"), "1");
  assert.equal(response.bodyUsed, false);
  const data = await response.json();
  assert.equal(response.bodyUsed, true);
  assert.equal(videoOf(data), routed);
  assert.equal(
    data.data.dash.audio[0].base_url,
    audio.replace(original, target),
  );
  assert.deepEqual(JSON.parse(await clone.text()), data);
  await assert.rejects(response.json());
  assert.equal(state.tracks.length, 2);
  assert.equal(
    videoOf(await (await page.fetch(api.replace("playurl", "other"))).json()),
    media,
  );
  page.raw = "<html>暂不可用</html>";
  assert.equal(await (await page.fetch(api)).text(), page.raw);
  page.raw = JSON.stringify(payload(), null, 2);
  state.locked = "";
  assert.equal(await (await page.fetch(api)).text(), page.raw);
});

test("Fetch 和 XHR 处理裸相对 playurl，原样传递请求路径", async () => {
  const { page } = installed();
  const path = "playurl?cid=1";
  assert.equal(videoOf(await (await page.fetch(path)).json()), routed);
  assert.equal(page.calls[0].input, path);
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", path);
  xhr.value = JSON.stringify(payload());
  xhr.readyState = 4;
  assert.equal(videoOf(JSON.parse(xhr.responseText)), routed);
  assert.equal(xhr.call[1], path);
  page.document = { baseURI: "https://example.org/player/" };
  assert.equal(videoOf(await (await page.fetch(path)).json()), media);
  xhr.open("GET", path);
  xhr.readyState = 4;
  assert.equal(videoOf(JSON.parse(xhr.responseText)), media);
});

test("锁定但未改动地址时 Fetch 和 XHR 保留原文，仍采集轨道供后续切换", async () => {
  for (const [lock, url] of [
    [original, media],
    [AKAMAI, media],
    [target, "https://edge.mcdn.bilivideo.cn/v1/resource"],
  ]) {
    const { page, state } = installed();
    state.locked = lock;
    page.raw =
      ' { "number": 9007199254740993, "durl": [ { "url": "' +
      url +
      '", "backupUrl": [] } ] }\n';
    assert.equal(await (await page.fetch(api)).text(), page.raw);
    assert.equal(state.tracks[0].primary, url);
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", api);
    xhr.value = page.raw;
    xhr.readyState = 4;
    assert.equal(xhr.responseText, page.raw);
    assert.equal(xhr.response, page.raw);
    if (url === media) {
      state.locked = target;
      await page.fetch(media);
      assert.equal(page.calls.at(-1).input, routed);
    }
  }
});

test("仅备用地址变化时仍返回已改写的 playurl 文本", async () => {
  const { page } = installed();
  page.raw = JSON.stringify({
    durl: [{ url: routed, backup_url: [routed, media] }],
  });
  const result = JSON.parse(await (await page.fetch(api)).text());
  assert.deepEqual(result.durl, [{ url: routed, backup_url: [media] }]);
});

test("界面更新抛错不阻断底层媒体 Fetch 与 XHR", async () => {
  const page = createPage();
  const state = { locked: target, tracks: [], current: "" };
  installPlayer(page, state, () => {
    throw new Error("模拟列表更新失败");
  });
  page.__playinfo__ = payload();
  await page.fetch(media);
  assert.equal(page.calls[0].input, routed);
  page.__playinfo__ = payload();
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", media);
  assert.equal(xhr.call[1], routed);
});

test("XHR 文本和 JSON 只在完成后改写，同一实例复用时清理缓存", () => {
  const { page, state } = installed();
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", "/pgc/player/web/playurl", true);
  xhr.readyState = 3;
  xhr.value = JSON.stringify(payload());
  assert.equal(xhr.responseText, xhr.value);
  xhr.readyState = 4;
  assert.equal(videoOf(JSON.parse(xhr.response)), routed);
  state.locked = another;
  assert.equal(xhr.response, xhr.responseText);
  assert.equal(videoOf(JSON.parse(xhr.responseText)), routed);
  xhr.open("GET", api);
  xhr.responseType = "json";
  xhr.value = payload();
  xhr.readyState = 4;
  assert.equal(videoOf(xhr.response), media.replace(original, another));
  assert.throws(() => xhr.responseText);
  xhr.open("GET", "/unrelated");
  xhr.value = JSON.stringify(payload());
  xhr.readyState = 4;
  assert.equal(xhr.response, xhr.value);
  assert.equal(xhr.responseText, xhr.value);
});

test("锁定后的分段请求保留 Range 等参数，仅处理已识别的媒体 GET 请求", async () => {
  const { page, state } = installed();
  page.__playinfo__ = payload();
  assert.equal(videoOf(page.__playinfo__), routed);
  state.locked = another;
  const request = new Request(routed, { headers: { Range: "bytes=50-99" } });
  await page.fetch(request, { cache: "no-store" });
  assert.equal(page.calls[0].input.url, media.replace(original, another));
  assert.equal(page.calls[0].input.headers.get("Range"), "bytes=50-99");
  assert.equal(page.calls[0].init.cache, "no-store");
  assert.equal(state.current, another);
  await page.fetch(media + "&other=1");
  await page.fetch(media, { method: "POST" });
  assert.equal(page.calls[1].input, media + "&other=1");
  assert.equal(page.calls[2].input, media);
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", audio, true);
  assert.deepEqual(xhr.call, ["GET", audio.replace(original, another), true]);
  state.locked = "";
  xhr.open("GET", routed);
  assert.equal(xhr.call[1], media);
});

test("锁定到同轨备用地址后恢复默认，后续请求回到主地址", async () => {
  const { page, state } = installed();
  state.locked = AKAMAI;
  const info = payload();
  const backup = `https://${AKAMAI}/overseas.m4s?part=3`;
  info.data.dash.video[0].backupUrl = [backup];
  page.__playinfo__ = info;
  assert.equal(videoOf(info), backup);
  state.locked = "";
  await page.fetch(backup);
  assert.equal(page.calls[0].input, media);
});

test("播放器把接口结果再次写入初始数据时，仍记得原始节点", async () => {
  const { page, state } = installed();
  page.__playinfo__ = await (await page.fetch(api)).json();
  assert.equal(videoOf(page.__playinfo__), routed);
  assert.equal(state.tracks[0].urls[0], media);
  state.locked = "";
  await page.fetch(routed);
  assert.equal(page.calls.at(-1).input, media);
});

test("脚本加载前已有初始数据时也能处理，页面现有的只读属性不会被覆盖", () => {
  const page = createPage();
  const info = payload();
  Object.defineProperty(page, "__playinfo__", { value: info, writable: false });
  installPlayer(page, { locked: target, tracks: [] }, () => {});
  assert.equal(page.__playinfo__, info);
  assert.equal(videoOf(info), routed);
  assert.equal(
    Object.getOwnPropertyDescriptor(page, "__playinfo__").writable,
    false,
  );
});

// 仅模拟脚本使用的菜单、表格和原生对话框生命周期。
class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.elements = new Map();
  }
  querySelector(selector) {
    if (!this.elements.has(selector)) {
      const needle = selector.startsWith(".")
        ? `class="${selector.slice(1)}"`
        : `<${selector}`;
      assert.ok(this.innerHTML.includes(needle), selector);
      this.elements.set(selector, new Element());
    }
    return this.elements.get(selector);
  }
  append(...items) {
    for (const item of items) {
      this.children.push(item);
      item.parent = this;
    }
  }
  remove() {
    this.parent.children = this.parent.children.filter((el) => el !== this);
  }
  replaceChildren() {
    this.children = [];
  }
  insertRow() {
    const row = new Element();
    this.append(row);
    return row;
  }
  insertCell() {
    return this.insertRow();
  }
  setAttribute(key, value) {
    this[key] = value;
  }
  focus() {
    Element.focused = this;
  }
  showModal() {
    assert.equal(this.tag, "dialog");
    this.open = true;
  }
  close() {
    this.open = false;
    this.onclose();
  }
}

const LIST = "打开 CDN 列表与结果";
const START = "开始 CDN 测速";
const RESET = "恢复默认 CDN";

function listRows(find) {
  return find("tbody").children.map((row) => {
    const [name, , speed, action] = row.children;
    const [badge, provider, type, note] = name.children[0].children;
    return {
      host: name.textContent,
      source: badge.textContent,
      group: provider.textContent,
      type: type.textContent,
      typeClass: type.className,
      note: note.textContent,
      speed: speed.textContent,
      button: action.children[0],
    };
  });
}

function startScript(storage, ready, { top, href, setup, configure } = {}) {
  const page = createPage(href);
  page.self = page;
  page.top = top ?? page;
  const menus = new Map();
  const events = {};
  const styles = [];
  const reads = [];
  const body = new Element("body");
  const alerts = [];
  const document = {
    body,
    readyState: "complete",
    createElement: (tag) => new Element(tag),
  };
  page.alert = (message) => alerts.push(message);
  setup?.(page, document);
  const inject = (permission = ready) =>
    vm.runInNewContext(source, {
      URL,
      AbortController,
      performance: { now: () => page.time },
      setTimeout,
      clearTimeout,
      unsafeWindow: page,
      location: page.location,
      window: {
        addEventListener(name, fn) {
          assert.equal(events[name], undefined, "重复监听 " + name);
          events[name] = fn;
        },
      },
      document,
      alert: page.alert,
      CAT_scriptLoaded: permission && (() => permission),
      GM_getValue(name, fallback) {
        reads.push(name);
        return storage.get(name) ?? fallback;
      },
      GM_setValue: (name, value) => storage.set(name, structuredClone(value)),
      GM_deleteValue: (name) => storage.delete(name),
      GM_addStyle: (css) => styles.push(css),
      GM_registerMenuCommand(label, fn) {
        assert.equal(menus.has(label), false, "重复注册 " + label);
        menus.set(label, fn);
      },
      ...configure?.(menus),
    });
  return {
    page,
    done: inject(),
    inject,
    document,
    alerts,
    events,
    menus,
    body,
    styles,
    reads,
    find: (selector) => body.children[0].querySelector(selector),
    menu: (name) => menus.get(name)(),
  };
}

test("子框架只读取已保存的锁定，改写初始数据、Fetch 和 XHR，不注册界面和路由监听", async () => {
  const storage = new Map();
  const top = startScript(storage);
  await top.done;
  top.menu(LIST);
  const host = "upos-sz-mirrorbos.bilivideo.com";
  listRows(top.find)
    .find((row) => row.host === host)
    .button.onclick();
  const expected = media.replace(original, host);
  const child = startScript(storage, Promise.resolve(), { top: top.page });
  const { page } = child;
  page.__playinfo__ = payload();
  assert.equal(videoOf(page.__playinfo__), media);
  await child.done;
  assert.equal(videoOf(page.__playinfo__), expected);
  page.__playinfo__ = payload();
  assert.equal(videoOf(page.__playinfo__), expected);
  assert.equal(videoOf(await (await page.fetch(api)).json()), expected);
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", "/pgc/player/web/playurl");
  xhr.value = JSON.stringify(payload());
  xhr.readyState = 4;
  assert.equal(videoOf(JSON.parse(xhr.responseText)), expected);
  assert.deepEqual(child.reads, ["lockedHost"]);
  assert.equal(child.menus.size, 0);
  assert.equal(child.styles.length, 0);
  assert.equal(child.body.children.length, 0);
  assert.deepEqual(child.events, {});
  assert.deepEqual(Object.keys(top.events), ["urlchange"]);
  assert.equal(top.styles.length, 1);
  assert.equal(top.menus.size, 3);
});

test("跨域播放器 iframe 无需读取顶层页面，恢复默认后重新加载会保留原始地址", async () => {
  const top = new Proxy(
    {},
    {
      get() {
        throw new Error("无法跨域访问顶层窗口属性");
      },
    },
  );
  const frame = { top, href: "https://player.bilibili.com/player.html" };
  const storage = new Map([["lockedHost", target]]);
  for (const expected of [routed, media]) {
    const child = startScript(storage, undefined, frame);
    await child.done;
    const response = await child.page.fetch("/pgc/player/web/playurl");
    assert.equal(videoOf(await response.json()), expected);
    assert.equal(child.menus.size, 0);
    assert.deepEqual(child.events, {});
    storage.set("lockedHost", "");
  }
});

test("顶层和子框架各自只挂接一次，授权就绪前后重复注入都不会叠加", async () => {
  const storage = new Map([["lockedHost", target]]);
  const top = startScript(storage, Promise.resolve());
  const child = startScript(storage, Promise.resolve(), { top: top.page });
  await Promise.all(
    [top, child].map(async (frame) => {
      const { page } = frame;
      const proto = page.XMLHttpRequest.prototype;
      const fetch = page.fetch;
      const open = proto.open;
      const setter = Object.getOwnPropertyDescriptor(page, "__playinfo__").set;
      await Promise.all([frame.done, frame.inject()]);
      await frame.inject();
      assert.equal(page.fetch, fetch);
      assert.equal(proto.open, open);
      assert.equal(
        Object.getOwnPropertyDescriptor(page, "__playinfo__").set,
        setter,
      );
      page.__playinfo__ = payload();
      assert.equal(videoOf(page.__playinfo__), routed);
    }),
  );
  assert.deepEqual(top.reads, ["lockedHost", "speedCache"]);
  assert.deepEqual(child.reads, ["lockedHost"]);
});

test("只注册三个菜单，打开列表不测速，重复打开不叠加，关闭即移除", async () => {
  const { done, page, menu, menus, body, find } = startScript(new Map());
  await done;
  assert.deepEqual(new Set(menus.keys()), new Set([LIST, START, RESET]));
  page.__playinfo__ = payload();
  assert.equal(body.children.length, 0);
  menu(LIST);
  const first = body.children[0];
  assert.equal(first.open, true);
  menu(LIST);
  assert.equal(body.children.length, 1);
  assert.equal(find(".cancel").hidden, true);
  assert.equal(find(".reset").disabled, true);
  assert.equal(page.calls.length, 0);
  find(".close").onclick();
  assert.equal(body.children.length, 0);
  menu(LIST);
  assert.notEqual(body.children[0], first);
  body.children[0].close();
  assert.equal(body.children.length, 0);
});

test("弹层按厂商显示来源，主备和音视频重复出现时只保留一行、一个来源徽标", async () => {
  const { done, page, find, menu } = startScript(new Map());
  await done;
  menu(LIST);
  const initial = listRows(find);
  assert.deepEqual(
    initial.map((row) => row.host),
    HOSTS,
  );
  assert.ok(initial.every((row) => row.source === "内置"));
  assert.deepEqual(
    initial.map((row) => row.group),
    [
      ...Array(5).fill("阿里云"),
      ...Array(5).fill("腾讯云"),
      ...Array(8).fill("华为云"),
      ...Array(3).fill("百度云"),
      ...Array(5).fill("海外"),
    ],
  );
  const extra = "local.bilivideo.cn:4483";
  const data = payload();
  data.data.dash.video[0].backupUrl = [
    media.replace(original, extra),
    media.replace(original, AKAMAI),
  ];
  data.data.dash.audio[0].backup_url = [
    audio.replace(original, extra.toUpperCase()),
  ];
  page.__playinfo__ = data;
  const rows = listRows(find);
  assert.deepEqual(
    rows.map((row) => row.host),
    [...HOSTS, extra],
  );
  assert.deepEqual(
    rows
      .filter((row) => row.source !== "内置")
      .map((row) => [row.host, row.source]),
    [
      [original, "内置 · 当前视频"],
      [AKAMAI, "内置 · 当前视频"],
      [extra, "当前视频"],
    ],
  );
  assert.equal(rows.at(-1).group, "其他");
  assert.match(rows.find((row) => row.host === AKAMAI).note, /仅限备用地址/);
  assert.equal(page.calls.length, 0);
});

test("类型标签独立于来源和厂商，os=mcdn 不覆盖 UPOS，可选 PCDN 仍能手动锁定", async () => {
  const historical = "cn-hk-eq-bcache-01.bilivideo.com";
  const storage = new Map([["lockedHost", historical]]);
  const { done, page, find, menu, styles } = startScript(storage);
  await done;
  menu(LIST);
  const row = (host) => listRows(find).find((item) => item.host === host);
  assert.equal(row(historical).source, "历史锁定");
  assert.equal(row(historical).type, "BCache");
  for (const host of HOSTS) {
    assert.equal(
      row(host).type,
      host.startsWith("upos-tf-all-") ? "TF" : "Mirror",
    );
    assert.equal(row(host).typeClass, "cdn-type");
  }
  const cf = "upos-sz-mirrorcf1.bilivideo.com";
  const edge = "edge.bilivideo.cn:4483";
  const odd = "odd-mcdn.bilivideo.cn";
  assert.equal(row(cf), undefined);
  const data = payload();
  data.data.dash.video[0].backupUrl = [
    media.replace(original, cf),
    media.replace(original, edge) + "&os=mcdn",
    media.replace(original, odd) + "&os=mcdn",
  ];
  data.data.dash.audio[0].backup_url = [
    audio.replace(original, edge) + "&os=upos",
  ];
  page.__playinfo__ = data;
  assert.equal(videoOf(data), media.replace(original, historical));
  assert.equal(row(historical).type, "BCache");
  assert.equal(row(cf).type, "Mirror");
  assert.equal(row(cf).source, "当前视频");
  assert.equal(row(cf).group, "其他");
  assert.equal(row(edge).type, "UPOS");
  assert.equal(row(edge).typeClass, "cdn-type");
  assert.equal(row(odd).type, "PCDN");
  assert.match(row(odd).typeClass, /\bcdn-pcdn\b/);
  assert.match(
    styles[0],
    /\.cdn-type\.cdn-pcdn\s*\{[^}]*background:[^}]*color:/,
  );
  assert.equal(row(odd).button.disabled, false);
  row(odd).button.onclick();
  assert.equal(storage.get("lockedHost"), odd);
  page.__playinfo__ = payload();
  assert.equal(row(odd).source, "历史锁定");
  assert.equal(row(odd).type, "PCDN");
  assert.equal(row(cf), undefined);
});

test("未锁定的 playurl 文本保持原样，摘要与列表的 Mirror 类型不受 os=mcdn 影响", async () => {
  const { page, done, find, menu } = startScript(new Map());
  await done;
  const data = payload();
  data.data.dash.video[0].baseUrl += "&os=upos";
  data.data.dash.audio[0].base_url += "&os=mcdn";
  data.data.dash.audio[0].backup_url = [
    "https://edge.mcdn.bilivideo.cn/v1/resource?part=1",
  ];
  page.raw = JSON.stringify(data, null, 2);
  assert.equal(await (await page.fetch(api)).text(), page.raw);
  menu(LIST);
  assert.equal(
    listRows(find).find((row) => row.host === original).type,
    "Mirror",
  );
  assert.ok(
    find(".summary").textContent.startsWith(
      "原始节点 " + original + "（Mirror）",
    ),
  );
});

test("先未锁定再从菜单锁定，精确路由特殊主流并在恢复默认后还原", async () => {
  for (const [host, path, lock, type] of [
    ["edge.mcdn.bilivideo.cn:4483", "/v1/resource?part=3", target, "MCDN · PCDN"],
    ["192.0.2.8:8080", "/v1/resource/part.m4s?part=3", original, "PCDN"],
    ["edge.mcdn.bilivideo.net", "/v1/resource/part?part=3", AKAMAI, "PCDN"],
  ]) {
    const storage = new Map();
    const { page, done, find, menu } = startScript(storage);
    await done;
    const source = "https://" + host + path;
    const backup = "https://" + AKAMAI + "/overseas.m4s?part=3";
    const data = {
      dash: { video: [{ baseUrl: source, backupUrl: [media, backup] }] },
    };
    const before = structuredClone(data);
    page.__playinfo__ = data;
    menu(LIST);
    assert.deepEqual(data, before);
    assert.equal(
      find(".summary").textContent,
      "原始节点 " + host + "（" + type + "） · 跟随播放器",
    );
    const row = (name) => listRows(find).find((item) => item.host === name);
    if (host.includes("bilivideo.cn")) {
      assert.equal(row(host).type, "MCDN · PCDN");
      assert.match(row(host).typeClass, /\bcdn-pcdn\b/);
      assert.equal(row(host).source, "当前视频");
      assert.equal(row(host).button.disabled, false);
    } else assert.equal(row(host), undefined);
    const request = new Request(source, {
      headers: { Range: "bytes=500-999" },
    });
    await page.fetch(request);
    assert.equal(page.calls.at(-1).input, request);
    row(lock).button.onclick();
    const promoted = lock === AKAMAI ? backup : media.replace(original, lock);
    await page.fetch(request);
    assert.equal(page.calls.at(-1).input.url, promoted);
    assert.equal(page.calls.at(-1).input.headers.get("Range"), "bytes=500-999");
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", source);
    assert.equal(xhr.call[1], promoted);
    xhr.open("GET", source + "&different=1");
    assert.equal(xhr.call[1], source + "&different=1");
    await page.fetch(source, { method: "POST" });
    assert.equal(page.calls.at(-1).input, source);
    menu(RESET);
    await page.fetch(promoted);
    assert.equal(page.calls.at(-1).input, source);
    xhr.open("GET", promoted);
    assert.equal(xhr.call[1], source);
  }
});

test("已保存锁定时 playurl 提升 MCDN 主流，摘要、来源及恢复默认保留原主机", async () => {
  const { done, page, menu, find } = startScript(
    new Map([["lockedHost", target]]),
  );
  await done;
  const host = "edge.mcdn.bilivideo.com";
  const source = "https://" + host + "/v1/resource/video.m4s";
  page.raw = JSON.stringify({
    data: { dash: { video: [{ baseUrl: source, backup_url: [media] }] } },
  });
  const data = await (await page.fetch(api)).json();
  assert.equal(videoOf(data), routed);
  assert.deepEqual([...data.data.dash.video[0].backup_url], [media, source]);
  page.__playinfo__ = data;
  menu(LIST);
  assert.ok(
    find(".summary").textContent.startsWith(
      "原始节点 " + host + "（MCDN · PCDN）",
    ),
  );
  assert.equal(
    listRows(find).find((row) => row.host === target).source,
    "内置",
  );
  menu(RESET);
  await page.fetch(routed);
  assert.equal(page.calls.at(-1).input, source);
});

test("只有特殊 MCDN 路径时不发测速请求，不把备用主机误报成原始主流", async () => {
  const { done, page, menu, find } = startScript(
    new Map([["lockedHost", target]]),
  );
  await done;
  const source = "https://edge.mcdn.bilivideo.cn/v1/resource/part.m4s";
  page.__playinfo__ = { durl: [{ url: source }] };
  await menu(START);
  assert.equal(page.__playinfo__.durl[0].url, source);
  assert.equal(page.calls.length, 0);
  assert.match(find(".status").textContent, /暂无 \.m4s 样本/);
  page.__playinfo__ = {
    durl: [{ url: "https://example.org/unknown", backupUrl: [media] }],
  };
  assert.doesNotMatch(find(".summary").textContent, /原始节点/);
});

test("锁定改写和最近请求不会冒充视频来源，换集后清除旧标记并更新锁定来源", async () => {
  const locked = "saved.bilivideo.com";
  const { done, page, find, menu, events } = startScript(
    new Map([["lockedHost", locked]]),
  );
  await done;
  page.__playinfo__ = payload();
  await page.fetch(videoOf(page.__playinfo__));
  menu(LIST);
  const row = (host) => listRows(find).find((item) => item.host === host);
  assert.equal(row(original).source, "内置 · 当前视频");
  assert.equal(row(locked).source, "历史锁定");
  assert.equal(row(locked).button.disabled, true);
  assert.match(row(locked).note, /最近请求/);
  page.location.href += "?p=2";
  events.urlchange();
  assert.equal(row(original).source, "内置");
  assert.doesNotMatch(row(locked).note, /最近请求/);
  page.__playinfo__ = {
    dash: { video: [{ baseUrl: media.replace(original, locked) }] },
  };
  assert.equal(row(locked).source, "当前视频");
  assert.equal(listRows(find).length, HOSTS.length + 1);
  menu(RESET);
  assert.equal(row(locked).button.disabled, false);
  page.__playinfo__ = payload();
  assert.equal(row(locked), undefined);
});

test("早期注入、SPA 换集、缺少样本时的提示与菜单恢复默认", async () => {
  let release;
  const ready = new Promise((resolve) => {
    release = resolve;
  });
  const storage = new Map([["lockedHost", target]]);
  const { page, done, menu, find, events } = startScript(storage, ready);
  page.__playinfo__ = payload();
  assert.equal(videoOf(page.__playinfo__), media);
  release();
  await done;
  assert.equal(videoOf(page.__playinfo__), routed);
  menu(LIST);
  assert.match(find(".summary").textContent, /锁定/);
  page.location.href += "?p=2";
  events.urlchange();
  await menu(START);
  assert.match(find(".status").textContent, /暂无 .m4s 样本/);
  assert.equal(page.calls.length, 0);
  const next = await (await page.fetch(api)).json();
  assert.equal(videoOf(next), routed);
  assert.doesNotMatch(find(".status").textContent, /暂无 .m4s 样本/);
  find(".close").onclick();
  menu(RESET);
  assert.equal(storage.get("lockedHost"), "");
  page.__playinfo__ = payload();
  assert.equal(videoOf(page.__playinfo__), media);
});

test("通过菜单测速与锁定，单轮走各自节点，刷新能查看缓存并恢复默认", async () => {
  const storage = new Map();
  const { page, done, find, menu, body } = startScript(storage);
  await done;
  page.__playinfo__ = payload();
  menu(LIST);
  const targetRow = () => listRows(find).find((row) => row.host === target);
  targetRow().button.onclick();
  assert.equal(storage.get("lockedHost"), target);
  find(".close").onclick();
  assert.equal(page.calls.length, 0);
  await menu(START);
  assert.equal(body.children.length, 1);
  const measured = page.calls.map(({ input }) => new URL(input).host);
  assert.deepEqual(
    measured,
    HOSTS.filter((h) => h !== AKAMAI),
  );
  const cache = storage.get("speedCache");
  assert.equal(measured.length, 25);
  const bytes = Object.values(cache.results).reduce(
    (sum, r) => sum + (r.bytes ?? 0),
    0,
  );
  assert.equal(bytes, 100 * 1024 * 1024);
  const result = cache.results[target];
  assert.equal(result.ok, true);
  assert.match(targetRow().note, /MiB.*ms.*Mb\/s/);
  assert.equal(targetRow().speed, result.mbps.toFixed(2));
  assert.ok(!JSON.stringify(cache).includes("video.m4s"));
  const fresh = startScript(storage);
  await fresh.done;
  fresh.page.__playinfo__ = payload();
  assert.equal(videoOf(fresh.page.__playinfo__), routed);
  fresh.menu(LIST);
  assert.match(fresh.find(".status").textContent, /上次测速/);
  fresh.menu(RESET);
  assert.equal(storage.get("lockedHost"), "");
  await fresh.page.fetch(routed);
  assert.equal(fresh.page.calls[0].input, media);
});

test("测速中顺序固定，完成和读缓存时跨组按速度排名，来源只取当前视频", async () => {
  const storage = new Map();
  const { done, page, find, menu } = startScript(storage);
  await done;
  const extra = "edge.bilivideo.cn";
  const overseas = "upos-sz-mirrorhwov.bilivideo.com";
  page.__playinfo__ = {
    dash: {
      video: [{ baseUrl: media.replace(original, extra), backupUrl: [media] }],
    },
  };
  page.downloadTimes.set(extra, 200);
  page.downloadTimes.set(overseas, 300);
  const complete = menu(START);
  assert.deepEqual(
    listRows(find).map((row) => row.host),
    [...HOSTS, extra],
  );
  await complete;
  const rows = listRows(find);
  assert.deepEqual(
    rows.slice(0, 3).map((row) => [row.host, row.source]),
    [
      [extra, "当前视频"],
      [overseas, "内置"],
      [original, "内置 · 当前视频"],
    ],
  );
  assert.equal(rows.at(-1).host, AKAMAI);
  assert.match(rows.at(-1).note, /无 Akamai 备用地址/);
  const fresh = startScript(storage);
  await fresh.done;
  fresh.page.__playinfo__ = {
    dash: { video: [{ baseUrl: media.replace(original, overseas) }] },
  };
  fresh.menu(LIST);
  const cached = listRows(fresh.find);
  assert.deepEqual(
    cached.map((row) => row.host),
    rows.slice(1).map((row) => row.host),
  );
  assert.equal(cached[0].source, "内置 · 当前视频");
  assert.equal(cached[1].source, "内置");
  assert.equal(fresh.page.calls.length, 0);
});

test("测速不重复启动，取消、关闭和换集都会停止请求且不覆盖旧缓存", async () => {
  for (const action of ["取消", "关闭", "换集"]) {
    const old = {
      version: 2,
      savedAt: Date.now(),
      results: { [target]: { ok: true, mbps: 999 } },
    };
    const storage = new Map([["speedCache", old]]);
    const { done, page, find, menu, body, events } = startScript(storage);
    await done;
    page.__playinfo__ = payload();
    menu(LIST);
    assert.doesNotMatch(find(".status").textContent, /上次测速/);
    const complete = menu(START);
    menu(START);
    assert.equal(find(".cancel").hidden, false);
    if (action === "关闭") {
      find(".close").onclick();
      assert.equal(body.children.length, 0);
    } else if (action === "取消") {
      find(".cancel").onclick();
      assert.match(find(".status").textContent, /已取消/);
    } else {
      page.location.href += "?p=2";
      events.urlchange();
    }
    await complete;
    assert.equal(page.calls.length, 1);
    assert.equal(page.calls[0].init.signal.aborted, true);
    assert.equal(storage.get("speedCache"), old);
  }
});

function savedSpeed() {
  return {
    version: 3,
    savedAt: 1700000000000,
    results: {
      [target]: {
        ok: true,
        mbps: 10,
        bytes: 1000000,
        elapsed: 100,
        ttfb: 25,
        method: "Fetch",
      },
    },
  };
}

test("有效缓存重测首个结果前取消、关闭或换集仍可清除完整缓存", async () => {
  for (const action of ["取消", "关闭", "换集"]) {
    const old = savedSpeed();
    const storage = new Map([
      ["speedCache", old],
      ["lockedHost", target],
    ]);
    const { page, done, menu, find, events } = startScript(storage);
    await done;
    page.__playinfo__ = payload();
    const complete = menu(START);
    if (action === "关闭") {
      find(".close").onclick();
      menu(LIST);
    } else if (action === "换集") {
      page.location.href += "?p=2";
      events.urlchange();
    } else find(".cancel").onclick();
    await complete;
    assert.equal(page.calls.length, 1);
    assert.equal(page.calls[0].init.signal.aborted, true);
    assert.equal(storage.get("speedCache"), old);
    assert.deepEqual(old, savedSpeed());
    assert.equal(find(".reset").disabled, false, action);
    assert.match(find(".status").textContent, /上次测速/);
    assert.equal(listRows(find)[0].host, target);
    assert.equal(listRows(find)[0].speed, "10.00");
    find(".reset").onclick();
    assert.equal(storage.has("speedCache"), false);
    assert.equal(storage.get("lockedHost"), target);
    assert.equal(find(".reset").disabled, true);
    assert.ok(listRows(find).every((row) => row.speed === "—"));
  }
});

test("取消保留本轮部分结果，零结果取消恢复最近完成的一轮，重置后不复活", async () => {
  const storage = new Map([["speedCache", savedSpeed()]]);
  const { page, done, menu, find } = startScript(storage);
  await done;
  page.__playinfo__ = payload();
  await menu(START);
  const latest = storage.get("speedCache");
  const speeds = () => listRows(find).filter((row) => row.speed !== "—");
  const completeSpeeds = speeds().map((row) => row.speed);
  assert.equal(completeSpeeds.length, 25);
  page.downloadTimes = {
    get(host) {
      if (host === HOSTS[1]) find(".cancel").onclick();
      return 100;
    },
  };
  await menu(START);
  assert.equal(speeds().length, 1);
  assert.equal(speeds()[0].host, HOSTS[0]);
  assert.equal(storage.get("speedCache"), latest);
  const retry = menu(START);
  find(".cancel").onclick();
  await retry;
  assert.deepEqual(
    speeds().map((row) => row.speed),
    completeSpeeds,
  );
  assert.equal(storage.get("speedCache"), latest);
  find(".reset").onclick();
  const afterReset = menu(START);
  find(".cancel").onclick();
  await afterReset;
  assert.equal(speeds().length, 0);
  assert.equal(find(".reset").disabled, true);
  assert.equal(storage.has("speedCache"), false);
});

test("损坏的 v3 缓存不阻断媒体路由，列表可重开、清理和重新测速", async () => {
  for (const results of [
    undefined,
    null,
    "bad",
    [],
    { [original]: { ok: true, mbps: "10" } },
  ]) {
    const cache = { version: 3, savedAt: Date.now(), results };
    const storage = new Map([
      ["speedCache", cache],
      ["lockedHost", target],
    ]);
    const { page, done, menu, find, body } = startScript(storage);
    await done;
    page.__playinfo__ = payload();
    menu(LIST);
    assert.equal(body.children[0].open, true);
    assert.ok(listRows(find).every((row) => row.speed === "—"));
    assert.doesNotMatch(find(".status").textContent, /上次测速/);
    await page.fetch(media);
    assert.equal(page.calls[0].input, routed);
    page.__playinfo__ = payload();
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", media);
    assert.equal(xhr.call[1], routed);
    find(".close").onclick();
    menu(LIST);
    assert.equal(body.children[0].open, true);
    assert.equal(find(".reset").disabled, false);
    find(".reset").onclick();
    assert.equal(storage.has("speedCache"), false);
    assert.equal(storage.get("lockedHost"), target);
    await menu(START);
    assert.equal(storage.get("speedCache").results[target].ok, true);
  }
});

test("读取 speedCache 时解码失败仍可打开列表、清除坏值并保留锁定", async () => {
  const storage = new Map([
    ["lockedHost", target],
    ["speedCache", "unreadable"],
  ]);
  const get = storage.get.bind(storage);
  storage.get = (key) => {
    if (key === "speedCache" && get(key) === "unreadable")
      throw new SyntaxError("模拟缓存解码失败");
    return get(key);
  };
  const { page, done, menu, find } = startScript(storage);
  await done;
  page.__playinfo__ = payload();
  menu(LIST);
  assert.equal(find(".reset").disabled, false);
  find(".reset").onclick();
  assert.equal(storage.has("speedCache"), false);
  await page.fetch(media);
  assert.equal(page.calls.at(-1).input, routed);
});

test("缓存逐项校验，过滤异常指标和无效时间，保留可用速度与失败原因", async () => {
  const cache = savedSpeed();
  const good = cache.results[target];
  cache.savedAt = "bad date";
  cache.results[original] = { ok: false, reason: "HTTP 403", method: "GM" };
  for (const [i, patch] of [
    { mbps: "10" },
    { mbps: NaN },
    { mbps: Infinity },
    { ttfb: -1 },
    { bytes: null },
    { elapsed: 0 },
    { method: {} },
    { fallback: [] },
    { ok: false, reason: {} },
  ].entries())
    cache.results[HOSTS[i + 2]] = { ...good, ...patch };
  const storage = new Map([["speedCache", cache]]);
  const { done, menu, find } = startScript(storage);
  await done;
  menu(LIST);
  const rows = listRows(find);
  assert.equal(rows[0].host, target);
  assert.equal(rows[0].speed, "10.00");
  assert.match(rows.at(-1).note, /HTTP 403/);
  assert.ok(rows.slice(1, -1).every((row) => row.note.includes("未测速")));
  assert.doesNotMatch(find(".status").textContent, /上次测速|Invalid Date/);
  assert.equal(storage.get("speedCache"), cache);
});

test("重置测速数据删除缓存并恢复默认顺序，不影响锁定", async () => {
  const cache = {
    version: 3,
    savedAt: Date.now(),
    results: {
      [target]: {
        ok: true,
        mbps: 30,
        ttfb: 10,
        bytes: 4 * 1024 * 1024,
        elapsed: 100,
        method: "Fetch",
      },
      [original]: {
        ok: true,
        mbps: 10,
        ttfb: 20,
        bytes: 4 * 1024 * 1024,
        elapsed: 300,
        method: "Fetch",
      },
    },
  };
  const storage = new Map([
    ["lockedHost", target],
    ["speedCache", cache],
  ]);
  const { done, page, find, menu } = startScript(storage);
  await done;
  page.__playinfo__ = payload();
  menu(LIST);
  assert.equal(listRows(find)[0].host, target);
  assert.equal(find(".reset").disabled, false);
  find(".reset").onclick();
  assert.equal(storage.has("speedCache"), false);
  assert.equal(storage.get("lockedHost"), target);
  const rows = listRows(find);
  assert.deepEqual(
    rows.map((row) => row.host),
    HOSTS,
  );
  assert.ok(
    rows.every((row) => row.speed === "—" && row.note.includes("未测速")),
  );
  assert.match(find(".status").textContent, /已重置测速数据，已恢复默认顺序/);
  assert.equal(find(".reset").disabled, true);

  const fresh = startScript(storage);
  await fresh.done;
  fresh.page.__playinfo__ = payload();
  fresh.menu(LIST);
  assert.deepEqual(
    listRows(fresh.find).map((row) => row.host),
    HOSTS,
  );
  assert.doesNotMatch(fresh.find(".status").textContent, /上次测速/);
});

test("测速中重置会取消本轮请求、删除旧缓存并恢复默认顺序", async () => {
  const old = {
    version: 3,
    savedAt: Date.now(),
    results: { [target]: { ok: true, mbps: 99 } },
  };
  const storage = new Map([["speedCache", old]]);
  const { done, page, find, menu } = startScript(storage);
  await done;
  page.__playinfo__ = payload();
  const complete = menu(START);
  assert.equal(find(".cancel").hidden, false);
  assert.equal(find(".reset").disabled, false);
  find(".reset").onclick();
  await complete;
  assert.equal(page.calls.length, 1);
  assert.equal(page.calls[0].init.signal.aborted, true);
  assert.equal(storage.has("speedCache"), false);
  assert.deepEqual(
    listRows(find).map((row) => row.host),
    HOSTS,
  );
  assert.equal(find(".cancel").hidden, true);
  assert.equal(find(".reset").disabled, true);
  assert.match(find(".status").textContent, /已重置测速数据，已恢复默认顺序/);
});

const special = "https://edge.mcdn.bilivideo.cn:4483/v1/resource?part=7";
const ak = "https://" + AKAMAI + "/alternate.m4s?part=7";
const episode = (url, cid) => ({
  data: { cid, dash: { video: [{ id: 80, baseUrl: url }] } },
});
const nextMedia = media.replace(original, another).replace("/video", "/next");
const rowOf = (find, host) => listRows(find).find((row) => row.host === host);

test("Fetch 和 XHR 原样放行备用，视频和音频分别记住实际请求的主机", async () => {
  const { page, state } = installed();
  const info = payload();
  const videoBackup = media.replace(original, another);
  const audioBackup = audio.replace(original, "cn-edge.bilivideo.cn");
  info.data.dash.video[0].backupUrl = [videoBackup];
  info.data.dash.audio[0].backup_url = [audioBackup];
  page.__playinfo__ = info;
  const request = new Request(videoBackup, { headers: { Range: "bytes=0-3" } });
  await page.fetch(request);
  assert.equal(page.calls.at(-1).input, request);
  assert.equal(state.current, another);
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", audioBackup, true);
  assert.deepEqual(xhr.call, ["GET", audioBackup, true]);
  assert.equal(state.current, "cn-edge.bilivideo.cn");
  const [v, a] = state.tracks;
  assert.equal(v.current, another);
  assert.equal(a.current, "cn-edge.bilivideo.cn");
  assert.equal(state.locked, target);
  assert.equal(page.calls.length, 1);
});

test("原主地址兼作备用时先按锁定路由，看到本轨改写主地址后允许回退和连续 Range", async () => {
  const { page, state } = installed();
  page.__playinfo__ = payload();
  await page.fetch(media);
  assert.equal(page.calls.at(-1).input, routed);
  await page.fetch(routed);
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", audio);
  assert.equal(xhr.call[1], audio.replace(original, target));
  for (const range of ["bytes=0-3", "bytes=4-7"]) {
    const request = new Request(media, { headers: { Range: range } });
    await page.fetch(request);
    assert.equal(page.calls.at(-1).input, request);
    assert.equal(state.current, original);
  }
  xhr.open("GET", audio.replace(original, target));
  xhr.open("GET", audio);
  assert.equal(xhr.call[1], audio);
  state.locked = another;
  await page.fetch(media);
  assert.equal(page.calls.at(-1).input, media.replace(original, another));
  state.locked = "";
  await page.fetch(routed);
  assert.equal(page.calls.at(-1).input, media);
  xhr.open("GET", audio.replace(original, target));
  assert.equal(xhr.call[1], audio);
  const fresh = payload();
  page.__playinfo__ = fresh;
  assert.deepEqual(fresh, payload());
});

test("主地址改写与原备用重合时优先主流，可回退原主地址，解锁后精确恢复", async () => {
  for (const lock of [target, AKAMAI]) {
    const { page, state } = installed();
    state.locked = lock;
    const promoted = lock === target ? routed : ak;
    const item = { baseUrl: media, backup_url: [promoted, special] };
    page.__playinfo__ = { dash: { video: [item] } };
    assert.equal(item.baseUrl, promoted);
    assert.deepEqual(item.backup_url, [media, special]);
    for (const url of [promoted, media, special]) {
      await page.fetch(url);
      assert.equal(page.calls.at(-1).input, url);
    }
    assert.equal(state.current, new URL(special).host);
    // 已被提升且从链中排除的地址不能在换锁后的第二次请求时又被当作备用。
    state.locked = another;
    for (let i = 0; i < 2; i++) {
      await page.fetch(promoted);
      assert.equal(page.calls.at(-1).input, media.replace(original, another));
    }
    state.locked = "";
    await page.fetch(promoted);
    assert.equal(page.calls.at(-1).input, media);
  }
});

test("两轨共用同一备用 URL 时，已请求改写主地址的轨道可以先回退", async () => {
  const { page, state } = installed();
  const data = payload();
  data.data.dash.audio[0].backup_url = [media];
  data.data.dash.audio[0].base_url = audio.replace(original, another);
  page.__playinfo__ = data;
  await page.fetch(data.data.dash.audio[0].base_url);
  await page.fetch(media);
  assert.equal(page.calls.at(-1).input, media);
  assert.equal(state.tracks[1].current, original);
  assert.equal(state.tracks[0].current, undefined);
  state.locked = "";
  await page.fetch(routed);
  assert.equal(page.calls.at(-1).input, media);
});

test("菜单解锁后重新锁定原节点，不沿用上次原主地址兼作备用的判断", async () => {
  const { page, done, menu, find } = startScript(
    new Map([["lockedHost", target]]),
  );
  await done;
  page.__playinfo__ = payload();
  await page.fetch(routed);
  await page.fetch(media);
  assert.equal(page.calls.at(-1).input, media);
  menu(RESET);
  menu(LIST);
  rowOf(find, target).button.onclick();
  await page.fetch(media);
  assert.equal(page.calls.at(-1).input, routed);
});

test("先取流再锁定只路由主地址，原备用仍可直接使用且列表显示最近请求", async () => {
  const { page, done, menu, find } = startScript(new Map());
  await done;
  const item = { baseUrl: media, backup_url: [special, ak] };
  page.__playinfo__ = { dash: { video: [item] } };
  menu(LIST);
  rowOf(find, target).button.onclick();
  await page.fetch(media);
  assert.equal(page.calls.at(-1).input, routed);
  await page.fetch(special);
  assert.equal(page.calls.at(-1).input, special);
  assert.match(find(".summary").textContent, /最近请求 edge\.mcdn/);
  assert.match(find(".status").textContent, /是否回退由播放器决定/);
  assert.deepEqual(item, { baseUrl: media, backup_url: [special, ak] });
  menu(RESET);
  await page.fetch(routed);
  assert.equal(page.calls.at(-1).input, media);
});

test("双备用字段重排后文本回写保留原来源，独立同内容响应按新主地址登记", async () => {
  const { page, state } = installed();
  const data = episode(special, 1);
  const item = data.data.dash.video[0];
  item.backupUrl = [ak, media];
  item.backup_url = [media, special];
  page.raw = JSON.stringify(data);
  const text = await (await page.fetch(api)).text();
  const copy = JSON.parse(text);
  const output = copy.data.dash.video[0];
  assert.deepEqual(output.backupUrl, [ak, media, special]);
  assert.deepEqual(output.backup_url, output.backupUrl);
  page.__playinfo__ = copy;
  assert.equal(state.tracks[0].primary, special);
  state.locked = "";
  await page.fetch(routed);
  assert.equal(page.calls.at(-1).input, special);
  page.raw = text;
  assert.equal(await (await page.fetch(api)).text(), text);
  await page.fetch(routed);
  assert.equal(page.calls.at(-1).input, routed);
});

test("D1 文本、data 子对象和副本回写保留原始 MCDN 来源、Akamai 及双入口恢复", async () => {
  for (const mode of ["text", "xhr", "data", "clone"]) {
    const { page, done, find, menu } = startScript(
      new Map([["lockedHost", target]]),
    );
    await done;
    const data = episode(special, 1);
    data.data.dash.video[0].backup_url = [media, ak];
    page.raw = JSON.stringify(data);
    const xhr = new page.XMLHttpRequest();
    if (mode === "xhr") {
      xhr.open("GET", api);
      xhr.value = page.raw;
      xhr.readyState = 4;
      page.__playinfo__ = JSON.parse(xhr.responseText);
    } else {
      const res = await page.fetch(api);
      page.__playinfo__ =
        mode === "text"
          ? JSON.parse(await res.text())
          : mode === "data"
            ? (await res.json()).data
            : structuredClone(await res.json());
    }
    menu(LIST);
    assert.equal(rowOf(find, target).source, "内置", mode);
    assert.equal(rowOf(find, AKAMAI).button.disabled, false);
    assert.ok(find(".summary").textContent.includes("edge.mcdn"));
    rowOf(find, AKAMAI).button.onclick();
    await page.fetch(routed);
    assert.equal(page.calls.at(-1).input, ak);
    menu(RESET);
    await page.fetch(routed);
    assert.equal(page.calls.at(-1).input, special);
    xhr.open("GET", routed);
    assert.equal(xhr.call[1], special);
  }
});

test("D1 同对象原地更新后重新登记，新主流能被锁定和恢复", async () => {
  const { page, state } = installed();
  const data = episode(media, 1);
  page.__playinfo__ = data;
  data.data.dash.video[0].baseUrl = nextMedia;
  page.__playinfo__ = data;
  const next = nextMedia.replace(another, target);
  assert.equal(videoOf(data), next);
  state.locked = "";
  await page.fetch(next);
  assert.equal(page.calls.at(-1).input, nextMedia);
});

test("D1 不合并不同 ID、主备组合、独立接口或多来源歧义的已改写地址", async () => {
  for (const mode of [
    "id",
    "backup",
    "independent",
    "ambiguous",
    "cid",
    "kind",
  ]) {
    const { page, state } = installed();
    page.raw = JSON.stringify(episode(media, 1));
    const copy = JSON.parse(await (await page.fetch(api)).text());
    const item = copy.data.dash.video[0];
    if (mode === "id") item.id++;
    if (mode === "cid") copy.data.cid++;
    if (mode === "backup") item.backup_url = [routed];
    if (mode === "kind") copy.data.dash = { audio: [item] };
    if (mode === "ambiguous") {
      // 两个不同的输入在 Host 去重后产生完全相同的主备快照。
      const other = episode(media, 1);
      other.data.dash.video[0].backupUrl = [media + "&duplicate=1"];
      page.raw = JSON.stringify(other);
      assert.deepEqual(await (await page.fetch(api)).json(), copy);
    }
    if (mode === "independent") {
      page.raw = JSON.stringify(copy);
      await (await page.fetch(api)).json();
    } else page.__playinfo__ = copy;
    state.locked = "";
    await page.fetch(routed);
    assert.equal(page.calls.at(-1).input, routed, mode);
  }
});

test("D6 混合可写性后已改写字段和只读备用都能精确恢复", async () => {
  const { page, state } = installed();
  const data = payload();
  Object.defineProperty(data.data.dash.video[0], "backupUrl", { value: [ak] });
  Object.freeze(data.data.dash.audio[0]);
  page.__playinfo__ = data;
  assert.equal(videoOf(data), routed);
  assert.equal(state.tracks.length, 2);
  assert.equal(state.tracks[0].akamai, ak);
  state.locked = "";
  await page.fetch(routed);
  assert.equal(page.calls.at(-1).input, media);
});

test("R4 主备重合优先主流，独立备用单独恢复，六份记录后淘汰旧别名", async () => {
  const { page, state } = installed();
  const same = episode(media);
  same.data.dash.video[0].backupUrl = [routed, audio];
  page.__playinfo__ = same;
  state.locked = "";
  const request = async (url) => {
    await page.fetch(url);
    return page.calls.at(-1).input;
  };
  assert.equal(await request(routed), media);
  assert.equal(await request(audio.replace(original, target)), audio);
  for (let i = 1; i <= 5; i++) page.__playinfo__ = episode(media + "&n=" + i);
  assert.equal(await request(routed), media);
  page.__playinfo__ = episode(media + "&n=6");
  assert.equal(await request(routed), routed);
});

test("R3 不同构造器的 GET 保留选项和显式 init，无法重建则原样放行", async () => {
  const { page, state } = installed();
  page.__playinfo__ = payload();
  page.Request = class FrameRequest extends Request {};
  const controller = new AbortController();
  const request = new Request(media, {
    headers: { Range: "bytes=1-4" },
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal: controller.signal,
  });
  const init = { cache: "reload" };
  await page.fetch(request, init);
  const sent = page.calls.at(-1).input;
  assert.equal(sent.url, routed);
  assert.equal(sent.headers.get("Range"), "bytes=1-4");
  assert.equal(sent.cache, "no-store");
  assert.equal(sent.credentials, "omit");
  assert.equal(sent.referrerPolicy, "no-referrer");
  assert.equal(page.calls.at(-1).init, init);
  controller.abort();
  assert.ok(sent.signal.aborted);
  page.Request = class {
    constructor() {
      throw new Error("不可重建");
    }
  };
  state.locked = another;
  await page.fetch(request);
  assert.equal(page.calls.at(-1).input, request);
  assert.notEqual(state.current, another);
  const opaque = { url: media, method: "GET" };
  await page.fetch(opaque);
  assert.equal(page.calls.at(-1).input, opaque);
});

test("D2 前一集的分片、旧 Fetch 和 XHR 延迟读取仍可路由，不接管新集", async () => {
  for (const late of ["media", "fetch", "xhr"]) {
    const { page, done, events, menu, find } = startScript(
      new Map([["lockedHost", target]]),
    );
    await done;
    page.__playinfo__ = episode(media);
    const response = await page.fetch(api);
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", api);
    xhr.value = JSON.stringify(episode(media));
    xhr.readyState = 4;
    page.location.href += "?p=2";
    events.urlchange();
    page.__playinfo__ = episode(nextMedia);
    if (late === "fetch") {
      const copy = JSON.parse(await response.clone().text());
      assert.equal(videoOf(copy), routed);
      page.__playinfo__ = copy;
    } else if (late === "xhr")
      assert.equal(videoOf(JSON.parse(xhr.responseText)), routed);
    await page.fetch(media);
    assert.equal(page.calls.at(-1).input, routed);
    menu(LIST);
    assert.equal(rowOf(find, another).source, "内置 · 当前视频");
    assert.equal(rowOf(find, original).source, "内置");
    await menu(START);
    const measured = page.calls.filter((call) => call.init?.headers?.Range);
    assert.equal(measured.length, 25);
    assert.ok(measured.every((call) => call.input.includes("/next.m4s")));
  }
});

test("D2 授权就绪补锁旧初始对象，列表与测速仍使用已请求的新数据", async () => {
  let release;
  const ready = new Promise((resolve) => {
    release = resolve;
  });
  const { page, done, menu, find } = startScript(
    new Map([["lockedHost", target]]),
    ready,
  );
  page.__playinfo__ = episode(media);
  page.raw = JSON.stringify(episode(nextMedia));
  await (await page.fetch(api)).json();
  await page.fetch(nextMedia);
  release();
  await done;
  menu(LIST);
  assert.equal(rowOf(find, another).source, "内置 · 当前视频");
  await menu(START);
  assert.ok(
    page.calls
      .filter((c) => c.init?.headers?.Range)
      .every((c) => c.input.includes("/next.m4s")),
  );
  await page.fetch(nextMedia);
  assert.equal(page.calls.at(-1).input, nextMedia.replace(another, target));
});

test("D2 导航前预取能在目标 cid 激活，迟到旧请求不能抢回，新页面也可按精确请求确认预取", async () => {
  for (const identified of [true, false]) {
    const { page, done, events, menu, find } = startScript(
      new Map(),
      undefined,
      {
        href:
          "https://www.bilibili.com/video/sample?" +
          (identified ? "cid=1" : "p=1"),
      },
    );
    await done;
    page.__playinfo__ = episode(media, identified ? 1 : undefined);
    await page.fetch(media);
    page.raw = JSON.stringify(episode(nextMedia, identified ? 2 : undefined));
    await (
      await page.fetch(
        identified ? api.replace("cid=1", "cid=2") : "/x/player/playurl",
      )
    ).json();
    page.location.href = page.location.href.replace("=1", "=2");
    events.urlchange();
    menu(LIST);
    if (!identified) await page.fetch(nextMedia);
    assert.equal(rowOf(find, another).source, "内置 · 当前视频");
    await page.fetch(media);
    assert.equal(rowOf(find, another).source, "内置 · 当前视频");
  }
});

test("D2 测速中整轮冻结来源、摘要和 Akamai 按钮，确认切片后旧批次不提交", async () => {
  const storage = new Map();
  const { page, done, menu, find } = startScript(storage);
  await done;
  page.__playinfo__ = episode(media);
  const running = menu(START);
  const next = episode(nextMedia);
  next.data.dash.video[0].backupUrl = [ak];
  page.__playinfo__ = next;
  assert.ok(find(".summary").textContent.includes(original));
  assert.equal(rowOf(find, AKAMAI).button.disabled, true);
  assert.equal(rowOf(find, another).source, "内置");
  await page.fetch(nextMedia);
  await running;
  assert.equal(storage.has("speedCache"), false);
  assert.equal(page.calls[0].init.signal.aborted, true);
  assert.equal(rowOf(find, AKAMAI).button.disabled, false);
  assert.equal(rowOf(find, another).source, "内置 · 当前视频");
});

test("D2 同一路由明确更换 cid 时取消测速，先发后读的旧接口不能覆盖新对象", async () => {
  const storage = new Map();
  const { page, done, menu, find } = startScript(storage);
  await done;
  page.__playinfo__ = episode(media, 1);
  const late = await page.fetch(api);
  const running = menu(START);
  page.__playinfo__ = episode(nextMedia, 2);
  await late.json();
  await running;
  assert.equal(storage.has("speedCache"), false);
  assert.equal(rowOf(find, another).source, "内置 · 当前视频");
});

test("R2 延迟 close 时关闭按钮和 Esc 同步中止，重开的新轮不受旧事件影响", async () => {
  for (const mode of ["close", "cancel"]) {
    const storage = new Map();
    const { page, done, menu, body, find } = startScript(storage);
    await done;
    page.__playinfo__ = payload();
    const first = menu(START);
    const dialog = body.children[0];
    dialog.close = () => {
      dialog.open = false;
    };
    if (mode === "close") find(".close").onclick();
    else dialog.oncancel({ preventDefault() {} });
    assert.equal(page.calls[0].init.signal.aborted, true);
    await first;
    assert.equal(page.calls.length, 1);
    assert.equal(storage.has("speedCache"), false);
    const second = menu(START);
    dialog.onclose();
    assert.equal(body.children.length, 1);
    assert.notEqual(body.children[0], dialog);
    await second;
    assert.equal(page.calls.length, 26);
    assert.ok(storage.has("speedCache"));
  }
});

test("R2 弹层在首个或最后一个响应就绪时已关闭，延迟派发事件也不再请求或写缓存", async () => {
  for (const index of [1, 25]) {
    const old = savedSpeed();
    const storage = new Map([["speedCache", old]]);
    const { page, done, menu, body } = startScript(storage);
    await done;
    page.__playinfo__ = payload();
    page.downloadTimes = {
      get() {
        if (page.calls.length === index) body.children[0].open = false;
        return 100;
      },
    };
    await menu(START);
    assert.equal(page.calls.length, index);
    assert.equal(storage.get("speedCache"), old);
    body.children[0].onclose();
  }
});

test("R5 dialog 无能力、抛错和缺 body 均可恢复，不在不可见状态下测速", async () => {
  for (const failure of ["missing", "throws", "body"]) {
    const { done, page, document, body, alerts, menu } = startScript(new Map());
    await done;
    page.__playinfo__ = payload();
    const create = document.createElement;
    if (failure === "body") document.body = null;
    else
      document.createElement = (tag) => {
        const node = create(tag);
        if (tag === "dialog")
          node.showModal =
            failure === "missing"
              ? undefined
              : () => {
                  throw new Error("no");
                };
        return node;
      };
    await menu(START);
    await menu(START);
    assert.equal(page.calls.length, 0);
    assert.equal(body.children.length, 0);
    assert.ok(alerts.length > 0);
    document.body = body;
    document.createElement = create;
    await menu(START);
    assert.equal(page.calls.length, 25);
  }
});

test("R5 授权失败、启动缺 body 和菜单中途失败可重试，不重复挂接或注册", async () => {
  for (const failure of ["auth", "body", "menu"]) {
    let failed = false;
    const options = {
      setup(page, document) {
        if (failure === "body") document.body = null;
      },
      configure: (menus) =>
        failure !== "menu"
          ? {}
          : {
              GM_registerMenuCommand(label, fn) {
                if (!failed && menus.size === 1) {
                  failed = true;
                  throw new Error("拒绝注册");
                }
                assert.equal(menus.has(label), false);
                menus.set(label, fn);
              },
            },
    };
    const ready =
      failure === "auth" ? Promise.reject(new Error("拒绝授权")) : undefined;
    const { page, done, inject, document, body, menus, styles, events } =
      startScript(new Map(), ready, options);
    const hook = page.fetch;
    await done;
    await page.fetch(media);
    assert.equal(page.calls[0].input, media);
    document.body = body;
    await inject(Promise.resolve());
    assert.equal(page.fetch, hook);
    assert.equal(menus.size, 3);
    assert.equal(styles.length, 1);
    assert.deepEqual(Object.keys(events), ["urlchange"]);
  }
});

test("R5 只读页面方法安全透传，恢复可写后重试且不嵌套挂接", async () => {
  for (const part of ["fetch", "open"]) {
    const { page, done, inject, menus } = startScript(
      new Map([["lockedHost", target]]),
      undefined,
      {
        setup(page) {
          const owner = part === "fetch" ? page : page.XMLHttpRequest.prototype;
          Object.defineProperty(owner, part, {
            value: owner[part],
            writable: false,
            configurable: true,
          });
        },
      },
    );
    await done;
    page.__playinfo__ = payload();
    await page.fetch(media);
    assert.equal(page.calls[0].input, media);
    const owner = part === "fetch" ? page : page.XMLHttpRequest.prototype;
    Object.defineProperty(owner, part, { writable: true });
    await inject();
    assert.equal(menus.size, 3);
    await page.fetch(media);
    assert.equal(page.calls.at(-1).input, routed);
  }
});

test("O1 有缓存时关闭优先聚焦，锁定按钮具名，选中后焦点可用", async () => {
  const { done, menu, find } = startScript(
    new Map([["speedCache", savedSpeed()]]),
  );
  await done;
  menu(LIST);
  assert.equal(Element.focused, find(".close"));
  const button = rowOf(find, original).button;
  assert.ok(button["aria-label"].includes(original));
  button.focus();
  button.onclick();
  assert.equal(Element.focused, find(".close"));
  assert.equal(rowOf(find, original).button.disabled, true);
});

test("O2 选中与实际、无模板与测速条件分别显示，过期排序反馈不遮住失败原因", async () => {
  const { page, done, menu, find } = startScript(
    new Map([["lockedHost", target]]),
  );
  await done;
  page.__playinfo__ = payload();
  await menu(START);
  page.__playinfo__ = episode(special);
  await page.fetch(special);
  assert.ok(find(".summary").textContent.includes("最近请求 edge.mcdn"));
  assert.ok(find(".summary").textContent.includes(target));
  assert.match(find(".status").textContent, /模板/);
  assert.match(find(".status").textContent, /暂无 .m4s/);
  assert.doesNotMatch(find(".status").textContent, /已按下载速度排序/);
  page.__playinfo__ = episode(media.replace("https:", "http:"));
  const count = page.calls.length;
  await menu(START);
  assert.match(find(".status").textContent, /HTTP/);
  assert.equal(page.calls.length, count);
});

test("O2 重置只停止本页测速，另一页完成后仍能写入共享缓存", async () => {
  const storage = new Map([["speedCache", savedSpeed()]]);
  const first = startScript(storage),
    second = startScript(storage);
  await Promise.all([first.done, second.done]);
  first.page.__playinfo__ = payload();
  const running = first.menu(START);
  second.menu(LIST);
  second.find(".reset").onclick();
  assert.equal(storage.has("speedCache"), false);
  await running;
  assert.ok(storage.get("speedCache").results[original].ok);
});
