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

const header = source.split("// ==/UserScript==")[0];
const metadata = [...header.matchAll(/^[ \t]*\/\/[ \t]*@(\S+)(.*)$/gm)];
const values = (key) =>
  metadata
    .filter(([, name]) => name === key)
    .map(([, , value]) => value.trim())
    .sort();

test("元数据只匹配七条 HTTPS 播放路径，允许匹配的 iframe 早期注入", () => {
  assert.deepEqual(values("version"), ["1.5.0"]);
  assert.deepEqual(values("run-at"), ["document-start"]);
  assert.deepEqual(values("early-start"), [""]);
  assert.deepEqual(
    values("match"),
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
  assert.doesNotMatch(
    header,
    /@(?:noframes|include|exclude(?:-match)?|inject-into)\b/,
  );
});

test("元数据精确限制沙箱授权与 GM 测速域名，不加载外部脚本或资源", () => {
  assert.deepEqual(
    values("grant"),
    [
      "unsafeWindow",
      "CAT_scriptLoaded",
      "GM_getValue",
      "GM_setValue",
      "GM_deleteValue",
      "GM_registerMenuCommand",
      "GM_addStyle",
      "GM_xmlhttpRequest",
      "window.onurlchange",
    ].sort(),
  );
  assert.deepEqual(
    values("connect"),
    [
      "bilivideo.com",
      "bilivideo.cn",
      "upos-hz-mirrorakam.akamaized.net",
    ].sort(),
  );
  assert.doesNotMatch(header, /@(?:require|resource)\b/);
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
  const clean = payload();
  clean.data.dash.video[0].backupUrl = [];
  clean.data.dash.audio[0].backup_url = [];
  page.raw = JSON.stringify(clean, null, 2);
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

test("只在 playurl 的 XHR 实例上处理响应，复用时撤下自己的 getter，保留页面属性", () => {
  const page = createPage();
  const proto = page.XMLHttpRequest.prototype;
  const keys = ["response", "responseText"];
  const descriptors = () =>
    keys.map((key) => Object.getOwnPropertyDescriptor(proto, key));
  const before = descriptors();
  installPlayer(page, { locked: target, tracks: [] }, () => {});
  assert.deepEqual(descriptors(), before);
  const xhr = new page.XMLHttpRequest();
  const other = new page.XMLHttpRequest();
  xhr.open("GET", api);
  other.open("GET", "/other?from=/playurl");
  xhr.value = other.value = JSON.stringify(payload());
  xhr.readyState = other.readyState = 4;
  assert.equal(videoOf(JSON.parse(xhr.responseText)), routed);
  assert.equal(other.response, other.value);
  assert.deepEqual(descriptors(), before);
  for (const key of keys) {
    assert.equal(Object.hasOwn(other, key), false);
    assert.equal(Object.keys(xhr).includes(key), false);
  }
  const getter = () => "页面自有内容";
  Object.defineProperty(xhr, "responseText", {
    configurable: true,
    get: getter,
  });
  xhr.open("GET", "/unrelated");
  assert.equal(Object.hasOwn(xhr, "response"), false);
  assert.equal(xhr.responseText, "页面自有内容");
  xhr.open("GET", api);
  xhr.readyState = 4;
  assert.equal(videoOf(JSON.parse(xhr.response)), routed);
  assert.equal(xhr.responseText, "页面自有内容");
  assert.deepEqual(descriptors(), before);
});

test("不可扩展的 XHR 也能处理 playurl，复用后和其他实例的普通响应仍透传", () => {
  const { page } = installed();
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", "/init");
  xhr.value = JSON.stringify(payload());
  Object.preventExtensions(xhr);
  xhr.open("GET", api);
  xhr.readyState = 4;
  assert.equal(videoOf(JSON.parse(xhr.response)), routed);
  assert.equal(xhr.responseText, xhr.response);
  for (const item of [xhr, new page.XMLHttpRequest()]) {
    item.open("GET", "/unrelated");
    item.value = xhr.value;
    item.readyState = 4;
    assert.equal(item.response, xhr.value);
    assert.equal(item.responseText, xhr.value);
  }
});

test("不遮蔽页面子类自定义的 XHR 读取器，也不把已有的隐藏初始数据改成可枚举", () => {
  const page = createPage();
  class PlayerRequest extends page.XMLHttpRequest {
    get responseText() {
      return "页面自定义文本";
    }
  }
  Object.defineProperty(page, "__playinfo__", {
    value: payload(),
    configurable: true,
    writable: true,
    enumerable: false,
  });
  installPlayer(page, { locked: target, tracks: [] }, () => {});
  assert.equal(videoOf(page.__playinfo__), routed);
  assert.equal(Object.keys(page).includes("__playinfo__"), false);
  const xhr = new PlayerRequest();
  xhr.open("GET", api);
  xhr.value = JSON.stringify(payload());
  xhr.readyState = 4;
  assert.equal(xhr.responseText, "页面自定义文本");
  assert.equal(Object.hasOwn(xhr, "responseText"), false);
  assert.equal(videoOf(JSON.parse(xhr.response)), routed);
});

test("普通 Fetch 和未登记的媒体请求不读取额外选项、不包裹响应或替换 URL 对象", async () => {
  const { page, state } = installed();
  page.__playinfo__ = payload();
  const xhr = new page.XMLHttpRequest();
  let reads = 0;
  const init = {
    get method() {
      reads++;
      return "GET";
    },
  };
  for (const input of [
    new URL("https://api.bilibili.com/other?from=/playurl"),
    new URL("https://example.org/playurl"),
    new URL(media + "&unknown=1"),
  ]) {
    const response = await page.fetch(input, init);
    assert.equal(page.calls.at(-1).input, input);
    assert.equal(page.calls.at(-1).init, init);
    assert.equal(response.json, Response.prototype.json);
    assert.equal(response.text, Response.prototype.text);
    assert.equal(response.clone, Response.prototype.clone);
    xhr.open("GET", input, true);
    assert.equal(xhr.call[1], input);
  }
  assert.equal(reads, 0);
  assert.equal(state.current, "");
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
const STATS = "查看 MCDN 统计";

function listRows(find) {
  return find("tbody").children.map((row) => {
    const [name, , speed, action] = row.children;
    const [badge, provider, type, note] = name.children[0].children;
    return {
      host: name.textContent,
      source: badge.textContent,
      vendor: provider.textContent,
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
  assert.equal(top.menus.size, 4);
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
  assert.deepEqual(top.reads, ["lockedHost"]);
  top.menu(LIST);
  assert.deepEqual(top.reads, ["lockedHost", "speedCache"]);
  assert.deepEqual(child.reads, ["lockedHost"]);
});

test("恢复默认不注入样式，统计与列表共用一次样式，只有列表首次读取测速缓存", async () => {
  const storage = new Map([
    ["lockedHost", target],
    ["speedCache", savedSpeed()],
  ]);
  const { done, page, menu, body, reads, styles, find } = startScript(storage);
  await done;
  page.__playinfo__ = payload();
  menu(RESET);
  assert.deepEqual(reads, ["lockedHost"]);
  assert.equal(styles.length, 0);
  assert.equal(body.children.length, 0);
  menu(STATS);
  assert.equal(styles.length, 1);
  for (const [, selector] of styles[0].matchAll(/([^{}]+)\{[^{}]*\}/g)) {
    assert.match(selector.trim(), /^dialog\.bili-cdn-panel\b/);
  }
  assert.deepEqual(reads, ["lockedHost"]);
  menu(LIST);
  assert.equal(body.children.length, 2);
  body.children[0].close();
  assert.match(find(".status").textContent, /上次测速/);
  find(".reset").onclick();
  find(".close").onclick();
  menu(LIST);
  menu(STATS);
  assert.equal(styles.length, 1);
  assert.deepEqual(reads, ["lockedHost", "speedCache"]);
  assert.deepEqual([...storage.keys()], ["lockedHost"]);
  assert.equal(find(".reset").disabled, true);
  assert.equal(page.calls.length, 0);
});

test("首屏同步采集播放数据，授权后只读锁定，等 DOM 就绪再注册顶层菜单", async () => {
  let release, onReady;
  const ready = new Promise((resolve) => {
    release = resolve;
  });
  const storage = new Map([["lockedHost", target]]);
  const frame = startScript(storage, ready, {
    setup(page, document) {
      document.readyState = "loading";
      document.body = null;
      document.addEventListener = (name, callback, options) => {
        assert.equal(name, "DOMContentLoaded");
        assert.equal(options.once, true);
        onReady = callback;
      };
    },
  });
  const { page, reads, menus, styles, events, document, body, done } = frame;
  const marker = Symbol.for("bilibili-cdn-switcher.installed");
  assert.equal(page[marker], true);
  assert.equal(Object.getOwnPropertyDescriptor(page, marker).enumerable, false);
  const item = {
    baseUrl: "https://edge.mcdn.bilivideo.cn/v1/resource",
    backupUrl: [media],
  };
  page.__playinfo__ = { dash: { video: [item] } };
  assert.equal(item.baseUrl, media);
  assert.deepEqual(reads, []);
  assert.equal(onReady, undefined);
  release();
  await new Promise(setImmediate);
  assert.equal(item.baseUrl, routed);
  assert.deepEqual(reads, ["lockedHost"]);
  assert.equal(page[marker], true);
  assert.equal(menus.size, 0);
  assert.deepEqual(events, {});
  document.body = body;
  onReady();
  await done;
  assert.equal(menus.size, 4);
  assert.equal(page[marker], true);
  assert.equal(
    Object.getOwnPropertyDescriptor(page, marker).configurable,
    false,
  );
  assert.deepEqual(Object.keys(events), ["urlchange"]);
  assert.equal(styles.length, 0);
  assert.deepEqual(reads, ["lockedHost"]);
  assert.equal(page.calls.length, 0);
});

test("样式注入失败时不测速、不留弹层，下一次打开仍可重试", async () => {
  let attempts = 0;
  const { done, page, menu, menus, body, alerts, reads } = startScript(
    new Map(),
    undefined,
    {
      configure: () => ({
        GM_addStyle() {
          if (++attempts === 1) throw new Error("暂时不可用");
        },
      }),
    },
  );
  await done;
  assert.equal(menus.size, 4);
  page.__playinfo__ = payload();
  await menu(START);
  assert.equal(alerts.length, 1);
  assert.equal(body.children.length, 0);
  assert.equal(page.calls.length, 0);
  assert.deepEqual(reads, ["lockedHost"]);
  menu(LIST);
  assert.equal(body.children[0].open, true);
  assert.equal(attempts, 2);
  assert.deepEqual(reads, ["lockedHost", "speedCache"]);
});

test("只注册四个菜单，打开列表不测速，重复打开不叠加，关闭即移除", async () => {
  const { done, page, menu, menus, body, find } = startScript(new Map());
  await done;
  assert.deepEqual(new Set(menus.keys()), new Set([LIST, START, RESET, STATS]));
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
    initial.map((row) => row.vendor),
    [
      ...Array(5).fill("阿里云"),
      ...Array(5).fill("腾讯云"),
      ...Array(8).fill("华为云"),
      ...Array(3).fill("百度云"),
      "Akamai",
      "阿里云",
      "百度云",
      "腾讯云",
      "华为云",
    ],
  );
  const extra = "cn-local.bilivideo.cn:4483";
  const data = payload();
  data.data.dash.video[0].backupUrl = [
    media.replace(original, extra) + "&os=hwov",
    media.replace(original, AKAMAI),
  ];
  data.data.dash.audio[0].backup_url = [
    audio.replace(original, extra.toUpperCase()) + "&os=bcache",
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
  assert.equal(rows.at(-1).vendor, "华为云");
  assert.equal(rows.at(-1).type, "海外CDN");
  assert.match(rows.find((row) => row.host === AKAMAI).note, /仅限备用地址/);
  assert.equal(page.calls.length, 0);
});

test("列表按视频汇总合格 Host，旧锁定无依据时失效，按轨道限制锁定", async () => {
  const historical = "cn-hk-eq-bcache-01.bilivideo.com";
  const storage = new Map([["lockedHost", historical]]);
  const { done, page, find, menu, styles } = startScript(storage);
  await done;
  menu(LIST);
  const row = (host) => listRows(find).find((item) => item.host === host);
  assert.equal(row(historical), undefined);
  assert.ok(!find(".summary").textContent.includes(historical));
  for (const host of HOSTS) {
    assert.equal(row(host).type, "商业CDN");
    assert.equal(row(host).typeClass, "cdn-type");
  }
  const cf = "upos-sz-mirrorcf1.bilivideo.com";
  const edge = "edge.bilivideo.cn:4483";
  const odd = "odd-mcdn.bilivideo.cn";
  assert.equal(row(cf), undefined);
  const data = payload();
  data.data.dash.video[0].backupUrl = [
    media.replace(original, cf) + "&os=bd",
    media.replace(original, edge) + "&os=mcdn",
    media.replace(original, odd) + "&os=mcdn",
  ];
  data.data.dash.audio[0].backup_url = [
    audio.replace(original, edge) + "&os=estgcos",
  ];
  page.__playinfo__ = data;
  assert.equal(videoOf(data), media);
  assert.equal(row(historical), undefined);
  assert.equal(row(cf).type, "商业CDN");
  assert.equal(row(cf).source, "当前视频");
  assert.equal(row(cf).vendor, "百度云");
  assert.equal(row(edge).type, "ESTG");
  assert.equal(row(edge).typeClass, "cdn-type");
  assert.equal(row(odd), undefined);
  assert.doesNotMatch(styles[0], /cdn-pcdn/);
  assert.equal(row(edge).button.disabled, false);
  row(edge).button.onclick();
  assert.equal(storage.get("lockedHost"), edge);
  assert.match(find(".status").textContent, /部分主流中所选节点为 MCDN 或未知/);
  await page.fetch(media);
  assert.equal(page.calls.at(-1).input, media);
  await page.fetch(audio);
  assert.equal(page.calls.at(-1).input, audio.replace(original, edge));
  assert.ok(find(".summary").textContent.includes("（ESTG · 腾讯云）"));
  page.__playinfo__ = payload();
  assert.equal(videoOf(page.__playinfo__), media);
  assert.equal(row(odd), undefined);
  assert.equal(row(edge), undefined);
  assert.ok(!find(".summary").textContent.includes(edge));
  assert.equal(row(cf), undefined);
});

test("未锁定时补全缺失的回退字段并保留未命中备用，摘要与列表的内置类型和厂商不受 os=mcdn 影响", async () => {
  const { page, done, find, menu } = startScript(new Map());
  await done;
  const data = payload();
  data.data.dash.video[0].baseUrl += "&os=upos";
  data.data.dash.audio[0].base_url += "&os=mcdn";
  data.data.dash.audio[0].backup_url = [
    "https://edge.mcdn.bilivideo.cn/v1/resource?part=1",
  ];
  page.raw = JSON.stringify(data, null, 2);
  const cleaned = JSON.parse(await (await page.fetch(api)).text());
  assert.deepEqual(
    cleaned.data.dash.audio[0].backup_url,
    data.data.dash.audio[0].backup_url,
  );
  assert.deepEqual(cleaned.data.dash.video[0].backupUrl, []);
  assert.equal(videoOf(cleaned), videoOf(data));
  menu(LIST);
  assert.equal(
    listRows(find).find((row) => row.host === original).type,
    "商业CDN",
  );
  assert.ok(
    find(".summary").textContent.startsWith(
      "原始节点 " + original + "（商业CDN · 阿里云）",
    ),
  );
});

test("先未锁定再从菜单锁定，精确路由特殊主流并在恢复默认后回到同轨替代", async () => {
  for (const [host, path, lock] of [
    ["edge.mcdn.bilivideo.cn:4483", "/v1/resource?part=3", target],
    ["192.0.2.8:8080", "/v1/resource/part.m4s?part=3", original],
    ["edge.mcdn.bilivideo.net", "/v1/resource/part?part=3", AKAMAI],
  ]) {
    const storage = new Map();
    const { page, done, find, menu } = startScript(storage);
    await done;
    const source = "https://" + host + path;
    const backup = "https://" + AKAMAI + "/overseas.m4s?part=3";
    const data = {
      dash: { video: [{ baseUrl: source, backupUrl: [media, backup] }] },
    };
    page.__playinfo__ = data;
    menu(LIST);
    assert.equal(data.dash.video[0].baseUrl, media);
    assert.deepEqual([...data.dash.video[0].backupUrl], [backup, source]);
    assert.equal(
      find(".summary").textContent,
      "原始节点 " + host + "（未知） · 跟随播放器",
    );
    const row = (name) => listRows(find).find((item) => item.host === name);
    assert.equal(row(host), undefined);
    const request = new Request(source, {
      headers: { Range: "bytes=500-999" },
    });
    await page.fetch(request);
    assert.equal(page.calls.at(-1).input.url, media);
    assert.equal(page.calls.at(-1).input.headers.get("Range"), "bytes=500-999");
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
    assert.equal(page.calls.at(-1).input, media);
    xhr.open("GET", promoted);
    assert.equal(xhr.call[1], media);
  }
});

test("已保存锁定时提升未命中主流，摘要保留原主机，恢复默认使用同轨替代", async () => {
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
    find(".summary").textContent.startsWith("原始节点 " + host + "（未知）"),
  );
  assert.equal(
    listRows(find).find((row) => row.host === target).source,
    "内置",
  );
  menu(RESET);
  await page.fetch(routed);
  assert.equal(page.calls.at(-1).input, media);
});

test("只有特殊 MCDN 路径时不发测速请求，不把备用主机误报成原始主流", async () => {
  const { done, page, menu, find } = startScript(
    new Map([["lockedHost", target]]),
  );
  await done;
  const source = "https://edge.mcdn.bilivideo.cn/v1/resource/part.m4s?os=mcdn";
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
  const locked = "cn-saved.bilivideo.com";
  const { done, page, find, menu, events } = startScript(
    new Map([["lockedHost", locked]]),
  );
  await done;
  page.__playinfo__ = payload();
  await page.fetch(videoOf(page.__playinfo__));
  menu(LIST);
  const row = (host) => listRows(find).find((item) => item.host === host);
  assert.equal(row(original).source, "内置 · 当前视频");
  assert.equal(row(locked), undefined);
  assert.ok(find(".summary").textContent.includes("最近请求 " + original));
  assert.doesNotMatch(find(".summary").textContent, /已选锁定/);
  page.location.href += "?p=2";
  events.urlchange();
  assert.equal(row(original).source, "内置");
  assert.doesNotMatch(find(".summary").textContent, /最近请求/);
  page.__playinfo__ = {
    dash: {
      video: [{ baseUrl: media.replace(original, locked) + "&os=bcache" }],
    },
  };
  assert.equal(row(locked).source, "当前视频");
  assert.equal(row(locked).vendor, "");
  assert.ok(find(".summary").textContent.includes("已选锁定 " + locked));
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
  const extra = "cn-edge.bilivideo.cn";
  const overseas = "upos-sz-mirrorhwov.bilivideo.com";
  page.__playinfo__ = {
    dash: {
      video: [
        {
          baseUrl: media.replace(original, extra) + "&os=bcache",
          backupUrl: [media],
        },
      ],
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

const special =
  "https://edge.mcdn.bilivideo.cn:4483/v1/resource?part=7&os=mcdn";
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
  const expected = payload();
  expected.data.dash.video[0].backupUrl = [];
  expected.data.dash.audio[0].backupUrl = [];
  assert.deepEqual(fresh, expected);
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

test("先取流再锁定只路由主地址，未命中及四类备用均放行并显示最近请求", async () => {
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
  assert.match(find(".summary").textContent, /最近请求 edge\.mcdn.*（MCDN）/);
  await page.fetch(ak);
  assert.equal(page.calls.at(-1).input, ak);
  assert.ok(find(".summary").textContent.includes("最近请求 " + AKAMAI));
  assert.match(find(".status").textContent, /是否回退由播放器决定/);
  assert.equal(item.baseUrl, media);
  assert.deepEqual([...item.backup_url], [ak, special]);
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
  assert.equal(page.calls.at(-1).input, ak);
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
    assert.equal(page.calls.at(-1).input, media);
    xhr.open("GET", routed);
    assert.equal(xhr.call[1], media);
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
    const { done, page, document, body, alerts, menu, styles, reads } =
      startScript(new Map());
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
    assert.equal(styles.length, 0);
    assert.deepEqual(reads, ["lockedHost"]);
    document.body = body;
    document.createElement = create;
    await menu(START);
    assert.equal(styles.length, 1);
    assert.deepEqual(reads, ["lockedHost", "speedCache"]);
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
    assert.equal(menus.size, 4);
    assert.equal(styles.length, 0);
    menus.get(LIST)();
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
    assert.equal(menus.size, 4);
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

test("未命中的旧锁定和缓存不展示、不生效、不测速，重置仍可用", async () => {
  for (const [host, suffix] of [
    ["edge.mcdn.bilivideo.cn", "&os=mcdn"],
    ["odd.bilivideo.com", ""],
    ["upos-tf-all-old.bilivideo.com", "&os=upos"],
  ]) {
    const cache = savedSpeed();
    cache.results = { [host]: cache.results[target] };
    const storage = new Map([
      ["lockedHost", host],
      ["speedCache", cache],
    ]);
    const { page, done, menu, find } = startScript(storage);
    await done;
    const data = payload();
    data.data.dash.video[0].backupUrl = [
      media.replace(original, host) + suffix,
    ];
    page.__playinfo__ = data;
    assert.equal(videoOf(data), media);
    await page.fetch(media);
    assert.equal(page.calls.at(-1).input, media);
    menu(LIST);
    assert.deepEqual(
      listRows(find).map((r) => r.host),
      HOSTS,
    );
    assert.ok(listRows(find).every((r) => r.speed === "—"));
    assert.doesNotMatch(find(".summary").textContent, /已选锁定/);
    assert.doesNotMatch(find(".status").textContent, /上次测速/);
    assert.equal(find(".reset").disabled, false);
    find(".reset").onclick();
    assert.equal(storage.has("speedCache"), false);
    await menu(START);
    assert.ok(!page.calls.some(({ input }) => new URL(input).host === host));
    assert.ok(!(host in storage.get("speedCache").results));
  }
});

test("未命中主地址改道，未命中及四类备用放行，只读轨道也保留 Range", async () => {
  const { page, state } = installed();
  state.locked = "";
  const odd = "https://edge.example.org/other.m4s";
  const badAudio = "https://192.0.2.1/v1/resource";
  const frozen = Object.freeze({
    baseUrl: special,
    backupUrl: Object.freeze([odd, media, ak]),
  });
  page.__playinfo__ = {
    dash: {
      video: [frozen],
      audio: [{ base_url: audio, backup_url: [badAudio] }],
    },
  };
  const xhr = new page.XMLHttpRequest();
  for (const [url, expected] of [
    [special, media],
    [odd, odd],
    [badAudio, badAudio],
    [ak, ak],
  ]) {
    const req = new Request(url, { headers: { Range: "bytes=16-31" } });
    await page.fetch(req);
    const sent = page.calls.at(-1).input;
    assert.equal(sent.url, expected);
    assert.equal(sent.headers.get("Range"), "bytes=16-31");
    xhr.open("GET", url, true);
    assert.deepEqual(xhr.call, ["GET", expected, true]);
  }
  state.locked = target;
  xhr.open("GET", special);
  assert.equal(xhr.call[1], routed);
  xhr.open("GET", odd);
  assert.equal(xhr.call[1], odd);
  xhr.open("GET", badAudio);
  assert.equal(xhr.call[1], badAudio);
  xhr.open("POST", odd);
  assert.equal(xhr.call[1], odd);
  xhr.open("GET", odd + "?different");
  assert.equal(xhr.call[1], odd + "?different");
});

test("无替代的已登记主备在锁定时原样透传，最近请求区分 MCDN 与未知", async () => {
  const { page, done, find, menu } = startScript(
    new Map([["lockedHost", target]]),
  );
  await done;
  const odd = "https://odd.bilivideo.com/other.m4s";
  const data = {
    durl: [{ url: odd, backupUrl: [special, odd], backup_url: null }],
  };
  page.raw = JSON.stringify(data, null, 2);
  assert.equal(await (await page.fetch(api)).text(), page.raw);
  menu(LIST);
  for (const url of [odd, special]) {
    const request = new Request(url);
    await page.fetch(request);
    assert.equal(page.calls.at(-1).input, request);
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", url);
    assert.equal(xhr.call[1], url);
    assert.ok(
      find(".summary").textContent.includes("最近请求 " + new URL(url).host),
    );
    assert.ok(
      find(".summary").textContent.includes(
        url === odd ? "（未知）" : "（MCDN）",
      ),
    );
    assert.equal(rowOf(find, new URL(url).host), undefined);
  }
});

function statsRows(find) {
  return find("tbody").children.map((row) => {
    const [name, total, primary, backup, withoutAlternative] = row.children;
    return {
      host: name.textContent,
      withoutAlternative: Number(withoutAlternative.textContent),
      counts: [total, primary, backup].map((cell) => Number(cell.textContent)),
      details: name.children.map((el) => el.textContent),
    };
  });
}

test("统计是独立弹层，重复打开、聚焦、Esc 和关闭不留下控件或发起测速", async () => {
  const { done, page, body, menu, find } = startScript(new Map());
  await done;
  menu(STATS);
  const first = body.children[0];
  assert.equal(first.id, "bili-cdn-stats");
  assert.equal(first.open, true);
  assert.equal(Element.focused, find(".close"));
  assert.doesNotMatch(first.innerHTML, /重置测速|取消测速|下载/);
  assert.match(
    find(".summary").textContent,
    /MCDN Host 0.*未知 Host 0.*涉及轨道 0.*无替代轨道 0/,
  );
  menu(STATS);
  assert.deepEqual(body.children, [first]);
  first.oncancel({ defaultPrevented: true });
  assert.equal(first.open, true);
  let prevented = false;
  first.oncancel({
    preventDefault() {
      prevented = true;
    },
  });
  assert.ok(prevented);
  assert.equal(body.children.length, 0);
  menu(STATS);
  assert.notEqual(body.children[0], first);
  find(".close").onclick();
  assert.equal(body.children.length, 0);
  menu(LIST);
  assert.equal(body.children[0].id, "bili-cdn-list");
  assert.doesNotMatch(body.children[0].innerHTML, /MCDN|PCDN/);
  assert.equal(page.calls.length, 0);
});

test("统计按 Host 和轨道角色去重，列出五种轨道细节、无替代及原始来源，不显示路径或参数", async () => {
  const { done, page, menu, find } = startScript(
    new Map([["lockedHost", target]]),
  );
  await done;
  const odd = "https://odd.example.org/source.m4s?part=99";
  const variant = odd.replace("odd.example.org", "ODD.example.org:443");
  const ip = "https://192.0.2.2/v1/resource/segment";
  const data = {
    dash: {
      video: [
        {
          id: 80,
          width: 1920,
          height: 1080,
          codecs: "avc1.640028",
          baseUrl: special,
          base_url: special,
          backupUrl: [odd, media, special],
          backup_url: [variant, odd, special],
        },
      ],
      audio: [{ bandwidth: 192000, baseUrl: audio, backup_url: [special] }],
      dolby: { audio: [{ baseUrl: odd, backupUrl: [ip, variant] }] },
      flac: { audio: { base_url: ip, backup_url: [media] } },
    },
    durl: [{ url: special, backupUrl: [ip] }, { url: media }],
  };
  page.__playinfo__ = data;
  await page.fetch("https://untracked.example.org/else.m4s");
  await page.fetch(data.dash.video[0].baseUrl);
  await menu(START);
  find(".close").onclick();
  menu(STATS);
  const rows = statsRows(find);
  assert.match(
    find(".summary").textContent,
    /MCDN Host 1.*未知 Host 2.*涉及轨道 5.*无替代轨道 2/,
  );
  assert.equal(rows.length, 3);
  const edge = rows.find((row) => row.host === new URL(special).host);
  const foreign = rows.find((row) => row.host === "odd.example.org");
  const address = rows.find((row) => row.host === "192.0.2.2");
  assert.deepEqual(edge.counts, [3, 2, 2]);
  assert.deepEqual(foreign.counts, [2, 1, 2]);
  assert.deepEqual(address.counts, [3, 1, 2]);
  assert.equal(edge.details.length, 3);
  assert.deepEqual(
    [edge, foreign, address].map((row) => row.withoutAlternative),
    [1, 1, 2],
  );
  assert.ok(edge.details.every((text) => text.includes("MCDN")));
  assert.ok(
    [...foreign.details, ...address.details].every((text) =>
      text.includes("未知"),
    ),
  );
  assert.match(edge.details[0], /Video.*avc1\.640028/);
  assert.match(edge.details[0], /1920×1080/);
  assert.match(edge.details[1], /Audio.*192 kbps/);
  assert.match(edge.details[2], /durl.*无替代/);
  assert.match(foreign.details[1], /杜比.*无替代/);
  assert.match(address.details[1], /无损/);
  assert.doesNotMatch(
    JSON.stringify(rows),
    /https:|source\.m4s|part=|resource|_cdn_test/,
  );
});

test("统计随新数据、切集和预取确认更新，不接受旧请求、复制回写或改写结果冒充来源", async () => {
  const { done, page, menu, find, events } = startScript(new Map(), undefined, {
    href: "https://www.bilibili.com/video/sample?cid=1",
  });
  await done;
  menu(STATS);
  const first = episode(special, 1);
  first.data.dash.video[0].backupUrl = [media];
  page.raw = JSON.stringify(first);
  const copy = await (await page.fetch(api)).json();
  page.__playinfo__ = structuredClone(copy);
  const hosts = () => statsRows(find).map((r) => r.host);
  assert.deepEqual(hosts(), [new URL(special).host]);
  const other = "https://other.example.org/file.mp4";
  page.raw = JSON.stringify(episode(other, 2));
  await (await page.fetch(api.replace("cid=1", "cid=2"))).json();
  assert.deepEqual(hosts(), [new URL(special).host]);
  page.location.href = page.location.href.replace("cid=1", "cid=2");
  events.urlchange();
  assert.deepEqual(hosts(), ["other.example.org"]);
  await page.fetch(special);
  assert.deepEqual(hosts(), ["other.example.org"]);
  page.__playinfo__ = episode(nextMedia, 2);
  assert.deepEqual(hosts(), []);
  assert.match(
    find(".summary").textContent,
    /MCDN Host 0.*未知 Host 0.*涉及轨道 0.*无替代轨道 0/,
  );
  page.__playinfo__ = episode(other, 2);
  page.location.href = page.location.href.replace("cid=2", "cid=3");
  events.urlchange();
  assert.deepEqual(hosts(), []);
});

test("授权前已提升的初始数据补锁时保留原始统计与可恢复的替代主地址", async () => {
  const { page, done, menu, find } = startScript(
    new Map([["lockedHost", target]]),
    Promise.resolve(),
  );
  const data = episode(special, 1);
  data.data.dash.video[0].backupUrl = [media, ak];
  page.__playinfo__ = data;
  assert.equal(videoOf(data), media);
  await done;
  assert.equal(videoOf(data), routed);
  menu(STATS);
  assert.deepEqual(
    statsRows(find).map((r) => r.host),
    [new URL(special).host],
  );
  menu(RESET);
  await page.fetch(routed);
  assert.equal(page.calls.at(-1).input, media);
});

test("未锁定提升后，看到新主请求才放行回退链中的原主和连续 Range，换锁重判", async () => {
  const { page, state } = installed();
  state.locked = "";
  const other = "https://odd.example.org/other.m4s";
  const item = { baseUrl: special, backupUrl: [other, media] };
  page.__playinfo__ = { dash: { video: [item] } };
  assert.equal(item.baseUrl, media);
  assert.deepEqual(item.backupUrl, [special, other]);
  await page.fetch(special);
  assert.equal(page.calls.at(-1).input, media);
  await page.fetch(other);
  assert.equal(page.calls.at(-1).input, other);
  await page.fetch(media);
  for (const range of ["bytes=0-3", "bytes=4-7"]) {
    const request = new Request(special, { headers: { Range: range } });
    await page.fetch(request);
    assert.equal(page.calls.at(-1).input, request);
  }
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", special);
  assert.equal(xhr.call[1], special);
  state.locked = target;
  xhr.open("GET", special);
  assert.equal(xhr.call[1], routed);
  xhr.open("GET", other);
  assert.equal(xhr.call[1], other);
  xhr.open("GET", routed);
  xhr.open("GET", special);
  assert.equal(xhr.call[1], special);
});

test("已开始播放后，同一 cid 的新接口数据立即更新统计，其他 cid 的预取不接管", async () => {
  const { page, done, menu, find } = startScript(new Map());
  await done;
  page.__playinfo__ = episode(special, 1);
  await page.fetch(special);
  menu(STATS);
  assert.equal(statsRows(find).length, 1);
  page.raw = JSON.stringify(episode(media, 1));
  await (await page.fetch(api)).json();
  assert.deepEqual(statsRows(find), []);
  await page.fetch(media);
  page.raw = JSON.stringify(episode(special, 2));
  await (await page.fetch(api.replace("cid=1", "cid=2"))).json();
  assert.deepEqual(statsRows(find), []);
});

test("统计弹层单独关闭及其迟到的 close 事件均不干扰列表和本轮测速", async () => {
  const storage = new Map();
  const { page, done, menu, body } = startScript(storage);
  await done;
  page.__playinfo__ = payload();
  const complete = menu(START);
  const list = body.children[0];
  menu(STATS);
  const stats = body.children[1];
  assert.equal(stats.id, "bili-cdn-stats");
  assert.equal(stats.open, true);
  stats.close = () => {
    stats.open = false;
  };
  stats.querySelector(".close").onclick();
  assert.deepEqual(body.children, [list]);
  menu(STATS);
  const reopened = body.children[1];
  stats.onclose();
  assert.ok(reopened.open);
  assert.equal(Element.focused, reopened.querySelector(".close"));
  reopened.close();
  await complete;
  assert.ok(list.open);
  assert.ok(storage.get("speedCache").results[original].ok);
  assert.equal(page.calls.length, 25);
});

test("仅靠 os 的旧锁定与缓存按本次播放原始证据生效，切集后重新判断", async () => {
  const host = "dynamic.bilivideo.cn";
  const cache = savedSpeed();
  cache.results[host] = { ...cache.results[target], mbps: 25 };
  const storage = new Map([
    ["lockedHost", host],
    ["speedCache", cache],
  ]);
  const { page, done, menu, find, events } = startScript(storage);
  await done;
  menu(LIST);
  assert.equal(rowOf(find, host), undefined);
  assert.equal(listRows(find)[0].host, target);
  const item = {
    baseUrl: media,
    backupUrl: ["https://" + host + "/v.m4s?os=estgobs"],
  };
  page.__playinfo__ = { dash: { video: [item] } };
  assert.equal(item.baseUrl, media.replace(original, host));
  assert.equal(listRows(find)[0].host, host);
  assert.equal(rowOf(find, host).type, "ESTG");
  assert.equal(rowOf(find, host).button.disabled, true);
  page.location.href += "?p=2";
  events.urlchange();
  page.__playinfo__ = episode(nextMedia);
  assert.equal(videoOf(page.__playinfo__), nextMedia);
  assert.equal(rowOf(find, host), undefined);
  assert.doesNotMatch(find(".summary").textContent, /已选锁定/);
  assert.equal(listRows(find)[0].host, target);
  await page.fetch(nextMedia);
  assert.equal(page.calls.at(-1).input, nextMedia);
});

test("已改写的备用不能计为原始备用，异常元数据不能把路径带到统计页", async () => {
  const { page, done, menu, find } = startScript(new Map());
  await done;
  const info = episode(special, 1);
  Object.assign(info.data.dash.video[0], {
    codecs: "https://invalid.example.org/should-not-display",
    width: "unexpected/path",
    height: 720,
    codecid: 7,
    backup_url: [media],
  });
  page.__playinfo__ = info;
  assert.equal(videoOf(info), media);
  assert.deepEqual([...info.data.dash.video[0].backup_url], [special]);
  menu(STATS);
  const [row] = statsRows(find);
  assert.deepEqual(row.counts, [1, 1, 0]);
  assert.match(row.details[0], /Video.*ID 80.*编码 7.*主地址/);
  assert.doesNotMatch(row.details[0], /https|invalid|path|备用/);
});

test("同一 Host 只在一轨提供 os 时，主流提升、摘要与统计分别按同轨证据判断", async () => {
  const { page, done, menu, find } = startScript(new Map());
  await done;
  const host = "shared.bilivideo.cn";
  const videoUrl = media.replace(original, host);
  const audioUrl = audio.replace(original, host) + "&os=bcache";
  page.__playinfo__ = {
    dash: {
      video: [{ baseUrl: videoUrl, backupUrl: [media] }],
      audio: [{ baseUrl: audioUrl }],
    },
  };
  assert.equal(page.__playinfo__.dash.video[0].baseUrl, media);
  assert.equal(page.__playinfo__.dash.audio[0].baseUrl, audioUrl);
  menu(LIST);
  assert.equal(rowOf(find, host).type, "BCache");
  assert.match(find(".summary").textContent, /原始节点 .*（未知）/);
  await page.fetch(media);
  await page.fetch(videoUrl);
  assert.equal(page.calls.at(-1).input, videoUrl);
  assert.match(find(".summary").textContent, /最近请求 .*（未知）/);
  await page.fetch(audioUrl);
  assert.match(find(".summary").textContent, /最近请求 .*（BCache）/);
  find(".close").onclick();
  menu(STATS);
  const [row] = statsRows(find);
  assert.equal(row.host, host);
  assert.deepEqual(row.counts, [1, 1, 0]);
  assert.match(row.details[0], /Video/);
});

test("列表保留最高优先级的类型与厂商，同级取首轨，摘要逐轨更新", async () => {
  const { page, done, menu, find } = startScript(new Map());
  await done;
  const host = "edge.bilivideo.cn";
  const video = ["estgother", "bcache", "hwov2", "ali", "mcdn"].map(
    (os, index) => ({
      baseUrl: "https://" + host + "/" + index + ".m4s?os=" + os,
    }),
  );
  page.__playinfo__ = { dash: { video } };
  menu(LIST);
  const selected = rowOf(find, host);
  assert.equal(selected.type, "海外CDN");
  assert.equal(selected.vendor, "华为云");
  assert.ok(
    find(".summary").textContent.includes(
      "原始节点 " + host + "（ESTG · 未知）",
    ),
  );
  const labels = [
    "ESTG · 未知",
    "BCache",
    "海外CDN · 华为云",
    "商业CDN · 阿里云",
    "MCDN",
  ];
  for (const [i, item] of video.entries()) {
    await page.fetch(item.baseUrl);
    assert.ok(
      find(".summary").textContent.includes(
        "最近请求 " + host + "（" + labels[i] + "）",
      ),
    );
    assert.equal(rowOf(find, host).vendor, "华为云");
  }
  find(".close").onclick();
  menu(STATS);
  assert.equal(statsRows(find).length, 1);
  assert.match(statsRows(find)[0].details[0], /Video #5/);
});

test("统计按轨道首址归类，同一 Host 跨轨为 MCDN 和未知时两类各计一次且仅一行", async () => {
  const { page, done, menu, find } = startScript(new Map());
  await done;
  const host = "shared.bilivideo.cn";
  const first = media.replace(original, host) + "&os=mcdn";
  const later = audio.replace(original, host);
  const item = {
    baseUrl: first,
    backupUrl: [first.replace("mcdn", "hwov"), first, media + "&os=mcdn"],
  };
  page.__playinfo__ = {
    dash: {
      video: [item],
      audio: [{ baseUrl: later, backup_url: [later + "&os=cos", later] }],
    },
  };
  assert.equal(item.baseUrl, media + "&os=mcdn");
  menu(LIST);
  assert.equal(rowOf(find, host), undefined);
  find(".close").onclick();
  menu(STATS);
  assert.match(
    find(".summary").textContent,
    /MCDN Host 1.*未知 Host 1.*涉及轨道 2.*无替代轨道 1/,
  );
  const rows = statsRows(find);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].host, host);
  assert.deepEqual(rows[0].counts, [2, 2, 2]);
  assert.equal(rows[0].withoutAlternative, 1);
  assert.match(rows[0].details[0], /MCDN.*Video/);
  assert.match(rows[0].details[1], /未知.*Audio.*无替代/);
  assert.doesNotMatch(JSON.stringify(rows), /os=|https:|m4s/);
});

test("授权补锁沿用轨道原始分类，不把同名无替代主流误报为可锁定", async () => {
  const host = "shared.bilivideo.cn";
  const storage = new Map([["lockedHost", host]]);
  let release;
  const ready = new Promise((resolve) => {
    release = resolve;
  });
  const { page, done, menu, find } = startScript(storage, ready);
  const peer = media.replace(original, host) + "&os=mcdn";
  const remote = audio.replace(original, host) + "&os=cosov";
  const video = { baseUrl: peer };
  const track = { baseUrl: audio, backupUrl: [remote] };
  const part = { url: media.replace("/video", "/part") };
  const originalPart = part.url;
  page.__playinfo__ = {
    dash: { video: [video], audio: [track] },
    durl: [part],
  };
  release();
  await done;
  assert.deepEqual(video, { baseUrl: peer });
  assert.equal(track.baseUrl, audio.replace(original, host));
  assert.equal(part.url, originalPart.replace(original, host));
  menu(LIST);
  assert.equal(rowOf(find, host).type, "海外CDN");
  assert.match(find(".status").textContent, /部分主流中所选节点为 MCDN 或未知/);
  assert.match(find(".summary").textContent, /原始节点 .*（MCDN）/);
  await page.fetch(part.url);
  assert.match(find(".summary").textContent, /最近请求 .*（海外CDN · 腾讯云）/);
  await page.fetch(peer);
  assert.equal(page.calls.at(-1).input, peer);
  assert.match(find(".summary").textContent, /最近请求 .*（MCDN）/);
  menu(RESET);
  await page.fetch(part.url);
  assert.equal(page.calls.at(-1).input, originalPart);
  find(".close").onclick();
  menu(STATS);
  const [row] = statsRows(find);
  assert.equal(row.host, host);
  assert.equal(row.withoutAlternative, 1);
  assert.deepEqual(row.counts, [1, 1, 0]);
});
